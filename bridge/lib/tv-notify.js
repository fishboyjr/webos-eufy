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
      '-vf', 'scale=480:-2', '-frames:v', '1', '-q:v', '5', '-f', 'mjpeg', 'pipe:1']);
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
    this.connected = false;
    this.last = new Map();
    this.sent = [];   // for the tests
  }

  get kinds() { return Array.isArray(this.cfg.notifyOn) ? this.cfg.notifyOn : ['ring']; }

  url() {
    if (this.cfg.tvUrl) return { url: this.cfg.tvUrl };
    const host = this.cfg.tvHost || aresTvHost(this.cfg.tvDevice);
    return host ? { host } : null;
  }

  /** Connects (and keeps reconnecting). Resolves once paired, rejects on timeout. */
  keyFile() { return path.join(config.home(), 'tv-key'); }

  get paired() { return fs.existsSync(this.keyFile()); }

  /**
   * Connects (and keeps reconnecting). Resolves once paired, rejects on timeout.
   * Only `allowPairing` (npm run bridge:pair-tv) may ask the TV to pair: the
   * service retrying in the background would stack up prompts on the TV, and
   * two at once fail with "403 too many pairing requests".
   */
  connect(timeoutMs, allowPairing) {
    if (this.connected) return Promise.resolve(this.tv);
    if (!this.connecting && !allowPairing && !this.paired && !this.cfg.tvUrl) {
      return Promise.reject(new Error('not paired with the TV yet: run `npm run bridge:pair-tv`'));
    }
    if (!this.connecting) {
      const where = this.url();
      if (!where) return Promise.reject(new Error('TV address unknown: set tvHost in the bridge config, or add the TV with `npx ares-setup-device`'));
      this.connecting = import('lgtv2').then(mod => {
        const LGTV = mod.default || mod;
        const tv = this.tv = new LGTV(Object.assign({
          keyFile: this.keyFile(),
          learnMac: false,
          reconnect: 10000,
          timeout: 8000
        }, where));
        tv.on('connect', () => { this.connected = true; this.log.info('[tv] connected to the TV'); });
        tv.on('key', () => this.log.info('[tv] paired with the TV'));
        tv.on('close', () => { this.connected = false; });
        tv.on('prompt', () => this.log.info('[tv] accept the "allow this device" request on the TV (one time)'));
        tv.on('error', err => {
          const m = err && err.message || String(err);
          if (m !== this.lastError) this.log.warn('[tv] ' + m);
          this.lastError = m;
        });
        return tv;
      });
    }
    return this.connecting.then(tv => new Promise((resolve, reject) => {
      if (this.connected) return resolve(tv);
      const t = setTimeout(() => { tv.removeListener('connect', ok); reject(new Error('the TV did not answer (is it on, and paired with `npm run bridge:pair-tv`?)')); }, timeoutMs || 10000);
      const ok = () => { clearTimeout(t); resolve(tv); };
      tv.once('connect', ok);
    }));
  }

  request(uri, payload) {
    return this.connect().then(tv => tv.request(uri, payload));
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

  onEvent(e, cam, entityId) {
    if (!e.state || this.kinds.indexOf(e.kind) === -1) return;
    const now = Date.now();
    if (now - (this.last.get(e.serial) || 0) < 15000) return;
    this.last.set(e.serial, now);
    this.notify(e, cam, entityId, now).catch(err => this.log.warn('[tv] notification not shown: ' + err.message));
  }

  async notify(e, cam, entityId, since, force) {
    const front = force ? {} : await this.request('ssap://com.webos.applicationManager/getForegroundAppInfo', {}).catch(() => ({}));
    if (front && front.appId === APP_ID) {
      this.log.info('[tv] Eufy app is in front: it shows the pop-up itself');
      return;
    }
    const label = LABELS[e.kind] || 'Alert';
    const message = e.kind === 'ring' ? 'Someone is at the ' + cam.name : label + ': ' + cam.name;
    const launch = { camera: entityId };
    if (this.cfg.notifyStyle === 'alert') {
      const params = { id: APP_ID, params: launch };
      await this.request('ssap://system.notifications/createAlert', {
        message,
        buttons: [
          { label: 'View', focus: true, onClick: 'luna://com.webos.applicationManager/launch', onclick: 'luna://com.webos.applicationManager/launch', params },
          { label: 'Dismiss' }
        ]
      });
      this.sent.push({ style: 'alert', message, launch });
      this.log.info('[tv] alert shown: ' + message);
      return;
    }
    const pic = await this.freshPicture(e.serial, since - 2000, 4000);
    const jpeg = await thumbnail(this.cfg, pic);
    const toast = { message: message + ' · open Eufy Cam Viewer to watch' };
    if (jpeg) { toast.iconData = jpeg.toString('base64'); toast.iconExtension = 'jpg'; }
    const withClick = Object.assign({}, toast, { message, onClick: { appId: APP_ID, params: launch } });
    try {
      await this.request('ssap://system.notifications/createToast', withClick);
      toast.message = message;
    } catch (err) {
      // Some firmware refuses onClick on toasts: send it without.
      await this.request('ssap://system.notifications/createToast', toast);
    }
    this.sent.push({ style: 'toast', message: toast.message, picture: !!jpeg, launch });
    this.log.info('[tv] notification shown: ' + toast.message + (jpeg ? ' (with picture)' : ''));
  }

  close() { if (this.tv) { try { this.tv.disconnect(); } catch (e) { /* ignore */ } } }
}

module.exports = { TvNotifier, aresTvHost };
