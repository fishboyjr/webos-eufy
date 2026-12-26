#!/usr/bin/env node
/*
 * End-to-end: the webOS app (headless Chromium) against the bridge running
 * with fake cameras. Needs ffmpeg with libx264 (and libx265 for the H.265
 * check) and Playwright, both available in the repo's dev setup.
 *   npm test   (in bridge/)
 */
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const ROOT = path.resolve(__dirname, '..', '..');
const SHOTS = process.env.SHOTS || path.join(ROOT, 'dist', 'shots');
const PORT = 28300;
const LGE_PORT = 28301;
const sleep = ms => new Promise(r => setTimeout(r, ms));
function check(cond, label) {
  if (!cond) throw new Error('FAIL: ' + label);
  console.log('ok  -', label);
}
function getJson(port, p) {
  return new Promise((res, rej) => http.get({ host: '127.0.0.1', port, path: p }, r => {
    let b = ''; r.on('data', d => { b += d; }); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { res(b); } });
  }).on('error', rej));
}
function startBridge(home, port, env) {
  const p = spawn(process.execPath, [path.join(__dirname, '..', 'bin', 'bridge.js'), '--fake', '--port', String(port)],
    { env: Object.assign({}, process.env, { BRIDGE_HOME: home }, env || {}) });
  p.log = '';
  p.stdout.on('data', d => { p.log += d; });
  p.stderr.on('data', d => { p.log += d; });
  return p;
}

(async () => {
  let chromium;
  try { chromium = require('playwright').chromium; } catch (e) {
    chromium = require(require.resolve('playwright', { paths: [ROOT, '/opt/node22/lib/node_modules'] })).chromium;
  }
  fs.mkdirSync(SHOTS, { recursive: true });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-test-'));
  const token = 'test-token-123';
  // Stand-in for the TV's network control interface (SSAP), for notifications.
  const WebSocket = require('ws');
  const SSAP_PORT = 28390;
  const ssap = { requests: [], front: 'com.webos.app.livetv' };
  const ssapServer = new WebSocket.Server({ port: SSAP_PORT });
  // Like a real TV: once another client registers with the same key, the
  // older connection stays open but gets no answers.
  let latest = null;
  ssapServer.on('connection', ws => ws.on('message', raw => {
    const m = JSON.parse(raw);
    if (m.type === 'register') { latest = ws; return ws.send(JSON.stringify({ type: 'registered', id: m.id, payload: { 'client-key': 'k-test' } })); }
    if (ws !== latest) return;
    // Some TVs never answer a toast whose picture they dislike.
    if (ssap.dropIcons && /createToast/.test(m.uri) && m.payload && m.payload.iconData) { ssap.dropped = (ssap.dropped || 0) + 1; return; }
    ssap.requests.push(m);
    const payload = /getForegroundAppInfo/.test(m.uri) ? { returnValue: true, appId: ssap.front }
      : /createAlert/.test(m.uri) ? { returnValue: true, alertId: 'alert-1' } : { returnValue: true };
    ws.send(JSON.stringify({ type: 'response', id: m.id, payload }));
  }));

  // Stand-in for a Roku's ECP (port 8060): records channel launches.
  const ECP_PORT = 28391;
  const roku = { launches: [], front: 'tvinput.hdmi1' };
  const ecpServer = http.createServer((q, r) => {
    if (q.url === '/query/active-app') return r.end('<active-app><app id="' + roku.front + '">Front</app></active-app>');
    if (q.method === 'POST' && q.url.indexOf('/launch/dev?') === 0) roku.launches.push(new URL(q.url, 'http://roku').searchParams);
    r.end('');
  }).listen(ECP_PORT);

  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
    token, idleStopSeconds: 2, devModeToken: 'abc123devmode', rokuHost: '127.0.0.1:' + ECP_PORT,
    launchOn: ['ring'], tvUrl: 'ws://127.0.0.1:' + SSAP_PORT, notifyPicture: true, prewarmSeconds: 3, transcode: 'always'
  }));

  // Stand-in for LG's Developer Mode endpoints: 40 hours left.
  const lge = http.createServer((q, r) => {
    r.end(q.url.indexOf('Check') !== -1
      ? '{"result":"success","errorCode":"200","errorMsg":"40:00:00"}'
      : '{"result":"success","errorCode":"200","errorMsg":"Success"}');
  }).listen(LGE_PORT);

  // Stand-in for ares-launch: records how the bridge opens the app on the TV.
  const aresDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-ares-'));
  const launchLog = path.join(aresDir, 'launches.txt');
  fs.writeFileSync(path.join(aresDir, 'ares-launch'),
    "require('fs').appendFileSync(" + JSON.stringify(launchLog) + ", JSON.stringify(process.argv.slice(2)) + '\\n');\n");
  const bridge = startBridge(home, PORT, { LGE_DEVMODE_BASE: 'http://127.0.0.1:' + LGE_PORT, DEVMODE_RENEW_DELAY: '1', ARES_BIN_DIR: aresDir });
  let bridge265 = null;
  const browser = await chromium.launch();
  const errors = [];
  try {
    await sleep(1500);
    const info = await getJson(PORT, '/bridge/info');
    check(info.bridge === true && info.cameras === 3, 'bridge is up with 3 fake cameras');

    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
    page.on('pageerror', e => errors.push(e.message));
    const params = { setup: { backend: 'bridge', haUrl: 'http://127.0.0.1:' + PORT, haToken: token } };
    await page.goto('file://' + path.join(ROOT, 'index.html') + '?params=' + encodeURIComponent(JSON.stringify(params)));
    await page.waitForSelector('.tile', { timeout: 5000 });
    check((await page.$$('.tile')).length === 3, 'app shows the bridge cameras');
    check(await page.isVisible('.tile[data-id="camera.backyard"].offline'), 'offline camera is marked');
    await page.waitForFunction(() => {
      const img = document.querySelector('.tile[data-id="camera.front_door"] img');
      return img && img.complete && img.naturalWidth > 0;
    }, null, { timeout: 5000 });
    check(true, 'tiles show the latest eufy event pictures');
    await page.waitForSelector('#devmode:not(.hidden)', { timeout: 5000 });
    check(/40 h/.test(await page.textContent('#devmode')), 'bridge renews Developer Mode and the TV shows the time left');
    await page.screenshot({ path: path.join(SHOTS, 'bridge-1-grid.png') });

    // Remotes without colour keys: ▲ from the grid reaches on-screen buttons.
    await page.focus('.tile');
    await page.evaluate(() => document.querySelector('.tile').focus());
    for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowUp');
    await page.keyboard.press('ArrowRight');
    const btn = await page.evaluate(() => document.activeElement && document.activeElement.id);
    await page.keyboard.press('Enter');
    await sleep(200);
    check(btn === 'btn-settings' && await page.evaluate(() => !document.getElementById('settings').classList.contains('hidden')),
      'arrows + OK reach Settings without colour keys (focused ' + btn + ')');
    await page.keyboard.press('Escape');
    await sleep(200);
    check(await page.evaluate(() => !document.getElementById('home').classList.contains('hidden')), 'BACK returns from Settings to the grid');

    // Motion on a camera: pop-up with the event picture, no live stream (battery).
    await getJson(PORT, '/fake/event?camera=driveway&kind=motion');
    await page.waitForSelector('#popup:not(.hidden)', { timeout: 3000 });
    check((await page.textContent('#popup-reason')) === 'Motion' && (await page.textContent('#popup-name')) === 'Driveway', 'motion pop-up for Driveway');
    await sleep(800);
    let stats = await getJson(PORT, '/fake/stats');
    check(stats.starts.length === 0, 'motion pop-up does not wake the camera for a live stream');
    await page.keyboard.press('Escape');

    // Doorbell ring: pop-up with live MJPEG from the bridge.
    await getJson(PORT, '/fake/event?camera=front_door&kind=ring');
    await page.waitForSelector('#popup:not(.hidden)', { timeout: 3000 });
    check((await page.textContent('#popup-reason')) === 'Doorbell', 'doorbell pop-up');
    await page.waitForFunction(() => {
      const v = document.querySelector('#popup-stage video');
      return v && v.currentTime > 0.3;
    }, null, { timeout: 15000 });
    check(true, 'doorbell pop-up plays live video (MSE, same stream as full screen)');
    const shape = await page.evaluate(() => {
      const r = document.getElementById('popup-stage').getBoundingClientRect();
      return { tall: document.getElementById('popup').classList.contains('portrait'), w: r.width, h: r.height,
        fit: getComputedStyle(document.querySelector('#popup-stage video')).objectFit,
        countdown: document.getElementById('popup-countdown').textContent };
    });
    check(shape.tall && shape.h > shape.w && shape.fit === 'contain', 'tall doorbell picture: pop-up turns tall and shows all of it (' + Math.round(shape.w) + 'x' + Math.round(shape.h) + ')');
    check(/^\d+s$/.test(shape.countdown) && parseInt(shape.countdown, 10) >= 28, 'pop-up countdown starts when the video shows (' + shape.countdown + ')');
    await sleep(500);
    const launches = fs.existsSync(launchLog) ? fs.readFileSync(launchLog, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [];
    const ringLaunch = launches.find(a => a.indexOf('io.github.fishboyjr.eufyviewer') !== -1);
    const lp = ringLaunch ? JSON.parse(ringLaunch[ringLaunch.indexOf('--params') + 1]) : {};
    check(launches.length === 1 && lp.popup === true && lp.camera === 'camera.front_door' && lp.reason === 'Doorbell',
      'doorbell ring opens the app on the TV (' + JSON.stringify(lp) + ')');
    check(/\[event\] Front Door: ring/.test(bridge.log), 'bridge logs the ring');
    for (let i = 0; i < 20 && !roku.launches.length; i++) await sleep(100);
    check(roku.launches.length === 1 && roku.launches[0].get('contentId') === 'camera.front_door' && roku.launches[0].get('mediaType') === 'live',
      'ring opens the channel on the Roku, on the doorbell (ECP launch)');
    check(/\[live\] T8210P0000000001 warming up/.test(bridge.log), 'ring notification warms up the doorbell stream for View');
    for (let i = 0; i < 40 && !ssap.requests.some(r => /createToast/.test(r.uri)); i++) await sleep(250);
    const toastReq = ssap.requests.find(r => /createToast/.test(r.uri));
    check(toastReq && /Someone is at the Front Door/.test(toastReq.payload.message) && toastReq.payload.iconData &&
      toastReq.payload.iconExtension === 'jpg' && toastReq.payload.onClick.params.camera === 'camera.front_door',
      'ring sends a TV notification with the picture over another app (' + (toastReq ? toastReq.payload.message : 'none') + ')');

    // The relaunch delivers the same pop-up again: it must keep the one showing.
    await page.evaluate(p => { window.PalmSystem = { launchParams: JSON.stringify(p) }; document.dispatchEvent(new CustomEvent('webOSRelaunch', { detail: {} })); }, lp);
    await sleep(300);
    check(await page.evaluate(() => !!document.querySelector('#popup-stage video') && !document.getElementById('popup').classList.contains('hidden')),
      'relaunch for the same ring keeps the pop-up playing');
    for (let i = 0; i < 40 && !/\[app\] pop-up Front Door: video playing after \d+ s/.test(bridge.log); i++) await sleep(250);
    check(/\[app\] pop-up Front Door: video playing after \d+ s/.test(bridge.log), 'the app reports the pop-up\'s video in the bridge log');
    await page.screenshot({ path: path.join(SHOTS, 'bridge-2-ring.png') });

    // OK -> full screen via MSE (the doorbell stream is shared, already running).
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.getElementById('viewer-method').textContent.indexOf('MSE') === 0, null, { timeout: 15000 });
    const t0 = await page.evaluate(() => document.querySelector('#viewer-stage video').currentTime);
    await sleep(2000);
    const t1 = await page.evaluate(() => document.querySelector('#viewer-stage video').currentTime);
    check(t1 > t0, 'full-screen MSE video is playing (' + t0.toFixed(2) + 's -> ' + t1.toFixed(2) + 's)');
    const snd = await page.evaluate(() => { const v = document.querySelector('#viewer-stage video');
      return { muted: v.muted, bytes: v.webkitAudioDecodedByteCount || 0, label: document.getElementById('viewer-method').textContent }; });
    check(!snd.muted && snd.bytes > 0 && snd.label === 'MSE · SOUND', 'full screen plays the camera\'s sound (' + snd.bytes + ' audio bytes, ' + snd.label + ')');
    check(/re-encoding to H\.264 752x1080 \(camera sends 800x1150\) with sound/.test(bridge.log), 'bridge re-encodes the doorbell with its sound');
    await page.keyboard.press('Enter');
    await sleep(200);
    check(await page.evaluate(() => document.querySelector('#viewer-stage video').muted) && (await page.textContent('#viewer-method')) === 'MSE · MUTED',
      'OK mutes the sound');
    await page.keyboard.press('Enter');
    await sleep(200);
    const popMuted = await page.evaluate(() => { const v = document.querySelector('#popup-stage video'); return !v || v.muted; });
    check(popMuted, 'the pop-up stays silent');
    stats = await getJson(PORT, '/fake/stats');
    check(stats.starts.filter(s => s === 'T8210P0000000001').length === 1, 'pop-up and full screen share one eufy stream');
    await page.screenshot({ path: path.join(SHOTS, 'bridge-3-viewer.png') });

    await page.keyboard.press('Escape');
    await sleep(3500);
    stats = await getJson(PORT, '/fake/stats');
    check(stats.stops.indexOf('T8210P0000000001') !== -1 && stats.live.length === 0, 'eufy stream stops after the last viewer leaves');

    // A wide camera whose stream eufy reports with the doorbell's tall size
    // must still come out wide and full size.
    await page.keyboard.press('2'); // Driveway
    await page.waitForFunction(() => { const v = document.querySelector('#viewer-stage video'); return v && v.currentTime > 0.3 && v.videoWidth; }, null, { timeout: 20000 });
    const dim = await page.evaluate(() => { const v = document.querySelector('#viewer-stage video'); return [v.videoWidth, v.videoHeight]; });
    check(dim[0] === 1280 && dim[1] === 720, 'wide camera plays at its real size despite a wrong reported size (' + dim.join('x') + ')');
    await page.keyboard.press('Escape');
    await sleep(500);

    // Offline camera: clear message, no hang.
    await page.keyboard.press('1'); // Backyard (alphabetical)
    await page.waitForFunction(() => /Camera offline/.test(document.getElementById('viewer-msg').textContent), null, { timeout: 20000 });
    check((await page.textContent('#viewer-method')) === 'SNAPSHOT', 'offline camera shows its last picture, labelled offline');
    await page.keyboard.press('Escape');

    // Wrong token is refused everywhere.
    const r = await new Promise(res => http.get('http://127.0.0.1:' + PORT + '/api/camera_proxy/camera.front_door?token=nope', x => { x.resume(); res(x.statusCode); }));
    check(r === 401, 'pictures need the bridge token');

    // Roku: plain JSON cameras, HLS, events by long-poll.
    const camsJson = await getJson(PORT, '/api/cameras?token=' + token);
    const drive = camsJson.find(c => c.id === 'camera.driveway');
    const door = camsJson.find(c => c.id === 'camera.front_door');
    check(camsJson.length === 3 && drive.homebase && !drive.doorbell && door.doorbell && door.tall && !drive.tall &&
      /^\/api\/hls\/camera\.driveway\/index\.m3u8\?token=/.test(drive.hls), '/api/cameras lists cameras with HLS URLs (doorbell tall)');
    const fetchText = u => new Promise((res, rej) => http.get('http://127.0.0.1:' + PORT + u, x => {
      let b = Buffer.alloc(0); x.on('data', d => { b = Buffer.concat([b, d]); }); x.on('end', () => res({ status: x.statusCode, body: b }));
    }).on('error', rej));
    const pl = await fetchText(drive.hls);
    const segs = pl.body.toString().split('\n').filter(l => /^seg\d{5}\.ts\?token=/.test(l));
    check(pl.status === 200 && segs.length >= 2 && /#EXT-X-TARGETDURATION:1/.test(pl.body), 'HLS playlist with 1 s segments that carry the token');
    const seg = await fetchText('/api/hls/camera.driveway/' + segs[segs.length - 1]);
    const segFile = path.join(home, 'seg.ts');
    fs.writeFileSync(segFile, seg.body);
    const probeSeg = require('child_process').spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=codec_name,width,height', '-of', 'csv=p=0', segFile], { encoding: 'utf8' });
    const segInfo = probeSeg.stdout.trim().split('\n')[0];
    check(seg.status === 200 && segInfo === 'h264,1280,720', 'HLS segment is H.264 at the real size (' + segInfo + ')');
    check((await fetchText('/api/hls/camera.driveway/index.m3u8')).status === 401, 'HLS needs the token');
    const ev0 = await getJson(PORT, '/api/events?token=' + token);
    const poll = getJson(PORT, '/api/events?timeout=10&since=' + ev0.seq + '&token=' + token);
    await sleep(300);
    await getJson(PORT, '/fake/event?camera=driveway&kind=person');
    const ev1 = await poll;
    check(ev1.events.length === 1 && ev1.events[0].camera === 'camera.driveway' && ev1.events[0].kind === 'person' && ev1.events[0].state === 'on',
      'events long-poll answers when something happens');
    await sleep(500);

    // MJPEG comes from the shared stream: a viewer joining the doorbell (a
    // keyframe only every 30 s here) mid-stream gets a picture at once.
    const warm = getJson(PORT, '/api/hls/camera.front_door/index.m3u8?token=' + token);
    await warm;
    await sleep(3000);
    const mj = await page.evaluate(u => new Promise(res => {
      const i = new Image(); const t0 = Date.now();
      i.onload = () => res({ ms: Date.now() - t0, w: i.naturalWidth, h: i.naturalHeight });
      i.onerror = () => res({ error: true });
      setTimeout(() => res({ timeout: true }), 20000);
      i.src = u;
    }), 'http://127.0.0.1:' + PORT + '/api/camera_proxy_stream/camera.front_door?token=' + token);
    check(mj.ms !== undefined && mj.ms < 3000 && mj.h === 720 && mj.w < mj.h,
      'MJPEG joins the running doorbell stream with a picture at once (' + JSON.stringify(mj) + ')');
    await page.evaluate(() => { document.querySelectorAll('img').forEach(i => { if (/camera_proxy_stream/.test(i.src)) i.src = ''; }); });

    // A TV that ignores toasts with a picture still gets one without.
    ssap.dropIcons = true;
    const n0 = ssap.requests.filter(r => /createToast/.test(r.uri)).length;
    await getJson(PORT, '/fake/event?camera=driveway&kind=ring');
    for (let i = 0; i < 60 && ssap.requests.filter(r => /createToast/.test(r.uri)).length === n0; i++) await sleep(250);
    const plain = ssap.requests.filter(r => /createToast/.test(r.uri))[n0];
    check(ssap.dropped === 1 && plain && !plain.payload.iconData && /Driveway/.test(plain.payload.message),
      'TV ignoring the picture still gets the notification without it');
    ssap.dropIcons = false;

    // With the Eufy app in front, the app's own pop-up is enough.
    ssap.front = 'io.github.fishboyjr.eufyviewer';
    const before = ssap.requests.filter(r => /createToast/.test(r.uri)).length;
    await getJson(PORT, '/fake/event?camera=backyard&kind=ring');
    await sleep(1500);
    check(ssap.requests.filter(r => /createToast/.test(r.uri)).length === before && /Eufy app is in front/.test(bridge.log),
      'no TV notification while the Eufy app is on screen');

    // The alert's View relaunches the app with {camera}: straight to live video.
    await page.keyboard.press('Escape');
    await page.evaluate(() => { window.PalmSystem = { launchParams: JSON.stringify({ camera: 'camera.front_door' }) }; document.dispatchEvent(new CustomEvent('webOSRelaunch', { detail: {} })); });
    await page.waitForFunction(() => !document.getElementById('viewer').classList.contains('hidden') &&
      document.getElementById('viewer-name').textContent === 'Front Door', null, { timeout: 5000 });
    await page.waitForFunction(() => { const v = document.querySelector('#viewer-stage video'); return v && v.currentTime > 0.3; }, null, { timeout: 15000 });
    check(true, 'View on the alert opens the doorbell full screen, playing');
    await page.keyboard.press('Escape');


    // Alerts close themselves after alertSeconds.
    {
      const { TvNotifier } = require('../lib/tv-notify');
      const quiet = { info() {}, warn() {}, error() {} };
      const src = { picture: () => null, on() {}, removeListener() {} };
      const n = new TvNotifier({ tvUrl: 'ws://127.0.0.1:' + SSAP_PORT, notifyStyle: 'alert', alertSeconds: 1 }, src, quiet);
      await n.notify({ serial: 'x', kind: 'ring', state: true }, { name: 'Front Door' }, 'camera.front_door', Date.now(), true);
      const alertReq = ssap.requests.find(r => /createAlert/.test(r.uri));
      check(alertReq && alertReq.payload.buttons[0].params.params.camera === 'camera.front_door', 'alert has a View button that opens the camera');
      await n.pendingClose;
      const closeReq = ssap.requests.find(r => /closeAlert/.test(r.uri));
      check(closeReq && closeReq.payload.alertId === 'alert-1', 'alert is closed after alertSeconds');
    }

    // View on an alert joins the doorbell stream ~20 s in, and a doorbell
    // sends keyframes rarely (the fake one every 30 s): the shared encoder
    // must still give a late viewer a picture at once.
    {
      const FakeSource = require('../lib/fake-source');
      const { LiveManager } = require('../lib/live');
      const quiet = { info() {}, warn() {}, error() {} };
      const cfg = { transcode: 'always', idleStopSeconds: 1 };
      const src = new FakeSource(cfg, quiet);
      await src.start();
      const lm = new LiveManager(src, cfg, quiet);
      lm.prewarm('T8210P0000000001', 20);
      await sleep(6000);
      const chunks = [];
      const t0 = Date.now();
      let first = 0;
      const v = await lm.openViewer('T8210P0000000001', 'mse', d => { if (!first) first = Date.now() - t0; chunks.push(d); }, () => {});
      await sleep(1500);
      v.close();
      lm.stopAll();
      const file = path.join(home, 'late.mp4');
      fs.writeFileSync(file, Buffer.concat(chunks));
      const probe = require('child_process').spawnSync('ffprobe', ['-v', 'error', '-count_frames', '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', file], { encoding: 'utf8' });
      const frames = parseInt(probe.stdout, 10) || 0;
      check(first > 0 && first < 1000 && frames >= 10, 'late viewer after a warm-up gets playable video at once (' + first + ' ms, ' + frames + ' frames in 1.5 s)');
    }

    // H.265 camera: the bridge transcodes to H.264 for the TV.
    const home2 = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-test-'));
    fs.writeFileSync(path.join(home2, 'config.json'), JSON.stringify({ token, idleStopSeconds: 2 }));
    bridge265 = startBridge(home2, PORT + 2, { FAKE_H265: '1', FAKE_NO_AUDIO: '1' });
    await sleep(1500);
    const p2 = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
    p2.on('pageerror', e => errors.push(e.message));
    const params2 = { setup: { backend: 'bridge', haUrl: 'http://127.0.0.1:' + (PORT + 2), haToken: token }, camera: 'camera.driveway' };
    await p2.goto('file://' + path.join(ROOT, 'index.html') + '?params=' + encodeURIComponent(JSON.stringify(params2)));
    await p2.waitForFunction(() => document.getElementById('viewer-method').textContent.indexOf('MSE') === 0, null, { timeout: 20000 });
    await sleep(1500);
    const u0 = await p2.evaluate(() => document.querySelector('#viewer-stage video').currentTime);
    await sleep(1500);
    const u1 = await p2.evaluate(() => document.querySelector('#viewer-stage video').currentTime);
    check(u1 > u0, 'H.265 camera plays after transcoding to H.264');
    check((await p2.textContent('#viewer-method')) === 'MSE', 'a camera without sound plays without a sound label');
    await p2.keyboard.press('Enter');
    await sleep(300);
    check(/No sound from this camera/.test(await p2.evaluate(() => document.body.textContent)), 'OK on a camera without sound says so');
    check(/sends h265 \(eufy said h264\)/.test(bridge265.log), 'H.265 announced as H.264 is recognised from the stream');

    check(errors.length === 0, 'no page errors' + (errors.length ? ': ' + errors.join('; ') : ''));
    console.log('\nAll bridge checks passed. Screenshots in ' + SHOTS);
  } catch (e) {
    console.error(e.message);
    console.error('--- bridge log ---\n' + bridge.log.split('\n').slice(-25).join('\n'));
    if (bridge265) console.error('--- H.265 bridge log ---\n' + bridge265.log.split('\n').slice(-15).join('\n'));
    process.exitCode = 1;
  } finally {
    await browser.close();
    ssapServer.close();
    bridge.kill();
    if (bridge265) bridge265.kill();
    ecpServer.close();
    lge.close();
  }
})();
