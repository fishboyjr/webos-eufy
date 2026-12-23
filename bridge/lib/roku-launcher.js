'use strict';
/*
 * Opens the Eufy Cam Viewer channel on a Roku when something rings, through
 * Roku's External Control Protocol (HTTP on port 8060, no pairing).
 *
 * Roku has no notification API for channels and a channel can't draw over
 * another one, so on a ring the bridge switches the Roku to the channel,
 * which shows the camera live. That leaves whatever was playing. If the
 * channel is already in front, it shows its own pop-up and the bridge does
 * nothing.
 *
 * Config:
 *   rokuHost:       the Roku's address ('' = off)
 *   rokuChannelId:  'dev' for a sideloaded channel
 *   rokuLaunchOn:   event kinds that open the channel (default ['ring'])
 *
 * The Roku must allow it: Settings > System > Advanced system settings >
 * Control by mobile apps > Network access: Default or Permissive.
 */
const http = require('http');

const REASONS = { ring: 'Doorbell', motion: 'Motion', person: 'Person', pet: 'Pet', vehicle: 'Vehicle', sound: 'Sound', package: 'Package' };

function ecp(host, method, pathAndQuery, timeoutMs) {
  return new Promise((resolve, reject) => {
    const h = String(host).replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    const [hostname, port] = h.split(':');
    const req = http.request({ hostname, port: port || 8060, method, path: pathAndQuery, timeout: timeoutMs || 5000,
      headers: method === 'POST' ? { 'Content-Length': 0 } : {} }, res => {
      let body = '';
      res.on('data', d => { body += d; });
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) resolve(body);
        else reject(new Error('Roku answered ' + res.statusCode + (res.statusCode === 403 ? ' (allow "Control by mobile apps" in the Roku settings)' : '')));
      });
    });
    req.on('timeout', () => req.destroy(new Error('the Roku did not answer (is it on, at ' + h + '?)')));
    req.on('error', reject);
    req.end();
  });
}

function query(params) {
  return Object.keys(params).map(k => encodeURIComponent(k) + '=' + encodeURIComponent(params[k])).join('&');
}

class RokuLauncher {
  constructor(cfg, log) {
    this.cfg = cfg;
    this.log = log || console;
    this.last = new Map();   // serial -> time of the last launch
    this.launches = [];      // for the tests
  }

  get enabled() { return !!this.cfg.rokuHost; }
  get channel() { return this.cfg.rokuChannelId || 'dev'; }

  get kinds() {
    const k = this.cfg.rokuLaunchOn;
    return Array.isArray(k) ? k : ['ring'];
  }

  /** The id of the channel in front, or null. */
  activeApp() {
    return ecp(this.cfg.rokuHost, 'GET', '/query/active-app').then(xml => {
      const m = /<app[^>]*\bid="([^"]*)"/.exec(xml);
      return m ? m[1] : null;
    });
  }

  /**
   * Called for every eufy event. Returns true when the channel is (being)
   * shown for it, so the bridge can warm up the camera's stream.
   */
  onEvent(e, entityId) {
    if (!this.enabled || !e.state || this.kinds.indexOf(e.kind) === -1) return false;
    const now = Date.now();
    if (now - (this.last.get(e.serial) || 0) < 15000) return false;   // one launch per ring
    this.last.set(e.serial, now);
    const reason = REASONS[e.kind] || 'Alert';
    this.activeApp().catch(() => null).then(front => {
      if (front === this.channel) {
        this.log.info('[roku] Eufy channel is in front: it shows the pop-up itself');
        return null;
      }
      return this.launch({ contentId: entityId, mediaType: 'live', reason });
    }).catch(err => this.log.warn('[roku] could not open the channel: ' + err.message));
    return true;
  }

  /** Launch (or deep-link into) the channel with these params. */
  launch(params) {
    this.launches.push(params);
    return ecp(this.cfg.rokuHost, 'POST', '/launch/' + encodeURIComponent(this.channel) + '?' + query(params)).then(() => {
      this.log.info('[roku] opened the channel' + (params.contentId ? ' for ' + params.contentId + ' (' + params.reason + ')' : ''));
    });
  }
}

module.exports = { RokuLauncher, ecp };
