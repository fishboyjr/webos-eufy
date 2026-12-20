#!/usr/bin/env node
/*
 * Set up Eufy Cam Viewer from a computer: checks the eufy bridge (or Home
 * Assistant and go2rtc), then sends the settings to the app on the TV (no typing on the remote).
 *
 *   npm run setup
 *   npm run setup -- --ha-url http://192.168.1.10:8123 --token XXX \
 *                    --go2rtc http://192.168.1.10:1984 --device tv --yes
 *
 * Options:
 *   --server bridge|ha   the eufy TV bridge (bridge/ folder) or Home Assistant
 *                        (default: ask; the bridge if it runs on this machine)
 *   --ha-url URL     bridge / Home Assistant URL as the TV reaches it
 *   --token TOKEN    bridge token or HA long-lived token (otherwise asked, hidden;
 *                    read from the bridge's config when it runs here)
 *   --go2rtc URL     go2rtc URL, or "none" (default: probe HA host :1984)
 *   --device NAME    ares device name (default: the ares default device)
 *   --save           also write js/config.local.js (baked into the next package)
 *   --no-launch      only check; do not send anything to the TV
 *   --yes            accept defaults, no questions
 *
 * Settings are sent with `ares-launch --params '{"setup":{...}}'`, the same
 * launch parameters the Home Assistant setup script uses.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const readline = require('readline');
const { spawnSync } = require('child_process');
const WebSocket = require('ws');

const ROOT = path.resolve(__dirname, '..');
const APP_ID = JSON.parse(fs.readFileSync(path.join(ROOT, 'appinfo.json'), 'utf8')).id;

// ------------------------------------------------------------------ args
const argv = process.argv.slice(2);
function opt(name) {
  const i = argv.indexOf('--' + name);
  if (i === -1) return undefined;
  const v = argv[i + 1];
  return v !== undefined && !v.startsWith('--') ? v : true;
}
const YES = !!opt('yes');

// ------------------------------------------------------------- prompting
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
async function confirm(question, def) {
  const a = (await ask(question + (def ? ' (Y/n)' : ' (y/N)'), def ? 'y' : 'n')).toLowerCase();
  return a.startsWith('y');
}

const ok = s => console.log('  \u2714 ' + s);
const warn = s => console.log('  ! ' + s);
const fail = s => console.log('  \u2716 ' + s);

function normalizeUrl(u) {
  u = String(u || '').trim().replace(/\/+$/, '');
  if (u && !/^https?:\/\//i.test(u)) u = 'http://' + u;
  return u;
}

// -------------------------------------------------------- Home Assistant
function checkHa(haUrl, token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(haUrl.replace(/^http/i, 'ws') + '/api/websocket', { handshakeTimeout: 8000 });
    let id = 0;
    const pending = {};
    const send = msg => new Promise((res, rej) => {
      msg.id = ++id;
      pending[msg.id] = { res, rej };
      ws.send(JSON.stringify(msg));
    });
    const timer = setTimeout(() => { ws.terminate(); reject(new Error('timed out')); }, 15000);
    ws.on('error', err => { clearTimeout(timer); reject(new Error('cannot connect (' + err.message + ')')); });
    ws.on('message', async raw => {
      const msgs = [].concat(JSON.parse(raw));
      for (const m of msgs) {
        if (m.type === 'auth_required') ws.send(JSON.stringify({ type: 'auth', access_token: token }));
        else if (m.type === 'auth_invalid') { clearTimeout(timer); ws.close(); reject(new Error('the token was rejected')); }
        else if (m.type === 'auth_ok') {
          try {
            const states = await send({ type: 'get_states' });
            const registry = await send({ type: 'config/entity_registry/list' }).then(r => r, () => null);
            clearTimeout(timer);
            ws.close();
            resolve({ version: m.ha_version, states, registry });
          } catch (e) { clearTimeout(timer); ws.close(); reject(e); }
        } else if (pending[m.id]) {
          const p = pending[m.id];
          delete pending[m.id];
          if (m.success === false) p.rej(new Error(m.error && m.error.message)); else p.res(m.result);
        }
      }
    });
  });
}

// ---------------------------------------------------------------- go2rtc
function getJson(url) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https:') ? https : http;
    const req = lib.get(url, { timeout: 5000 }, res => {
      let body = '';
      res.on('data', d => { body += d; });
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error('HTTP ' + res.statusCode));
        try { resolve(JSON.parse(body)); } catch (e) { reject(new Error('not go2rtc (bad JSON)')); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', reject);
  });
}

/** The TV app connects from file://, i.e. Origin "null". Does go2rtc allow it? */
function checkOrigin(go2rtcUrl, src) {
  return new Promise(resolve => {
    const ws = new WebSocket(go2rtcUrl.replace(/^http/i, 'ws') + '/api/ws?src=' + encodeURIComponent(src || 'test'),
      { origin: 'null', handshakeTimeout: 5000 });
    ws.on('open', () => { ws.close(); resolve(true); });
    ws.on('unexpected-response', () => resolve(false));
    ws.on('error', () => resolve(false));
  });
}

// ------------------------------------------------------------------ ares
function ares(tool, args) {
  // ARES_BIN_DIR: use another ares-cli install (also used by the tests).
  const dir = process.env.ARES_BIN_DIR || path.join(ROOT, 'node_modules', '.bin');
  const bin = path.join(dir, tool + (process.platform === 'win32' ? '.cmd' : ''));
  return spawnSync(bin, args, { encoding: 'utf8', shell: process.platform === 'win32' });
}
function withDevice(args, device) { return device ? ['--device', device].concat(args) : args; }

// ------------------------------------------------------------------ main
async function setupHa() {
  // 1. Home Assistant
  let haUrl = normalizeUrl(opt('ha-url') || await ask('Home Assistant URL (as the TV reaches it)', 'http://homeassistant.local:8123'));
  let token = typeof opt('token') === 'string' ? opt('token') : await ask('Long-lived access token (input hidden)', undefined, true);
  if (!token) throw new Error('A token is required: Home Assistant > your profile > Security > Long-lived access tokens.');

  console.log('\nChecking Home Assistant at ' + haUrl + ' …');
  let ha;
  try {
    ha = await checkHa(haUrl, token);
  } catch (e) {
    fail('Home Assistant: ' + e.message);
    process.exitCode = 1;
    return null;
  }
  const cams = ha.states.filter(s => s.entity_id.startsWith('camera.'));
  ok('Connected (Home Assistant ' + ha.version + ')');
  if (cams.length) ok(cams.length + ' camera' + (cams.length === 1 ? '' : 's') + ': ' + cams.map(c => c.attributes.friendly_name || c.entity_id).join(', '));
  else warn('No camera entities yet. Set up the eufy_security integration first.');
  if (ha.registry) ok('Token can read the entity registry: sensors pair with cameras by device');
  else warn('Not an admin token: motion sensors will pair with cameras by name only');
  if (/\.local(:|$)/.test(haUrl.replace(/^https?:\/\//, ''))) {
    warn('The TV may not resolve .local names. If it cannot connect, use the IP address instead.');
  }

  // 2. go2rtc
  let g2r = opt('go2rtc');
  if (g2r === undefined) {
    const guess = 'http://' + haUrl.replace(/^https?:\/\//, '').replace(/[:/].*$/, '') + ':1984';
    const found = await getJson(guess + '/api/streams').then(() => true, () => false);
    g2r = await ask('go2rtc URL ("none" to skip)', found ? guess : 'none');
  }
  g2r = g2r === 'none' || g2r === true ? '' : normalizeUrl(g2r);
  if (g2r) {
    console.log('\nChecking go2rtc at ' + g2r + ' …');
    try {
      const streams = Object.keys(await getJson(g2r + '/api/streams') || {});
      ok('go2rtc streams: ' + (streams.join(', ') || '(none)'));
      if (await checkOrigin(g2r, streams[0])) ok('Accepts connections from the TV app');
      else fail('go2rtc refuses the TV app. Add this to go2rtc.yaml and restart it:\n      api:\n        origin: "*"');
      const missing = cams.map(c => c.entity_id.slice(7)).filter(oid => streams.indexOf(oid) === -1);
      if (missing.length && streams.length) {
        warn('No go2rtc stream named after: ' + missing.join(', ') + '. Those cameras use HA streams instead,');
        warn('or map them in js/config.js: cameraOptions: { \'camera.' + missing[0] + '\': { go2rtc: \'<stream name>\' } }');
      }
    } catch (e) {
      fail('go2rtc: ' + e.message + ' (live view will use Home Assistant streams)');
      if (!(await confirm('Keep this go2rtc URL anyway?', false))) g2r = '';
    }
  }

  return { backend: 'ha', haUrl, haToken: token, go2rtcUrl: g2r };
}

/** The eufy TV bridge's config, when it runs on this machine. */
function localBridge() {
  try {
    const file = require('../bridge/lib/config').file();
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) { return null; }
}

function lanAddress() {
  const ifs = require('os').networkInterfaces();
  const names = Object.keys(ifs).sort((a, b) => (a === 'en0' ? -1 : b === 'en0' ? 1 : a.localeCompare(b)));
  for (const n of names) {
    for (const a of ifs[n] || []) {
      if (a.family === 'IPv4' && !a.internal && !/^169\.254\./.test(a.address)) return a.address;
    }
  }
  return '127.0.0.1';
}

async function setupBridge() {
  const local = localBridge();
  const port = (local && local.port) || 8124;
  const def = 'http://' + lanAddress() + ':' + port;
  const url = normalizeUrl(opt('ha-url') || await ask('eufy bridge URL (as the TV reaches it)', def));
  let token = typeof opt('token') === 'string' ? opt('token') : (local && local.token) || '';
  if (!token) token = await ask('Bridge token (shown on the bridge status page)', undefined, true);
  if (!token) throw new Error('A bridge token is required: run `npm run setup` in the bridge folder first.');
  if (/^http:\/\/(localhost|127\.)/.test(url)) warn('The TV cannot reach localhost: use this Mac\'s network address.');

  console.log('\nChecking the eufy bridge at ' + url + ' …');
  let br;
  try {
    br = await checkHa(url, token);
  } catch (e) {
    fail('eufy bridge: ' + e.message);
    console.log(/rejected/.test(e.message)
      ? '    The token is on the bridge status page (http://localhost:' + port + '/ on the bridge Mac).'
      : '    Is it running? `npm run status` in the bridge folder.');
    process.exitCode = 1;
    return null;
  }
  const cams = br.states.filter(s => s.entity_id.startsWith('camera.'));
  ok('Connected (' + br.version + ')');
  if (cams.length) ok(cams.length + ' camera' + (cams.length === 1 ? '' : 's') + ': ' + cams.map(c => c.attributes.friendly_name).join(', '));
  else warn('No cameras yet: check the eufy login on the bridge status page (http://localhost:' + port + '/).');
  return { backend: 'bridge', haUrl: url, haToken: token };
}

async function main() {
  if (opt('help') || opt('h')) {
    console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0]);
    return;
  }
  console.log('Eufy Cam Viewer setup');

  // 1. What to connect to
  let server = opt('server');
  if (server !== 'bridge' && server !== 'ha') {
    const bridgeHere = await getJson('http://127.0.0.1:' + ((localBridge() || {}).port || 8124) + '/bridge/info').then(r => r && r.bridge, () => false);
    if (opt('ha-url') && !bridgeHere) server = 'ha';
    else {
      const a = await ask('Connect the TV to (1) the eufy bridge or (2) Home Assistant', bridgeHere ? '1' : '2');
      server = a === '2' || /^h/i.test(a) ? 'ha' : 'bridge';
    }
  }
  const setup = server === 'bridge' ? await setupBridge() : await setupHa();
  if (!setup) return;

  // 3. Optional: bake into config.local.js
  if (opt('save') || (!YES && await confirm('\nAlso save to js/config.local.js (included in future packages)?', false))) {
    const file = path.join(ROOT, 'js', 'config.local.js');
    fs.writeFileSync(file,
      '// Written by `npm run setup`. Git-ignored. Contains your Home Assistant token:\n' +
      '// do not share an .ipk built with this file.\n' +
      'Object.assign(window.EUFY_VIEWER_DEFAULTS, ' + JSON.stringify(setup, null, 2) + ');\n', { mode: 0o600 });
    ok('Wrote js/config.local.js');
  }

  if (opt('no-launch')) return;

  // 4. Send to the TV
  const device = typeof opt('device') === 'string' ? opt('device') : null;
  console.log('\nSending settings to the TV' + (device ? ' "' + device + '"' : '') + ' …');
  const list = ares('ares-install', withDevice(['--list'], device));
  if (list.status !== 0) {
    fail('Cannot reach the TV with ares-cli:\n    ' + ((list.stderr || list.stdout || '').trim().split('\n').join('\n    ')));
    console.log('    Run `npx ares-setup-device` and `npx ares-novacom --device <tv> --getkey` first (see README).');
    process.exitCode = 1;
    return;
  }
  if (list.stdout.indexOf(APP_ID) === -1) {
    warn('The app is not installed on this TV.');
    if (!(await confirm('Package and install it now?', true))) { process.exitCode = 1; return; }
    const pkg = spawnSync(process.execPath, [path.join(__dirname, 'package.js')], { stdio: 'inherit' });
    if (pkg.status !== 0) throw new Error('Packaging failed');
    const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'appinfo.json'), 'utf8')).version;
    const ipk = path.join(ROOT, 'dist', APP_ID + '_' + version + '_all.ipk');
    const inst = ares('ares-install', withDevice([ipk], device));
    if (inst.status !== 0) throw new Error('Install failed: ' + (inst.stderr || inst.stdout));
    ok('Installed');
  }
  const launch = ares('ares-launch', withDevice([APP_ID, '--params', JSON.stringify({ setup })], device));
  if (launch.status !== 0) {
    fail('Launch failed: ' + (launch.stderr || launch.stdout).trim());
    process.exitCode = 1;
    return;
  }
  ok('Done. The app on the TV should show your cameras now.');
  console.log(setup.backend === 'bridge'
    ? '\nDeveloper Mode renewal: answer yes to it in `npm run setup` in the bridge folder.'
    : '\nNext: `npm run devmode` keeps Developer Mode from expiring (see README).');
}

main().then(() => { if (rl) rl.close(); }, err => {
  console.error('\n' + err.message);
  if (rl) rl.close();
  process.exitCode = 1;
});
