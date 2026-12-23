'use strict';
/*
 * Bridge settings, stored as JSON with owner-only permissions.
 *   macOS:  ~/Library/Application Support/eufy-tv-bridge/config.json
 *   other:  ~/.config/eufy-tv-bridge/config.json
 * BRIDGE_HOME overrides the folder (used by the tests).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

function home() {
  if (process.env.BRIDGE_HOME) return process.env.BRIDGE_HOME;
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'eufy-tv-bridge');
  return path.join(os.homedir(), '.config', 'eufy-tv-bridge');
}

const DEFAULTS = {
  port: 8124,
  // Token the TV app uses for every request. Generated on first run.
  token: '',
  eufy: {
    username: '',
    password: '',
    country: 'US',
    trustedDeviceName: 'eufy TV bridge'
  },
  // Seconds a live stream may run before the bridge stops it.
  // The bridge restarts it while someone is still watching.
  maxLivestreamSeconds: 600,
  // Keep a stream open this long after the last viewer leaves, so flicking
  // between cameras doesn't reconnect every time.
  idleStopSeconds: 10,
  // H.265 cameras: re-encode to H.264, which every webOS TV can play.
  transcodeH265: true,
  ffmpegPath: '',
  // LG Developer Mode session token (npm run devmode at the repo root, or
  // `npm run setup` here). When set, the bridge renews the session daily.
  devModeToken: '',
  // TV notification (over any app) for these events; [] turns it off.
  // Pair once with `npm run bridge:pair-tv`.
  notifyOn: ['ring'],
  // 'toast': small notification with the camera picture.
  // 'alert': box with View / Dismiss buttons (no picture).
  notifyStyle: 'toast',
  // Attach the camera picture to the notification. Off: recent LG TVs never
  // answer a notification with a picture, and stop showing the next ones.
  notifyPicture: false,
  // notifyStyle 'alert': close it after this many seconds (0 = never).
  alertSeconds: 30,
  // Start the camera's stream when a notification appears, and keep it up
  // this long, so View shows video sooner (0 = off).
  prewarmSeconds: 40,
  // Switch the TV to the Eufy app (via ares-launch) for these events, for a
  // live pop-up. This leaves whatever you were watching. Off by default.
  launchOn: [],
  // The TV: ares-cli device name ('' = the default device) and address
  // ('' = the address ares-setup-device knows).
  tvDevice: '',
  tvHost: '',
  // Roku (see roku-launcher.js): its address ('' = no Roku), the channel id
  // ('dev' when sideloaded) and the events that switch it to the channel.
  rokuHost: '',
  rokuChannelId: 'dev',
  rokuLaunchOn: ['ring'],
  // Pass the cameras' sound through (AAC). false: video only.
  audio: true,
  // HLS (for Roku): stop a camera's HLS this long after the last fetch.
  hlsIdleSeconds: 20,
  devModeRenewHour: 4
};

function file() { return path.join(home(), 'config.json'); }

function merge(base, over) {
  const out = Object.assign({}, base);
  Object.keys(over || {}).forEach(k => {
    const v = over[k];
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object'
      ? merge(base[k], v) : v;
  });
  return out;
}

function load() {
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(file(), 'utf8')); } catch (e) { /* first run */ }
  const cfg = merge(DEFAULTS, saved);
  if (!cfg.token) {
    cfg.token = crypto.randomBytes(18).toString('base64url');
    save(cfg);
  }
  return cfg;
}

function save(cfg) {
  fs.mkdirSync(home(), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file(), JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  try { fs.chmodSync(file(), 0o600); } catch (e) { /* not supported */ }
}

module.exports = { home, file, load, save, DEFAULTS };
