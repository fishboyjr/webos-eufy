#!/usr/bin/env node
'use strict';
/*
 * The bridge's connection to the TV, for TV notifications over other apps.
 *   node bin/tv.js pair            pair once (accept the prompt on the TV)
 *   node bin/tv.js test [toast|alert]  send a test notification
 *   node bin/tv.js front           which app is on screen
 *   --host <ip>                    TV address (default: from ares-setup-device)
 */
const config = require('../lib/config');
const { TvNotifier, aresTvHost } = require('../lib/tv-notify');

function arg(name) {
  const i = process.argv.indexOf('--' + name);
  return i === -1 ? undefined : process.argv[i + 1];
}

async function main() {
  const cmd = process.argv[2] || 'pair';
  const cfg = config.load();
  if (arg('host')) cfg.tvHost = arg('host');
  const host = cfg.tvUrl || cfg.tvHost || aresTvHost(cfg.tvDevice);
  if (!host) throw new Error('No TV address. Pass --host <tv ip>, or add the TV with `npx ares-setup-device` first.');
  if (arg('host')) { const saved = config.load(); saved.tvHost = cfg.tvHost; config.save(saved); }

  const log = { info: m => console.log(m), warn: m => console.log(m), error: m => console.error(m) };
  const fakeSource = { picture: () => null, on() {}, removeListener() {} };
  const n = new TvNotifier(cfg, fakeSource, log);
  console.log('TV: ' + host);
  console.log('If the TV asks to allow a new device, choose Allow (the first time only).');
  await n.connect(60000);

  if (cmd === 'pair') {
    console.log('Paired. The bridge can now show notifications on the TV.');
    console.log('Restart it to pick this up: node bin/service.js restart');
  } else if (cmd === 'front') {
    console.log('On screen: ' + JSON.stringify(await n.request('ssap://com.webos.applicationManager/getForegroundAppInfo', {})));
  } else if (cmd === 'test') {
    cfg.notifyStyle = process.argv[3] === 'alert' ? 'alert' : 'toast';
    await n.notify({ serial: 'test', kind: 'ring', state: true }, { name: 'Front Door (test)' }, 'camera.test', Date.now(), true);
    console.log('Sent. Did a notification appear on the TV?');
  } else {
    throw new Error('Unknown command ' + cmd + ' (pair, test, front)');
  }
  setTimeout(() => { n.close(); process.exit(0); }, 1500);
}

main().catch(e => { console.error(e.message); process.exit(1); });
