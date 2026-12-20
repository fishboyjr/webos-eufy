#!/usr/bin/env node
'use strict';
/*
 * The bridge's connection to the TV, for TV notifications over other apps.
 *   node bin/tv.js pair            pair once (accept the prompt on the TV)
 *   node bin/tv.js test [toast|alert|picture] [camera.x]  send a test notification
 *                                  (camera.x: the camera View opens)
 *                                  (picture: with a test picture attached)
 *   node bin/tv.js front           which app is on screen
 *   node bin/tv.js style toast|alert   choose the notification style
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
  if (cmd === 'style') {
    const style = process.argv[3];
    if (style !== 'toast' && style !== 'alert') throw new Error('Use: node bin/tv.js style toast|alert');
    cfg.notifyStyle = style;
    config.save(cfg);
    console.log('Notifications are now ' + (style === 'alert' ? 'alerts (stay until you choose View or Dismiss)' : 'toasts (go away by themselves)') + '.');
    console.log('Restart the bridge to use it: node bin/service.js restart');
    return;
  }
  if (arg('host')) cfg.tvHost = arg('host');
  const host = cfg.tvUrl || cfg.tvHost || aresTvHost(cfg.tvDevice);
  if (!host) throw new Error('No TV address. Pass --host <tv ip>, or add the TV with `npx ares-setup-device` first.');
  if (arg('host')) { const saved = config.load(); saved.tvHost = cfg.tvHost; config.save(saved); }

  const log = {
    info: m => console.log(m),
    warn: m => {
      console.log(m);
      if (/too many pairing requests/.test(m)) {
        console.log('  The TV is already showing a pairing request (perhaps from the bridge service).');
        console.log('  Answer or close it on the TV, wait a minute, then run this again.');
      }
    },
    error: m => console.error(m)
  };
  const fakeSource = { picture: () => null, on() {}, removeListener() {} };
  const n = new TvNotifier(cfg, fakeSource, log);
  console.log('TV: ' + host);
  console.log('If the TV asks to allow a new device, choose Allow (the first time only).');
  try {
    const tv = await n.connect(60000, true);
    // The commands below open their own connection, as the bridge does.
    if (cmd !== 'pair') { tv.disconnect(); await new Promise(r => setTimeout(r, 300)); }
  } catch (e) {
    if (n.paired) {
      console.log('The bridge is already paired with this TV (' + n.keyFile() + ').');
      console.log('If the TV keeps refusing, delete that file and run this again.');
    }
    throw e;
  }

  if (cmd === 'pair') {
    console.log('Paired. The bridge can now show notifications on the TV.');
    console.log('Restart it to pick this up: node bin/service.js restart');
  } else if (cmd === 'front') {
    console.log('On screen: ' + JSON.stringify(await n.request('ssap://com.webos.applicationManager/getForegroundAppInfo', {})));
  } else if (cmd === 'test') {
    const kind = process.argv[3] || 'toast';
    if (kind === 'picture') cfg.notifyPicture = true;
    cfg.notifyStyle = kind === 'alert' ? 'alert' : 'toast';
    let picture = null;
    if (kind === 'picture') {
      // A test picture, the size of a doorbell snapshot.
      const ff = require('../lib/ffmpeg').find(cfg);
      if (ff) {
        const r = require('child_process').spawnSync(ff.path, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
          '-i', 'testsrc2=size=1600x1200', '-frames:v', '1', '-f', 'mjpeg', 'pipe:1'], { maxBuffer: 20e6 });
        if (r.status === 0) picture = { data: r.stdout, mime: 'image/jpeg', time: Date.now() };
      }
    }
    // Optional camera for View to open, e.g. camera.doorbell (see the status page).
    const camera = process.argv[4] || 'camera.test';
    const name = camera === 'camera.test' ? 'Front Door (test)' : camera.replace(/^camera\./, '').replace(/_/g, ' ') + ' (test)';
    await n.notify({ serial: 'test', kind: 'ring', state: true, picture }, { name }, camera, Date.now(), true);
    console.log('Sent. Did a notification appear on the TV?');
    if (n.pendingClose) {
      console.log('Leave the alert alone to see it close by itself (' + (cfg.alertSeconds === undefined ? 30 : cfg.alertSeconds) + ' s)...');
      await n.pendingClose;
    }
  } else {
    throw new Error('Unknown command ' + cmd + ' (pair, test, front)');
  }
  setTimeout(() => { n.close(); process.exit(0); }, 1500);
}

main().catch(e => { console.error(e.message); process.exit(1); });
