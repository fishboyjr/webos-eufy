'use strict';
/*
 * Brings the Eufy Cam Viewer app to the front on the TV when something rings.
 *
 * A webOS app can only show a pop-up while it is running, so the bridge opens
 * it with ares-launch (the Developer Mode connection set up with
 * `npx ares-setup-device` and `--getkey`). The app reads the launch params and
 * shows the pop-up; if it is already in front it just shows the pop-up.
 *
 * Config:
 *   launchOn:  event kinds that open the app (default ['ring']; [] turns it off)
 *   tvDevice:  ares device name ('' = the default device)
 */
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');

const APP_ID = 'io.github.fishboyjr.eufyviewer';
const REPO = path.join(__dirname, '..', '..');
const REASONS = { ring: 'Doorbell', motion: 'Motion', person: 'Person', pet: 'Pet', vehicle: 'Vehicle', sound: 'Sound', package: 'Package' };

function aresLaunchScript() {
  const candidates = [
    process.env.ARES_BIN_DIR && path.join(process.env.ARES_BIN_DIR, 'ares-launch'),
    path.join(REPO, 'node_modules', '@webos-tools', 'cli', 'bin', 'ares-launch.js')
  ].filter(Boolean);
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return null;
}

class TvLauncher {
  constructor(cfg, log) {
    this.cfg = cfg;
    this.log = log || console;
    this.last = new Map();   // serial -> time of the last launch
    this.script = aresLaunchScript();
    this.launches = [];      // for the tests
  }

  get kinds() {
    const k = this.cfg.launchOn;
    return Array.isArray(k) ? k : ['ring'];
  }

  /** Called for every eufy event; opens the app for the configured kinds. */
  onEvent(e, entityId) {
    if (!e.state || this.kinds.indexOf(e.kind) === -1) return;
    const now = Date.now();
    if (now - (this.last.get(e.serial) || 0) < 15000) return;   // one launch per ring
    this.last.set(e.serial, now);
    this.launch({ camera: entityId, popup: true, reason: REASONS[e.kind] || 'Alert' });
  }

  launch(params) {
    this.launches.push(params);
    if (!this.script) {
      this.log.warn('[tv] ares-launch not found (run `npm install` at the repo root): cannot open the app on the TV');
      return;
    }
    const args = [this.script];
    if (this.cfg.tvDevice) args.push('--device', this.cfg.tvDevice);
    args.push(APP_ID, '--params', JSON.stringify(params));
    execFile(process.execPath, args, { timeout: 20000 }, (err, stdout, stderr) => {
      if (err) this.log.warn('[tv] could not open the app on the TV (is it on?): ' + String(stderr || stdout || err.message).trim().split('\n')[0]);
      else this.log.info('[tv] opened the app on the TV for ' + params.camera + ' (' + params.reason + ')');
    });
  }
}

module.exports = { TvLauncher, APP_ID };
