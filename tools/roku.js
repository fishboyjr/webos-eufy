#!/usr/bin/env node
'use strict';
/*
 * Roku channel helper (run on the Mac with the bridge).
 *
 *   npm run roku:package               zip roku/ into dist/eufy-roku.zip
 *   npm run roku:install -- <roku-ip>  sideload it (asks for the Developer Mode password)
 *   npm run roku:setup -- <roku-ip>    send the bridge's address and token to the channel,
 *                                      and remember the Roku for ring launches
 *   npm run roku:test -- [camera]      open the channel on a camera, as a ring does
 *   node tools/roku.js front           which channel is in front
 *
 * The Roku address is remembered in the bridge config (rokuHost) after
 * install or setup. ROKU_PASSWORD skips the password question.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'roku');
const ZIP = path.join(ROOT, 'dist', 'eufy-roku.zip');
const config = require(path.join(ROOT, 'bridge', 'lib', 'config'));
const { ecp } = require(path.join(ROOT, 'bridge', 'lib', 'roku-launcher'));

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

function ask(q, hidden) {
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) rl._writeToOutput = s => { if (s.indexOf(q) === 0) process.stdout.write(s); };
    rl.question(q, a => { rl.close(); if (hidden) process.stdout.write('\n'); resolve(a.trim()); });
  });
}

function rokuHost(cfg, given) {
  const h = given || cfg.rokuHost;
  if (!h) {
    console.error('Which Roku? Give its address, e.g. npm run roku:setup -- 192.168.1.30');
    console.error('(On the Roku: Settings > Network > About.)');
    process.exit(1);
  }
  if (given && given !== cfg.rokuHost) {
    cfg.rokuHost = given;
    config.save(cfg);
    console.log('Remembered the Roku at ' + given + ' (rokuHost in the bridge config).');
  }
  return h;
}

function pack() {
  fs.mkdirSync(path.dirname(ZIP), { recursive: true });
  fs.rmSync(ZIP, { force: true });
  // manifest must sit at the top of the zip.
  const r = spawnSync('zip', ['-r', '-X', '-q', ZIP, 'manifest', 'source', 'components', 'images'], { cwd: SRC, stdio: 'inherit' });
  if (r.status !== 0) { console.error('zip failed'); process.exit(1); }
  console.log('Built ' + path.relative(ROOT, ZIP));
}

async function install(host) {
  pack();
  const pass = process.env.ROKU_PASSWORD || await ask('Roku Developer Mode password (user rokudev): ', true);
  // The Roku's installer page uses digest auth; curl does that for us.
  const r = spawnSync('curl', ['-sS', '--fail-with-body', '--digest', '-u', 'rokudev:' + pass,
    '-F', 'mysubmit=Install', '-F', 'archive=@' + ZIP, 'http://' + host + '/plugin_install'], { encoding: 'utf8' });
  const out = (r.stdout || '') + (r.stderr || '');
  const msg = (out.match(/Install Success|Identical to previous version|Install Failure[^<"]*|Unauthorized/i) || [''])[0];
  if (r.status !== 0 && !/Identical/i.test(out)) {
    console.error('Install failed' + (msg ? ': ' + msg : '') + (/401|Unauthorized/i.test(out) ? ' (wrong password?)' : ''));
    if (!msg) console.error(out.trim().split('\n').slice(-3).join('\n'));
    process.exit(1);
  }
  console.log('Installed on the Roku' + (msg ? ' (' + msg + ')' : '') + '.');
}

async function setup(cfg, host) {
  const bridgeUrl = 'http://' + lanAddress() + ':' + cfg.port;
  const q = 'bridgeUrl=' + encodeURIComponent(bridgeUrl) + '&token=' + encodeURIComponent(cfg.token);
  await ecp(host, 'POST', '/launch/' + encodeURIComponent(cfg.rokuChannelId || 'dev') + '?' + q);
  console.log('Sent the bridge address (' + bridgeUrl + ') and token to the channel on the Roku.');
  console.log('Restart the bridge so rings open the channel: node bridge/bin/service.js restart');
}

async function main() {
  const [cmd, a1] = process.argv.slice(2);
  const cfg = config.load();
  if (cmd === 'package') return pack();
  if (cmd === 'install') return install(rokuHost(cfg, a1));
  if (cmd === 'setup') return setup(cfg, rokuHost(cfg, a1));
  if (cmd === 'test') {
    const host = rokuHost(cfg);
    const cam = a1 ? (a1.indexOf('camera.') === 0 ? a1 : 'camera.' + a1) : 'camera.doorbell';
    await ecp(host, 'POST', '/launch/' + encodeURIComponent(cfg.rokuChannelId || 'dev') +
      '?contentId=' + encodeURIComponent(cam) + '&mediaType=live&reason=Test');
    return console.log('Asked the Roku to open the channel on ' + cam + '.');
  }
  if (cmd === 'front') {
    const xml = await ecp(rokuHost(cfg), 'GET', '/query/active-app');
    const m = /<app[^>]*\bid="([^"]*)"[^>]*>([^<]*)</.exec(xml);
    return console.log(m ? 'In front: ' + m[2] + ' (' + m[1] + ')' : 'Home screen');
  }
  console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(3, 16).map(l => l.replace(/^ \*? ?/, '')).join('\n'));
}

main().catch(err => { console.error(err.message); process.exit(1); });
