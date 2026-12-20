'use strict';
/*
 * Keeps the TV's LG Developer Mode session alive: renews once a day and
 * checks the time left every 6 hours. Same requests as the Developer Mode
 * app's "Extend" button (undocumented by LG).
 */
const https = require('https');
const http = require('http');
const EventEmitter = require('events');

const BASE = process.env.LGE_DEVMODE_BASE || 'https://developer.lge.com/secure';

function get(url) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https:') ? https : http;
    const req = lib.get(url, { timeout: 30000 }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', d => { body += d; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(body); } catch (e) { /* not JSON */ }
        resolve({ status: res.statusCode, body, json });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', reject);
  });
}

function parseRemaining(json) {
  if (!json || json.result !== 'success' || typeof json.errorMsg !== 'string') return null;
  const p = json.errorMsg.split(':').map(n => parseInt(n, 10));
  if (p.length < 2 || p.some(isNaN)) return null;
  return Math.round((p[0] + p[1] / 60) * 10) / 10;
}

class DevMode extends EventEmitter {
  constructor(cfg, log) {
    super();
    this.cfg = cfg;
    this.log = log || console;
    this.hours = null;      // null = unknown
    this.lastRenew = null;  // {time, ok, message}
  }

  enabled() { return !!this.cfg.devModeToken; }

  url(kind) {
    return BASE + '/' + kind + '.dev?sessionToken=' + encodeURIComponent(this.cfg.devModeToken);
  }

  async check() {
    if (!this.enabled()) return null;
    try {
      const r = await get(this.url('CheckDevModeSession'));
      const h = parseRemaining(r.json);
      this.hours = h;
      if (h === null) this.log.warn('[devmode] check failed: ' + r.body.slice(0, 200));
    } catch (e) {
      this.log.warn('[devmode] check failed: ' + e.message);
    }
    this.emit('update', this.hours);
    return this.hours;
  }

  async renew() {
    if (!this.enabled()) return false;
    let ok = false, message = '';
    try {
      const r = await get(this.url('ResetDevModeSession'));
      ok = r.status === 200 && /success/.test(r.body);
      message = r.body.slice(0, 200);
    } catch (e) {
      message = e.message;
    }
    this.lastRenew = { time: new Date().toISOString(), ok, message };
    this.log[ok ? 'info' : 'warn']('[devmode] renew ' + (ok ? 'ok' : 'failed: ' + message));
    await this.check();
    return ok;
  }

  start() {
    if (!this.enabled()) return;
    this.check();
    setTimeout(() => this.renew(), (parseInt(process.env.DEVMODE_RENEW_DELAY, 10) || 60) * 1000); // shortly after start-up
    this.checkTimer = setInterval(() => this.check(), 6 * 3600 * 1000);
    this.renewTimer = setInterval(() => {
      const now = new Date();
      if (now.getHours() === (this.cfg.devModeRenewHour || 4) && (!this.lastRenew ||
          Date.now() - Date.parse(this.lastRenew.time) > 20 * 3600 * 1000)) {
        this.renew();
      }
    }, 10 * 60 * 1000);
  }

  stop() {
    clearInterval(this.checkTimer);
    clearInterval(this.renewTimer);
  }
}

module.exports = { DevMode, parseRemaining };
