#!/usr/bin/env node
'use strict';
/*
 * eufy TV bridge.
 *   node bin/bridge.js            run with the saved config (npm run setup first)
 *   node bin/bridge.js --fake     fake cameras, no eufy account (development)
 *   --port N                      override the port
 */
const config = require('../lib/config');
const ffmpeg = require('../lib/ffmpeg');
const { BridgeServer } = require('../lib/server');
const { DevMode } = require('../lib/devmode');
const { TvLauncher } = require('../lib/tv-launcher');
const { TvNotifier } = require('../lib/tv-notify');

function arg(name) {
  const i = process.argv.indexOf('--' + name);
  if (i === -1) return undefined;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}

const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const log = {
  info: m => console.log(stamp() + ' ' + m),
  warn: m => console.warn(stamp() + ' WARN ' + m),
  error: m => console.error(stamp() + ' ERROR ' + (m && m.stack || m))
};

async function main() {
  const cfg = config.load();
  if (arg('port')) cfg.port = parseInt(arg('port'), 10);
  const fake = !!arg('fake') || process.env.EUFY_FAKE === '1';

  const ff = ffmpeg.find(cfg);
  if (!ff) log.warn('ffmpeg not found: live video will not work. `npm install` in the bridge folder, or `brew install ffmpeg`.');
  else log.info('ffmpeg: ' + ff.path + (ff.encoders.videotoolbox ? ' (VideoToolbox hardware encoding)' : ''));

  const Source = fake ? require('../lib/fake-source') : require('../lib/eufy-source');
  const source = new Source(cfg, log);
  const devmode = new DevMode(cfg, log);
  const launcher = new TvLauncher(cfg, log);
  const notifier = new TvNotifier(cfg, source, log);
  const server = new BridgeServer({ config: cfg, source, devmode, launcher, notifier, log, fake });

  const port = await server.listen();
  log.info('eufy TV bridge ' + (fake ? '(FAKE cameras) ' : '') + 'listening on port ' + port);
  log.info('Status page: http://localhost:' + port + '/');

  devmode.start();
  // Connect to the TV now, so the first ring isn't slowed by it.
  if (notifier.kinds.length && (!fake || cfg.tvUrl) && notifier.url()) {
    if (notifier.paired || cfg.tvUrl) notifier.connect(15000).catch(err => log.warn('[tv] ' + err.message));
    else log.info('[tv] TV notifications are off until you pair: npm run bridge:pair-tv');
  }
  source.start().catch(err => {
    log.error('eufy: ' + err.message);
    source.statusInfo = { state: 'error', message: err.message };
  });

  const shutdown = () => {
    log.info('Shutting down');
    server.close();
    devmode.stop();
    notifier.close();
    try { source.close(); } catch (e) { /* ignore */ }
    setTimeout(() => process.exit(0), 300);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch(err => { log.error(err); process.exit(1); });
