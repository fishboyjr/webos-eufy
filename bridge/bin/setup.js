#!/usr/bin/env node
'use strict';
/*
 * Set up the eufy TV bridge on this Mac:
 *   1. eufy account (and the verification code / captcha eufy may ask for)
 *   2. optional: keep the TV's Developer Mode alive
 *   3. run the bridge in the background (launchd)
 *   4. send the bridge address and token to the TV app
 *
 *   npm run setup            (in the bridge folder)
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { spawnSync } = require('child_process');
const config = require('../lib/config');
const ffmpeg = require('../lib/ffmpeg');

const REPO = path.resolve(__dirname, '..', '..');

let rl = null;
const lines = [];      // answers typed (or piped) before a question was asked
let waiting = null;
function iface() {
  if (!rl) {
    rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY });
    rl._writeToOutput = function (s) { if (!rl.muted) rl.output.write(s); };
    rl.on('line', l => { if (waiting) { const w = waiting; waiting = null; w(l); } else lines.push(l); });
    rl.on('close', () => { if (waiting) { const w = waiting; waiting = null; w(''); } });
  }
  return rl;
}
function ask(question, def, hidden) {
  if (typeof YES !== 'undefined' && YES && def !== undefined) return Promise.resolve(def);
  return new Promise(resolve => {
    const r = iface();
    r.output.write(question + (def ? ' [' + def + ']' : '') + ': ');
    r.muted = !!hidden;
    const done = answer => {
      r.muted = false;
      if (hidden || !process.stdin.isTTY) r.output.write('\n');
      resolve(String(answer).trim() || def || '');
    };
    if (lines.length) done(lines.shift()); else waiting = done;
  });
}
async function yes(q, def) {
  const a = (await ask(q + (def ? ' (Y/n)' : ' (y/N)'))).toLowerCase();
  return a ? a.startsWith('y') : def;
}
const ok = s => console.log('  \u2714 ' + s);
const warn = s => console.log('  ! ' + s);

/** LAN address the TV can reach, preferring Ethernet (en0) on a Mac mini. */
function lanAddress() {
  const ifs = os.networkInterfaces();
  const names = Object.keys(ifs).sort((a, b) => (a === 'en0' ? -1 : b === 'en0' ? 1 : a.localeCompare(b)));
  for (const n of names) {
    for (const a of ifs[n] || []) {
      if (a.family === 'IPv4' && !a.internal && !/^169\.254\./.test(a.address)) return a.address;
    }
  }
  return '127.0.0.1';
}

/** Log in to eufy once in the foreground, answering 2FA / captcha prompts. */
async function login(cfg) {
  const EufySource = process.argv.indexOf('--fake') !== -1 ? require('../lib/fake-source') : require('../lib/eufy-source');
  const log = { info() {}, warn: m => warn(m), error: m => warn(m) };
  const src = new EufySource(cfg, log);
  const cams = new Map();
  src.on('camera', c => cams.set(c.serial, c));

  const result = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no answer from eufy within 2 minutes')), 120000);
    src.on('status', async st => {
      try {
        if (st.state === 'connected') { clearTimeout(timer); resolve(); }
        else if (st.state === 'tfa') {
          const code = await ask('  eufy sent a verification code (email or SMS). Code');
          await src.submitCode(code);
        } else if (st.state === 'captcha') {
          const file = path.join(config.home(), 'captcha.png');
          fs.writeFileSync(file, Buffer.from(String(st.captcha).replace(/^data:image\/\w+;base64,/, ''), 'base64'));
          if (process.platform === 'darwin') spawnSync('open', [file]);
          const code = await ask('  eufy wants a captcha (opened ' + file + '). Characters');
          await src.submitCaptcha(code);
        } else if (st.state === 'error') {
          clearTimeout(timer); reject(new Error(st.message || 'login failed'));
        }
      } catch (e) { clearTimeout(timer); reject(e); }
    });
  });
  await src.start();
  await result;
  await new Promise(r => setTimeout(r, process.argv.indexOf('--fake') !== -1 ? 300 : 8000)); // devices arrive shortly after connecting
  src.close();
  return Array.from(cams.values());
}

async function main() {
  console.log('eufy TV bridge setup\n');
  const major = parseInt(process.versions.node, 10);
  if (major < 24) warn('Node ' + process.versions.node + ' found; eufy-security-client needs Node 24 or newer (brew install node).');

  const ff = ffmpeg.find(config.load());
  if (ff) ok('ffmpeg: ' + ff.path + (ff.encoders.videotoolbox ? ' (hardware encoding available)' : ''));
  else warn('ffmpeg not found. Run `npm install` here, or `brew install ffmpeg`. Live video needs it.');

  const cfg = config.load();
  console.log('\n1. eufy account');
  console.log('   Tip: eufy allows one app session per account. Many people create a second');
  console.log('   eufy account, share the cameras to it from the eufy app, and use that here.');
  cfg.eufy.username = await ask('   eufy email', cfg.eufy.username);
  const pw = await ask('   eufy password' + (cfg.eufy.password ? ' (Enter keeps the saved one)' : ''), undefined, true);
  if (pw) cfg.eufy.password = pw;
  cfg.eufy.country = (await ask('   Country code of the eufy account', cfg.eufy.country || 'US')).toUpperCase();
  config.save(cfg);
  ok('Saved to ' + config.file() + ' (readable only by you)');

  if (await yes('   Log in to eufy now to check?', true)) {
    try {
      const cams = await login(cfg);
      ok('Logged in. Cameras: ' + (cams.map(c => c.name + (c.online ? '' : ' (offline)')).join(', ') || 'none found'));
    } catch (e) {
      warn('eufy login: ' + e.message);
      warn('Check the email/password/country, then run setup again.');
      process.exitCode = 1;
      return;
    }
  }

  console.log('\n2. Keep the TV\'s Developer Mode alive');
  if (await yes('   Renew Developer Mode from the bridge every day?', true)) {
    let token = '';
    if (fs.existsSync(path.join(REPO, 'node_modules', '.bin', 'ares-novacom'))) {
      try {
        console.log('   Reading the session token from the TV (it must be on)…');
        token = require(path.join(REPO, 'tools', 'devmode.js')).readTokenFromTv(null);
        ok('Got the token from the TV');
      } catch (e) {
        warn(e.message.split('\n')[0]);
      }
    } else {
      warn('ares-cli is not installed in the repo (run `npm install` at the repo root).');
    }
    if (!token) token = await ask('   Paste the token (`npm run devmode` at the repo root prints it), or Enter to skip');
    if (token) { cfg.devModeToken = token.trim(); config.save(cfg); ok('Developer Mode renewal on'); }
  }

  console.log('\n3. Run in the background');
  if (process.platform === 'darwin') {
    if (await yes('   Start the bridge now and at every login?', true)) {
      const r = spawnSync(process.execPath, [path.join(__dirname, 'service.js'), 'install'], { stdio: 'inherit' });
      if (r.status !== 0) process.exitCode = 1;
    }
    console.log('   Keep the Mac awake: System Settings > Energy > "Prevent automatic sleeping');
    console.log('   when the display is off". If macOS asks whether node may accept incoming');
    console.log('   connections, choose Allow.');
  } else {
    console.log('   Start it with `npm start` (see the README for running it as a service).');
  }

  console.log('\n4. Connect the TV');
  const url = 'http://' + lanAddress() + ':' + cfg.port;
  console.log('   Bridge address for the TV: ' + url);
  console.log('   Bridge token:              ' + cfg.token);
  if (fs.existsSync(path.join(REPO, 'node_modules', '.bin', 'ares-launch')) &&
      await yes('   Send these to the app on the TV now?', true)) {
    spawnSync(process.execPath, [path.join(REPO, 'tools', 'setup.js'), '--server', 'bridge', '--ha-url', url,
      '--token', cfg.token, '--yes'], { stdio: 'inherit' });
  } else {
    console.log('   Enter them in the app\'s Settings (Connect to: eufy bridge), or run');
    console.log('   `npm run setup` at the repo root once ares-cli is set up.');
  }
}

main().then(() => { if (rl) rl.close(); }, e => {
  console.error('\n' + e.message);
  if (rl) rl.close();
  process.exitCode = 1;
});
