'use strict';
/*
 * Notifications on the TV over whatever is on screen (live TV, Netflix, ...).
 *
 * A webOS app cannot draw over another app, but the TV itself can show a
 * notification. The bridge sends one through the TV's network control
 * interface (the same one phone remote apps use), with the camera's event
 * picture. Pressing it opens the camera in Eufy Cam Viewer.
 *
 * The first connection shows an "allow this device?" prompt on the TV:
 * `npm run bridge:pair-tv` does that once. When the Eufy app is already in
 * front, nothing is sent: the app shows its own pop-up.
 *
 * Config:
 *   notifyOn:     event kinds that notify (default ['ring']; [] turns it off)
 *   notifyStyle:  'toast' (small, with the picture, goes away by itself) or
 *                 'alert' (box with View / Dismiss buttons, no picture)
 *   tvHost:       TV address ('' = the one ares-setup-device knows)
 *   tvUrl:        full websocket URL, overrides tvHost (tests)
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const config = require('./config');
const ffmpeg = require('./ffmpeg');

const APP_ID = 'io.github.fishboyjr.eufyviewer';
const LABELS = { ring: 'Doorbell', motion: 'Motion', person: 'Person', pet: 'Pet', vehicle: 'Vehicle', sound: 'Sound', package: 'Package', crying: 'Crying', loitering: 'Loitering' };

/** The TV's address from ares-setup-device's device list. */
function aresTvHost(deviceName) {
  const home = os.homedir();
  const files = [path.join(home, '.webos', 'tv', 'novacom-devices.json'), path.join(home, '.webos', 'novacom-devices.json')];
  for (const f of files) {
    let list;
    try { list = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { continue; }
    if (!Array.isArray(list)) continue;
    const tvs = list.filter(d => d && d.host && d.host !== '127.0.0.1' && d.name !== 'emulator');
    const hit = (deviceName && tvs.find(d => d.name === deviceName)) || tvs.find(d => d.default) || tvs[0];
    if (hit) return hit.host;
  }
  return null;
}

/** Shrinks a picture to a small JPEG for the notification. */
function thumbnail(cfg, pic) {
  const ff = ffmpeg.find(cfg);
  if (!ff || !pic) return Promise.resolve(pic ? pic.data : null);
  return new Promise(resolve => {
    const p = spawn(ff.path, ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0',
      '-vf', 'scale=' + (cfg.notifyPictureWidth || 160) + ':-2', '-frames:v', '1', '-q:v', '6', '-f', 'mjpeg', 'pipe:1']);
    const out = [];
    p.stdout.on('data', d => out.push(d));
    p.stdin.on('error', () => {});
    p.on('error', () => resolve(pic.data));
    p.on('exit', code => resolve(code === 0 && out.length ? Buffer.concat(out) : pic.data));
    p.stdin.end(pic.data);
  });
}

class TvNotifier {
  constructor(cfg, source, log) {
    this.cfg = cfg;
    this.source = source;
    this.log = log || console;
    this.tv = null;
    this.last = new Map();
    this.sent = [];   // for the tests
  }

  get kinds() { return Array.isArray(this.cfg.notifyOn) ? this.cfg.notifyOn : ['ring']; }

  url() {
    if (this.cfg.tvUrl) return { url: this.cfg.tvUrl };
    const host = this.cfg.tvHost || aresTvHost(this.cfg.tvDevice);
    return host ? { host } : null;
  }

  keyFile() { return path.join(config.home(), 'tv-key'); }

  get paired() { return fs.existsSync(this.keyFile()); }

  /**
   * Opens a new connection to the TV; resolves with the client once paired.
   * A fresh connection per notification: when another client (bridge:test-tv,
   * a phone app) connects with the same pairing, the TV quietly stops
   * answering the older connection, so a long-lived one goes dead.
   * Only `allowPairing` (npm run bridge:pair-tv) may ask the TV to pair: two
   * pairing requests at once fail with "403 too many pairing requests".
   */
  async connect(timeoutMs, allowPairing) {
    if (!allowPairing && !this.paired && !this.cfg.tvUrl) {
      throw new Error('not paired with the TV yet: run `npm run bridge:pair-tv`');
    }
    const where = this.url();
    if (!where) throw new Error('TV address unknown: set tvHost in the bridge config, or add the TV with `npx ares-setup-device`');
    const mod = await import('lgtv2');
    const LGTV = mod.default || mod;
    const tv = new LGTV(Object.assign({
      keyFile: this.keyFile(),
      learnMac: false,
      reconnect: false,
      keepalive: false,
      timeout: 4000
    }, where));
    this.tv = tv;
    let lastError = null;
    tv.on('key', () => this.log.info('[tv] paired with the TV'));
    tv.on('prompt', () => this.log.info('[tv] accept the "allow this device" request on the TV (one time)'));
    tv.on('error', err => {
      lastError = err && err.message || String(err);
      if (allowPairing) this.log.warn('[tv] ' + lastError);
    });
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        try { tv.disconnect(); } catch (e) { /* ignore */ }
        reject(new Error('the TV did not answer' + (lastError ? ' (' + lastError + ')' : ' (is it on?)')));
      }, timeoutMs || 8000);
      tv.once('connect', () => { clearTimeout(t); resolve(tv); });
    });
  }

  /** Runs fn(tv) on a fresh connection, then closes it. */
  async withTv(fn, timeoutMs) {
    const tv = await this.connect(timeoutMs);
    try { return await fn(tv); } finally { try { tv.disconnect(); } catch (e) { /* ignore */ } }
  }

  request(uri, payload) {
    return this.withTv(tv => tv.request(uri, payload || {}));
  }

  /** Waits briefly for the event's picture (eufy sends it just after the event). */
  freshPicture(serial, since, ms) {
    const pic = this.source.picture(serial);
    if (pic && pic.time >= since) return Promise.resolve(pic);
    return new Promise(resolve => {
      const on = s => { if (s === serial) done(); };
      const done = () => { clearTimeout(t); this.source.removeListener('picture', on); resolve(this.source.picture(serial)); };
      const t = setTimeout(done, ms);
      this.source.on('picture', on);
    });
  }

  /** Returns true when a notification is being sent for this event. */
  onEvent(e, cam, entityId) {
    if (!e.state || this.kinds.indexOf(e.kind) === -1) return false;
    if (!this.paired && !this.cfg.tvUrl) return false;
    const now = Date.now();
    if (now - (this.last.get(e.serial) || 0) < 15000) return false;
    this.last.set(e.serial, now);
    const go = () => this.notify(e, cam, entityId, now);
    go().catch(err => this.log.warn('[tv] notification not shown: ' + err.message));
    return true;
  }

  async notify(e, cam, entityId, since, force) {
    const label = LABELS[e.kind] || 'Alert';
    const message = e.kind === 'ring' ? 'Someone is at the ' + cam.name : label + ': ' + cam.name;
    const launch = { camera: entityId };
    const alert = this.cfg.notifyStyle === 'alert';
    // Fetch the picture while connecting to the TV.
    const jpegP = alert || this.cfg.notifyPicture !== true ? Promise.resolve(null)
      : (e.picture ? Promise.resolve(e.picture) : this.freshPicture(e.serial, since - 2000, 3000)).then(pic => thumbnail(this.cfg, pic));
    jpegP.catch(() => {});

    if (!force) {
      const front = await this.request('ssap://com.webos.applicationManager/getForegroundAppInfo', {}).catch(() => ({}));
      if (front && front.appId === APP_ID) {
        this.log.info('[tv] Eufy app is in front: it shows the pop-up itself');
        return;
      }
    }
    if (alert) {
      const params = { id: APP_ID, params: launch };
      const res = await this.request('ssap://system.notifications/createAlert', {
        message,
        buttons: [
          { label: 'View', focus: true, onClick: 'luna://com.webos.applicationManager/launch', onclick: 'luna://com.webos.applicationManager/launch', params },
          { label: 'Dismiss' }
        ]
      });
      this.sent.push({ style: 'alert', message, launch });
      const secs = this.cfg.alertSeconds === undefined ? 30 : Number(this.cfg.alertSeconds);
      this.log.info('[tv] alert shown: ' + message + (secs > 0 ? ' (closes after ' + secs + ' s)' : ''));
      // Alerts stay until answered: close it ourselves after alertSeconds.
      // Already answered (View / Dismiss)? The TV just says it's gone.
      const alertId = res && res.alertId;
      if (secs > 0 && alertId) {
        this.pendingClose = new Promise(resolve => setTimeout(resolve, secs * 1000))
          .then(() => this.request('ssap://system.notifications/closeAlert', { alertId }))
          .then(() => this.log.info('[tv] alert closed after ' + secs + ' s'), () => {});
      } else if (secs > 0) {
        this.log.warn('[tv] the TV gave no alert id, so the alert stays until answered');
      }
      return;
    }

    const jpeg = await jpegP.catch(() => null);
    const click = { onClick: { appId: APP_ID, params: launch } };
    const icon = jpeg ? { iconData: jpeg.toString('base64'), iconExtension: 'jpg' } : null;
    // Most to least: a TV that silently drops one form (no answer) gets the next.
    const tries = [];
    if (icon) tries.push({ what: 'with picture', payload: Object.assign({ message }, icon, click) });
    tries.push({ what: icon ? 'without picture' : '', payload: Object.assign({ message }, click) });
    tries.push({ what: 'plain', payload: { message: message + ' · open Eufy Cam Viewer to watch' } });
    let lastErr = null;
    for (const t of tries) {
      try {
        // Its own connection: one the TV stopped answering stays dead.
        await this.request('ssap://system.notifications/createToast', t.payload);
        this.sent.push({ style: 'toast', message: t.payload.message, picture: !!t.payload.iconData, launch });
        this.log.info('[tv] notification shown: ' + t.payload.message + (t.what ? ' (' + t.what + (t.payload.iconData ? ', ' + Math.round(jpeg.length / 1024) + ' KB' : '') + ')' : ''));
        return;
      } catch (err) {
        lastErr = err;
        this.log.warn('[tv] the TV refused the notification' + (t.what ? ' ' + t.what : '') + ': ' + err.message);
      }
    }
    throw lastErr;
  }

  close() { if (this.tv) { try { this.tv.disconnect(); } catch (e) { /* ignore */ } } }
}

module.exports = { TvNotifier, aresTvHost };
