#!/usr/bin/env node
/*
 * Copies only the app's files into dist/app and runs ares-package on that,
 * so node_modules and dev tools never end up in the .ipk.
 * js/config.local.js is included when it exists (pre-filled settings).
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const STAGE = path.join(DIST, 'app');
const FILES = ['appinfo.json', 'index.html', 'icon.png', 'largeIcon.png', 'css', 'js'];

fs.rmSync(STAGE, { recursive: true, force: true });
fs.mkdirSync(STAGE, { recursive: true });
for (const f of FILES) {
  fs.cpSync(path.join(ROOT, f), path.join(STAGE, f), { recursive: true });
}
if (fs.existsSync(path.join(STAGE, 'js', 'config.local.js'))) {
  console.log('Including js/config.local.js: keep this .ipk private if it holds a token.');
}

const bin = path.join(ROOT, 'node_modules', '.bin', process.platform === 'win32' ? 'ares-package.cmd' : 'ares-package');
const r = spawnSync(bin, ['--no-minify', '-o', DIST, STAGE], { stdio: 'inherit', shell: process.platform === 'win32' });
process.exit(r.status === null ? 1 : r.status);
