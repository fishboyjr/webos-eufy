#!/usr/bin/env node
'use strict';
/*
 * Run the bridge in the background on macOS, started at login and restarted
 * if it stops (a launchd user agent).
 *   node bin/service.js install | uninstall | status | restart
 * Logs: ~/Library/Logs/eufy-tv-bridge.log
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');

const LABEL = 'io.github.fishboyjr.eufybridge';
const PLIST = path.join(os.homedir(), 'Library', 'LaunchAgents', LABEL + '.plist');
const LOG = path.join(os.homedir(), 'Library', 'Logs', 'eufy-tv-bridge.log');
const BRIDGE = path.resolve(__dirname, 'bridge.js');
const domain = () => 'gui/' + process.getuid();

function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;'); }

function plist() {
  const pathEnv = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin', path.dirname(process.execPath)].join(':');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${esc(process.execPath)}</string>
    <string>${esc(BRIDGE)}</string>
  </array>
  <key>WorkingDirectory</key><string>${esc(path.dirname(path.dirname(BRIDGE)))}</string>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>${esc(pathEnv)}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>15</integer>
  <key>StandardOutPath</key><string>${esc(LOG)}</string>
  <key>StandardErrorPath</key><string>${esc(LOG)}</string>
</dict>
</plist>
`;
}

function launchctl(args, quiet) {
  const r = spawnSync('launchctl', args, { encoding: 'utf8' });
  if (r.status !== 0 && !quiet) console.error('launchctl ' + args.join(' ') + ': ' + (r.stderr || r.stdout).trim());
  return r;
}

function info(port) {
  return new Promise(resolve => {
    http.get({ host: '127.0.0.1', port, path: '/bridge/info', timeout: 2000 }, r => {
      let b = ''; r.on('data', d => { b += d; }); r.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { resolve(null); } });
    }).on('error', () => resolve(null));
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitUp(port, seconds) {
  for (let i = 0; i < seconds * 2; i++) {
    const r = await info(port);
    if (r) return r;
    await new Promise(r2 => setTimeout(r2, 500));
  }
  return null;
}

async function main() {
  const cmd = process.argv[2] || 'status';
  const port = require('../lib/config').load().port;
  if (process.platform !== 'darwin') {
    console.log('The background service installer is for macOS. On Linux, run `node ' + BRIDGE + '`');
    console.log('from a systemd user unit (Restart=always); on Windows, from Task Scheduler at log-on.');
    process.exitCode = cmd === 'status' ? 0 : 1;
    return;
  }
  if (cmd === 'install' || cmd === 'restart') {
    fs.mkdirSync(path.dirname(PLIST), { recursive: true });
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    fs.writeFileSync(PLIST, plist());
    const target = domain() + '/' + LABEL;
    launchctl(['bootout', target], true);
    // bootout returns before the old job is gone; bootstrapping too soon fails
    // with "5: Input/output error". Wait for it to go, then retry a few times.
    for (let i = 0; i < 20 && launchctl(['print', target], true).status === 0; i++) await sleep(500);
    let r;
    for (let i = 0; i < 5; i++) {
      r = launchctl(['bootstrap', domain(), PLIST], true);
      if (r.status === 0) break;
      await sleep(1000);
    }
    if (r.status !== 0) {
      console.error('launchctl bootstrap ' + domain() + ' ' + PLIST + ': ' + (r.stderr || r.stdout).trim());
      process.exitCode = 1;
      return;
    }
    launchctl(['enable', domain() + '/' + LABEL], true);
    const up = await waitUp(port, 20);
    console.log(up ? 'Bridge service running on port ' + port + ' (eufy: ' + up.eufy + ').'
      : 'Service installed, but the bridge is not answering yet. Check ' + LOG);
    console.log('It starts automatically when you log in. Logs: ' + LOG);
    if (!up) process.exitCode = 1;
  } else if (cmd === 'uninstall') {
    launchctl(['bootout', domain() + '/' + LABEL], true);
    try { fs.unlinkSync(PLIST); } catch (e) { /* not installed */ }
    console.log('Bridge service removed.');
  } else {
    const installed = fs.existsSync(PLIST);
    const up = await info(port);
    console.log('Service: ' + (installed ? 'installed' : 'not installed') +
      ' · bridge: ' + (up ? 'running, eufy ' + up.eufy + ', ' + up.cameras + ' cameras' : 'not running'));
    console.log('Status page: http://localhost:' + port + '/   Logs: ' + LOG);
  }
}

if (require.main === module) main().catch(e => { console.error(e.message); process.exitCode = 1; });
module.exports = { waitUp, info };
