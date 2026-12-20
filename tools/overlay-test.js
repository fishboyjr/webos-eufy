#!/usr/bin/env node
'use strict';
/*
 * Experiment: can a Developer Mode app draw over another app on this TV?
 *
 * webOS normally gives a launched app the whole screen and sends the previous
 * app to the background. Its app settings (appinfo.json) do have a
 * transparent window and other window types, which LG may keep for its own
 * apps. This installs a small test app for each variant, opens it while you
 * watch something else, and asks what you saw. The test apps close
 * themselves after 15 seconds and are removed at the end.
 *
 *   node tools/overlay-test.js [--device tv]
 */
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'dist', 'overlay-test');
const BIN = process.env.ARES_BIN_DIR || path.join(ROOT, 'node_modules', '.bin');
const i = process.argv.indexOf('--device');
const DEVICE = i === -1 ? null : process.argv[i + 1];

const VARIANTS = [
  { key: 'a', label: 'transparent window', info: { transparent: true } },
  { key: 'b', label: 'overlay window', info: { transparent: true, windowType: '_WEBOS_WINDOW_TYPE_OVERLAY' } },
  { key: 'c', label: 'floating window', info: { transparent: true, windowType: '_WEBOS_WINDOW_TYPE_FLOATING' } },
  { key: 'd', label: 'popup window', info: { transparent: true, windowType: '_WEBOS_WINDOW_TYPE_POPUP' } }
];

function page(v) {
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><style>
html, body { margin: 0; width: 1920px; height: 1080px; background: transparent; overflow: hidden; }
.box { position: absolute; right: 56px; bottom: 56px; width: 560px; padding: 28px 32px;
  border-radius: 22px; background: rgba(20,26,34,.92); box-shadow: 0 0 0 5px #ff4d4f;
  color: #fff; font: 600 34px sans-serif; }
.small { font-size: 26px; font-weight: 400; margin-top: 12px; opacity: .85; }
</style></head><body>
<div class="box">Overlay test ${v.key.toUpperCase()}<div class="small">${v.label}<br>closes in <span id="n">15</span> s</div></div>
<script>
  var n = 15;
  var t = setInterval(function () {
    n--; document.getElementById('n').textContent = n;
    if (n <= 0) { clearInterval(t); try { window.close(); } catch (e) {} if (window.PalmSystem && PalmSystem.platformBack) PalmSystem.platformBack(); }
  }, 1000);
  document.addEventListener('keydown', function (e) { if (e.keyCode === 461 || e.keyCode === 27) { n = 1; } });
</script></body></html>`;
}

function ares(cmd, args) {
  const full = DEVICE ? args.concat(['--device', DEVICE]) : args;
  const r = spawnSync(path.join(BIN, cmd), full, { encoding: 'utf8' });
  return { ok: r.status === 0, out: ((r.stdout || '') + (r.stderr || '')).trim() };
}

const lines = [];
let waiting = null;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', l => { if (waiting) { const w = waiting; waiting = null; w(l); } else lines.push(l); });
function ask(q) {
  process.stdout.write(q + ' ');
  return new Promise(resolve => { if (lines.length) resolve(lines.shift()); else waiting = resolve; });
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  console.log('Overlay experiment: ' + VARIANTS.length + ' test apps.\n');
  const results = [];
  for (const v of VARIANTS) {
    const id = 'io.github.fishboyjr.overlaytest' + v.key;
    const dir = path.join(OUT, v.key);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'appinfo.json'), JSON.stringify(Object.assign({
      id, version: '1.0.0', vendor: 'webos-eufy', type: 'web', main: 'index.html',
      title: 'Overlay test ' + v.key.toUpperCase(), icon: 'icon.png', requiredACG: []
    }, v.info), null, 2));
    fs.writeFileSync(path.join(dir, 'index.html'), page(v));
    fs.copyFileSync(path.join(ROOT, 'icon.png'), path.join(dir, 'icon.png'));

    const pkg = ares('ares-package', [dir, '-o', OUT]);
    const ipk = fs.readdirSync(OUT).find(f => f.indexOf(id + '_') === 0 && f.endsWith('.ipk'));
    if (!pkg.ok || !ipk) { console.log('  ' + v.key.toUpperCase() + ': could not package: ' + pkg.out); results.push(v.key.toUpperCase() + ' (' + v.label + '): package failed'); continue; }
    const inst = ares('ares-install', [path.join(OUT, ipk)]);
    if (!inst.ok) { console.log('  ' + v.key.toUpperCase() + ': the TV refused to install it: ' + inst.out); results.push(v.key.toUpperCase() + ' (' + v.label + '): install refused: ' + inst.out.split('\n').pop()); continue; }

    await ask('\nTest ' + v.key.toUpperCase() + ' (' + v.label + '). Put live TV, Netflix or YouTube on the TV, playing.\nThen press Return here.');
    const launch = ares('ares-launch', [id]);
    if (!launch.ok) { console.log('  could not open it: ' + launch.out); results.push(v.key.toUpperCase() + ' (' + v.label + '): launch failed: ' + launch.out.split('\n').pop()); continue; }
    console.log('  Opened. A box "Overlay test ' + v.key.toUpperCase() + '" should appear in the lower right.');
    const a = await ask('  What did you see?\n    1 = the box over the show, and the show kept playing\n    2 = the box over the show, but the show froze or paused\n    3 = the box on a black or plain screen\n    4 = nothing, or something else\n  Answer:');
    const note = a.trim() === '4' ? await ask('  What happened?') : '';
    const what = { 1: 'box over the show, still playing', 2: 'box over a frozen/paused show', 3: 'box on a plain screen', 4: 'other: ' + note }[a.trim()] || a.trim();
    results.push(v.key.toUpperCase() + ' (' + v.label + '): ' + what);
    await new Promise(r => setTimeout(r, 1000));
  }

  console.log('\nRemoving the test apps...');
  VARIANTS.forEach(v => ares('ares-install', ['--remove', 'io.github.fishboyjr.overlaytest' + v.key]));
  console.log('\nResults (paste these back):');
  results.forEach(r => console.log('  ' + r));
  rl.close();
}

main().catch(e => { console.error(e.message); process.exit(1); });
