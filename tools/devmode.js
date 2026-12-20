#!/usr/bin/env node
/*
 * LG webOS Developer Mode session helper.
 *
 *   npm run devmode                    # read token from the TV, show time left
 *   npm run devmode -- --renew         # also renew the session now
 *   npm run devmode -- --device tv2    # a device other than the ares default
 *   npm run devmode -- --token XXXX    # skip reading the TV
 *
 * The token is read over the Developer Mode SSH connection that ares-cli
 * already uses (`ares-novacom --run`), from /var/luna/preferences/devmode_enabled.
 * Renewal is the same request the Developer Mode app's "Extend" button makes.
 */
'use strict';
const https = require('https');
const http = require('http');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BASE = process.env.LGE_DEVMODE_BASE || 'https://developer.lge.com/secure';
const TOKEN_FILE = '/var/luna/preferences/devmode_enabled';

function arg(name) {
  const i = process.argv.indexOf('--' + name);
  if (i === -1) return null;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}

function ares(tool, args) {
  // ARES_BIN_DIR: use another ares-cli install (also used by the tests).
  const dir = process.env.ARES_BIN_DIR || path.join(ROOT, 'node_modules', '.bin');
  const bin = path.join(dir, tool + (process.platform === 'win32' ? '.cmd' : ''));
  return spawnSync(bin, args, { encoding: 'utf8', shell: process.platform === 'win32' });
}

function readTokenFromTv(device) {
  const args = ['--run', 'cat ' + TOKEN_FILE];
  if (device) args.unshift('--device', device);
  const r = ares('ares-novacom', args);
  if (r.error) throw new Error('Could not run ares-novacom (did you run `npm install`?): ' + r.error.message);
  const out = (r.stdout || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const token = out.reverse().find(l => /^[A-Za-z0-9]{16,}$/.test(l));
  if (r.status !== 0 || !token) {
    const msg = ((r.stderr || '') + (r.stdout || '')).trim();
    throw new Error('Could not read the session token from the TV.\n' +
      (msg ? '  ' + msg.split('\n').join('\n  ') + '\n' : '') +
      '  Check that the TV is on, Developer Mode is signed in, and that\n' +
      '  `npx ares-novacom --device ' + (device || '<tv>') + ' --getkey` was done (see README).');
  }
  return token;
}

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

/** "999:58:40" -> hours as a number */
function parseRemaining(json) {
  if (!json || json.result !== 'success' || typeof json.errorMsg !== 'string') return null;
  const p = json.errorMsg.split(':').map(n => parseInt(n, 10));
  if (p.length < 2 || p.some(isNaN)) return null;
  return p[0] + p[1] / 60 + (p[2] || 0) / 3600;
}

function describe(res) {
  return res.json ? JSON.stringify(res.json) : 'HTTP ' + res.status + ' ' + res.body.slice(0, 200);
}

async function main() {
  if (arg('help') || arg('h')) {
    console.log(require('fs').readFileSync(__filename, 'utf8').split('*/')[0]);
    return;
  }
  const device = typeof arg('device') === 'string' ? arg('device') : null;
  let token = typeof arg('token') === 'string' ? arg('token') : null;

  if (!token) {
    console.log('Reading the Developer Mode session token from the TV…');
    token = readTokenFromTv(device);
  }
  const q = '?sessionToken=' + encodeURIComponent(token);
  const checkUrl = BASE + '/CheckDevModeSession.dev' + q;
  const renewUrl = BASE + '/ResetDevModeSession.dev' + q;

  if (arg('renew')) {
    const r = await get(renewUrl);
    const ok = r.status === 200 && /success/.test(r.body);
    console.log(ok ? 'Renewed.' : 'Renewal failed: ' + describe(r));
    if (!ok) process.exitCode = 1;
  }

  const c = await get(checkUrl);
  const hours = parseRemaining(c.json);
  if (hours === null) {
    console.log('Could not read the time left: ' + describe(c));
    console.log('If this says "Check user session", the session has expired: open the Developer Mode app on the TV and sign in again.');
    process.exitCode = 1;
  } else {
    const d = Math.floor(hours / 24);
    console.log('Developer Mode time left: ' + c.json.errorMsg + ' (about ' + (d >= 1 ? d + ' days' : Math.round(hours) + ' hours') + ')');
  }

  console.log('\nFor automatic renewal from Home Assistant, add these to /config/secrets.yaml');
  console.log('and install homeassistant/packages/webos_devmode.yaml (see the README):\n');
  console.log('webos_devmode_renew_url: ' + renewUrl);
  console.log('webos_devmode_check_url: ' + checkUrl);
  console.log('\nKeep the token private: anyone with it can extend or check your TV\'s session.');
}

if (require.main === module) {
  main().catch(err => { console.error(err.message); process.exitCode = 1; });
}

module.exports = { parseRemaining, readTokenFromTv };
