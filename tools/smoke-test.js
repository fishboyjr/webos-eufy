#!/usr/bin/env node
/*
 * End-to-end check against tools/mock-ha.js in headless Chromium.
 *   npm test               (screenshots go to $SHOTS or ./dist/shots)
 */
'use strict';
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const http = require('http');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const SHOTS = process.env.SHOTS || path.join(ROOT, 'dist', 'shots');
const PORT = 18123;
fs.mkdirSync(SHOTS, { recursive: true });

function get(p) {
  return new Promise((res, rej) => http.get('http://localhost:' + PORT + p, r => { r.resume(); r.on('end', res); }).on('error', rej));
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
function check(cond, label) {
  if (!cond) throw new Error('FAIL: ' + label);
  console.log('ok  -', label);
}

(async () => {
  const mock = spawn(process.execPath, [path.join(__dirname, 'mock-ha.js')], { env: Object.assign({}, process.env, { PORT: String(PORT) }) });
  let mockLog = '';
  mock.stdout.on('data', d => { mockLog += d; });
  const hasFfmpeg = require('child_process').spawnSync('ffmpeg', ['-version']).status === 0;
  const G2R_PORT = 11984;
  let g2r = null, g2rLog = '';
  if (hasFfmpeg) {
    g2r = spawn(process.execPath, [path.join(__dirname, 'mock-go2rtc.js')], { env: Object.assign({}, process.env, { PORT: String(G2R_PORT) }) });
    g2r.stdout.on('data', d => { g2rLog += d; });
  }
  await sleep(600);

  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  try {
    await page.goto('file://' + path.join(ROOT, 'index.html'));
    check(await page.isVisible('#settings'), 'settings shown on first run');

    check((await page.inputValue('#s-backend')) === 'bridge', 'eufy bridge is the default server type');
    check(await page.isVisible('#bridge-setup') && await page.isHidden('#row-go2rtc'), 'bridge mode hides go2rtc and the HA QR code');
    // Choices are buttons stepped with the remote (the TV's own drop-down froze the app).
    check(await page.isHidden('#s-backend') && /eufy bridge/.test(await page.textContent('#s-backend + .picker')), 'server type shown as a picker');
    await page.focus('#s-backend + .picker');
    await page.evaluate(() => document.querySelector('#s-backend + .picker').classList.add('focused'));
    await page.keyboard.press('ArrowRight');
    check((await page.inputValue('#s-backend')) === 'ha' && /Home Assistant/.test(await page.textContent('#s-backend + .picker')), 'right arrow picks the next choice');
    check((await page.textContent('#l-haUrl')) === 'Home Assistant URL', 'Home Assistant mode relabels the form');

    // Wrong token -> error message
    await page.fill('#s-haUrl', 'localhost:' + PORT);
    await page.fill('#s-haToken', 'wrong');
    await page.click('#s-save');
    await page.waitForSelector('#settings-msg.err', { timeout: 5000 });
    check(/Authentication failed/.test(await page.textContent('#settings-msg')), 'bad token reported');

    await page.fill('#s-haToken', 'dev');
    await page.click('#s-save');
    await page.waitForSelector('.tile', { timeout: 5000 });
    check((await page.$$('.tile')).length === 4, 'four camera tiles');
    check(await page.isHidden('#devmode'), 'no Developer Mode banner while plenty of time is left');
    check(await page.isVisible('.tile.offline .tile-offline'), 'unavailable camera marked offline');
    await page.waitForFunction(() => document.querySelectorAll('.tile-media img[src*="camera_proxy"]').length >= 3);
    await sleep(500);
    await page.screenshot({ path: path.join(SHOTS, '1-grid.png') });

    // Remote navigation
    const firstId = await page.evaluate(() => document.activeElement.getAttribute('data-id'));
    await page.keyboard.press('ArrowRight');
    const secondId = await page.evaluate(() => document.activeElement.getAttribute('data-id'));
    check(firstId !== secondId && secondId, 'arrow keys move focus (' + firstId + ' -> ' + secondId + ')');

    // Doorbell (paired to camera by device id only) -> pop-up
    await get('/mock/ring');
    await page.waitForSelector('#popup:not(.hidden)', { timeout: 3000 });
    check((await page.textContent('#popup-reason')) === 'Doorbell', 'doorbell pop-up shown');
    check((await page.textContent('#popup-name')) === 'Front Door', 'pop-up paired to Front Door via device registry');
    await sleep(800);
    await page.screenshot({ path: path.join(SHOTS, '2-popup.png') });

    // OK on the pop-up -> full screen
    await page.keyboard.press('Enter');
    await page.waitForSelector('#viewer:not(.hidden)');
    await page.waitForFunction(() => document.getElementById('viewer-method').textContent === 'MJPEG', null, { timeout: 15000 });
    check(true, 'viewer fell back to MJPEG (no go2rtc, no HLS)');
    await sleep(800);
    check(/start_p2p_livestream/.test(mockLog), 'eufy start_p2p_livestream service called');
    await page.screenshot({ path: path.join(SHOTS, '3-viewer.png') });

    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(() => document.getElementById('viewer-name').textContent === 'Garage');
    check(true, 'right arrow switches to next camera in viewer (alphabetical)');

    await page.keyboard.press('Escape');
    await page.waitForSelector('#home:not(.hidden)');
    check(/stop_p2p_livestream/.test(mockLog), 'stream stopped on exit');

    // Custom event from an automation
    await get('/mock/show?camera=backyard');
    await page.waitForSelector('#popup:not(.hidden)');
    check((await page.textContent('#popup-name')) === 'Backyard', 'eufy_viewer_show event pops up camera');
    await page.keyboard.press('Escape');
    check(await page.isHidden('#popup'), 'back dismisses pop-up');

    // Motion pairs by device id as well
    await get('/mock/motion?camera=driveway');
    await page.waitForSelector('#popup:not(.hidden)');
    check((await page.textContent('#popup-reason')) === 'Motion', 'motion pop-up shown');
    await page.keyboard.press('Escape');

    // Launch params (webOS system.launcher/launch params) via query string
    await page.goto('file://' + path.join(ROOT, 'index.html') + '?camera=camera.backyard');
    await page.waitForSelector('#viewer:not(.hidden)', { timeout: 5000 });
    check((await page.textContent('#viewer-name')) === 'Backyard', 'launch param opens camera');

    // go2rtc: WebRTC refused by the mock -> falls back to MSE (needs ffmpeg)
    if (hasFfmpeg) {
      await page.keyboard.press('Escape');
      await page.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { keyCode: 403, bubbles: true })));
      await page.fill('#s-go2rtcUrl', 'localhost:' + G2R_PORT);
      await page.click('#s-save');
      await page.waitForSelector('#home:not(.hidden)');
      await page.keyboard.press('3'); // Front Door
      await page.waitForFunction(() => document.getElementById('viewer-method').textContent.indexOf('MSE') === 0, null, { timeout: 15000 });
      const t0 = await page.evaluate(() => document.querySelector('#viewer-stage video').currentTime);
      await sleep(2000);
      const t1 = await page.evaluate(() => document.querySelector('#viewer-stage video').currentTime);
      check(t1 > t0, 'MSE video from go2rtc is playing (' + t0.toFixed(2) + 's -> ' + t1.toFixed(2) + 's)');
      check(/mse codecs=.*avc1/.test(g2rLog), 'app sent its supported codecs to go2rtc');
      await page.screenshot({ path: path.join(SHOTS, '5-mse.png') });
      await page.keyboard.press('Escape');
    } else {
      console.log('skip - go2rtc MSE check (ffmpeg not found)');
    }

    // Settings via red button
    await page.keyboard.press('Escape');
    await page.keyboard.down('F1'); // no-op key to make sure nothing throws
    await page.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { keyCode: 403, bubbles: true })));
    check(await page.isVisible('#settings'), 'red button opens settings');
    const qrLink = await page.getAttribute('#setup-qr', 'data-link');
    check(/^https:\/\/my\.home-assistant\.io\/redirect\/blueprint_import\/\?blueprint_url=https%3A%2F%2Fgithub\.com%2F.+eufy_viewer_setup\.yaml$/.test(qrLink || ''),
      'settings shows a QR code for the HA setup blueprint');
    check(await page.isVisible('#setup-qr svg path'), 'QR code is drawn');
    await page.screenshot({ path: path.join(SHOTS, '4-settings.png') });
    await page.keyboard.press('Escape');

    // Developer Mode running out -> banner in the top bar
    await get('/mock/devmode?hours=30');
    await page.waitForSelector('#devmode:not(.hidden)', { timeout: 3000 });
    check((await page.textContent('#devmode')) === 'Developer Mode expires in 30 h', 'Developer Mode banner appears below 72 h');
    await get('/mock/devmode?hours=10');
    await page.waitForSelector('#devmode.bad');
    check(true, 'banner turns red below 24 h');
    await page.screenshot({ path: path.join(SHOTS, '6-devmode.png') });

    // Settings arriving in launch params (HA setup script / npm run setup),
    // on a fresh TV with nothing saved: no settings screen, straight to cameras.
    const fresh = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
    const p2 = await fresh.newPage();
    p2.on('pageerror', e => errors.push(e.message));
    const params = { setup: { haUrl: 'localhost:' + PORT, haToken: 'dev', go2rtcUrl: '' } };
    await p2.goto('file://' + path.join(ROOT, 'index.html') + '?params=' + encodeURIComponent(JSON.stringify(params)));
    await p2.waitForSelector('.tile', { timeout: 5000 });
    check(await p2.isHidden('#settings'), 'launch-param setup skips the settings screen');
    const saved = await p2.evaluate(() => JSON.parse(localStorage.getItem('eufyViewer.settings')));
    check(saved.haUrl === 'http://localhost:' + PORT && saved.haToken === 'dev', 'launch-param setup is saved');
    // A relaunch while running (webOSRelaunch) with a bad token is reported, not saved silently.
    await p2.evaluate(() => {
      window.PalmSystem = { launchParams: JSON.stringify({ setup: { haUrl: 'localhost:1', haToken: '' } }) };
      document.dispatchEvent(new CustomEvent('webOSRelaunch', { detail: {} }));
    });
    await p2.waitForSelector('#toast:not(.hidden)');
    check(/missing the URL or token/.test(await p2.textContent('#toast')), 'incomplete setup params are rejected');
    await fresh.close();

    check(errors.length === 0, 'no page errors' + (errors.length ? ': ' + errors.join('; ') : ''));
    console.log('\nAll checks passed. Screenshots in ' + SHOTS);
  } catch (e) {
    console.error(e.message);
    await page.screenshot({ path: path.join(SHOTS, 'failure.png') }).catch(() => {});
    process.exitCode = 1;
  } finally {
    await browser.close();
    mock.kill();
    if (g2r) g2r.kill();
  }
})();
