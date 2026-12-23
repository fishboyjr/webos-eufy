'use strict';
/*
 * Camera source backed by eufy-security-client (the library eufy-security-ws
 * is built on). Emits:
 *   'status'  {state: 'connecting'|'connected'|'tfa'|'captcha'|'error'|'closed', message?, captcha?}
 *   'camera'  camera info (added or changed)
 *   'removed' serial
 *   'event'   {serial, kind, state}   kind: motion|person|pet|vehicle|sound|crying|ring|package|loitering
 *   'picture' serial                   a new event picture is available
 *
 * Live streams: startLive(serial) resolves with
 *   {codec: 'h264'|'h265', fps, width, height, video: Readable (Annex B)}
 * and emits 'live-end' serial when eufy stops it.
 */
const EventEmitter = require('events');

const EVENT_MAP = {
  'device motion detected': 'motion',
  'device radar motion detected': 'motion',
  'device person detected': 'person',
  'device stranger person detected': 'person',
  'device pet detected': 'pet',
  'device dog detected': 'pet',
  'device vehicle detected': 'vehicle',
  'device sound detected': 'sound',
  'device crying detected': 'crying',
  'device rings': 'ring',
  'device package delivered': 'package',
  'device someone loitering': 'loitering'
};

class EufySource extends EventEmitter {
  constructor(cfg, log) {
    super();
    this.cfg = cfg;
    this.log = log || console;
    this.driver = null;
    this.devices = new Map();   // serial -> Device
    this.pictures = new Map();  // serial -> {data, mime, time}
    this.live = new Map();      // serial -> {resolve, reject, timer}
    this.state = 'connecting';
  }

  setStatus(state, extra) {
    this.state = state;
    this.statusInfo = Object.assign({ state }, extra || {});
    this.emit('status', this.statusInfo);
  }

  async start() {
    let lib;
    try {
      lib = require('eufy-security-client');
    } catch (e) {
      throw new Error('eufy-security-client is not installed. Run `npm install` in the bridge folder (Node 24 or newer).');
    }
    const { EufySecurity } = lib;
    const e = this.cfg.eufy;
    if (!e.username || !e.password) throw new Error('No eufy account configured. Run `npm run setup` in the bridge folder.');

    const fs = require('fs');
    const path = require('path');
    const dataDir = path.join(require('./config').home(), 'eufy-data');
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

    this.setStatus('connecting');
    const driver = this.driver = await EufySecurity.initialize({
      username: e.username,
      password: e.password,
      country: e.country || 'US',
      trustedDeviceName: e.trustedDeviceName || 'eufy TV bridge',
      persistentDir: dataDir,           // keeps the login so 2FA is not asked every start
      p2pConnectionSetup: 2,            // QUICKEST: local network first, then cloud relay
      pollingIntervalMinutes: 10,
      eventDurationSeconds: 10,
      acceptInvitations: false,
      // Pure-JS RSA for the P2P handshake; needed on Node 24+ (same default as eufy-security-ws).
      enableEmbeddedPKCS1Support: true,
      logging: { level: 3 }             // warn
    });
    driver.setCameraMaxLivestreamDuration(this.cfg.maxLivestreamSeconds || 600);

    driver.on('connect', () => this.setStatus('connected'));
    driver.on('close', () => this.setStatus('closed'));
    driver.on('connection error', err => this.setStatus('error', { message: err && err.message }));
    driver.on('tfa request', () => this.setStatus('tfa', { message: 'eufy sent a verification code to your email or phone' }));
    driver.on('captcha request', (id, captcha) => {
      this.captchaId = id;
      this.setStatus('captcha', { captcha, message: 'eufy wants a captcha solved' });
    });

    driver.on('device added', d => this.addDevice(d));
    driver.on('device removed', d => {
      this.devices.delete(d.getSerial());
      this.emit('removed', d.getSerial());
    });
    driver.on('device property changed', (d, name, value) => {
      if (!this.devices.has(d.getSerial())) return;
      if (name === 'picture' && value && value.data) {
        this.storePicture(d.getSerial(), value);
        this.emit('picture', d.getSerial());
      } else if (name === 'name' || name === 'state' || name === 'enabled') {
        this.emit('camera', this.info(d));
      }
    });
    Object.keys(EVENT_MAP).forEach(ev => {
      driver.on(ev, (d, state) => {
        if (this.devices.has(d.getSerial())) this.emit('event', { serial: d.getSerial(), kind: EVENT_MAP[ev], state: !!state });
      });
    });

    driver.on('station livestream start', (station, device, metadata, videostream, audiostream) => {
      const serial = device.getSerial();
      const pending = this.live.get(serial);
      const info = {
        codec: metadata && metadata.videoCodec === 1 ? 'h265' : 'h264',
        fps: (metadata && metadata.videoFPS) || 15,
        width: metadata && metadata.videoWidth,
        height: metadata && metadata.videoHeight,
        video: videostream,
        // AAC (1) and AAC-LC (2) arrive as ADTS frames; no audio is 0.
        audioCodec: metadata && (metadata.audioCodec === 1 || metadata.audioCodec === 2) ? 'aac' : null,
        audio: audiostream || null
      };
      if (pending && pending.resolve) {
        clearTimeout(pending.timer);
        pending.resolve(info);
      }
    });
    driver.on('station livestream stop', (station, device) => {
      const serial = device.getSerial();
      this.live.delete(serial);
      this.emit('live-end', serial);
    });

    await driver.connect();
  }

  addDevice(d) {
    if (!d.isCamera()) return;
    const serial = d.getSerial();
    this.devices.set(serial, d);
    try {
      const pic = d.getPropertyValue('picture');
      if (pic && pic.data) this.storePicture(serial, pic);
    } catch (e) { /* no picture yet */ }
    this.emit('camera', this.info(d));
  }

  storePicture(serial, pic) {
    const mime = (pic.type && pic.type.mime) || 'image/jpeg';
    this.pictures.set(serial, { data: pic.data, mime, time: Date.now() });
  }

  info(d) {
    let state = 1;
    try { state = d.getState(); } catch (e) { /* unknown: assume online */ }
    let enabled = true;
    try { enabled = d.isEnabled() !== false; } catch (e) { /* ignore */ }
    let doorbell = false;
    try { doorbell = d.isDoorbell(); } catch (e) { /* ignore */ }
    let station = d.getSerial();
    try { station = d.getStationSerial() || station; } catch (e) { /* ignore */ }
    return {
      serial: d.getSerial(),
      name: d.getName(),
      model: d.getModel(),
      doorbell,
      station,   // a HomeBase's serial, or the camera's own if it streams by itself
      online: enabled && (state === 1 || state === undefined || state === null)
    };
  }

  cameras() { return Array.from(this.devices.values()).map(d => this.info(d)); }

  picture(serial) { return this.pictures.get(serial) || null; }

  startLive(serial) {
    const cur = this.live.get(serial);
    if (cur && cur.promise) return cur.promise;
    const entry = {};
    entry.promise = new Promise((resolve, reject) => {
      entry.resolve = resolve;
      entry.timer = setTimeout(() => {
        this.live.delete(serial);
        reject(new Error('camera did not start streaming within 20 s'));
      }, 20000);
      this.driver.startStationLivestream(serial).catch(err => {
        clearTimeout(entry.timer);
        this.live.delete(serial);
        reject(err);
      });
    });
    this.live.set(serial, entry);
    return entry.promise;
  }

  /** The HomeBase is switching to another camera: this stream ends by itself. */
  forgetLive(serial) {
    this.live.delete(serial);
  }

  stopLive(serial) {
    this.live.delete(serial);
    return this.driver.stopStationLivestream(serial).catch(() => {});
  }

  submitCode(code) {
    return this.driver.connect({ verifyCode: String(code).trim(), force: false });
  }

  submitCaptcha(code) {
    return this.driver.connect({ captcha: { captchaCode: String(code).trim(), captchaId: this.captchaId }, force: false });
  }

  close() { if (this.driver) this.driver.close(); }
}

module.exports = EufySource;
