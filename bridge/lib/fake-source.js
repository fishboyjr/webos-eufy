'use strict';
/*
 * Stand-in for eufy, for developing and testing without an account.
 *   npm run fake            (bridge with three fake cameras)
 * Live video is an ffmpeg test pattern encoded as raw H.264 (or H.265 with
 * FAKE_H265=1). Trigger events with:
 *   curl 'http://localhost:8124/fake/event?camera=front_door&kind=ring'
 */
const EventEmitter = require('events');
const { spawn, spawnSync } = require('child_process');
const ffmpeg = require('./ffmpeg');

const CAMS = [
  { serial: 'T8210P0000000001', name: 'Front Door', model: 'T8210', doorbell: true, online: true, color: '0x2b6fd6' },
  { serial: 'T8113N0000000002', name: 'Driveway', model: 'T8113', doorbell: false, online: true, color: '0x2fbf58', station: 'T8010P0000000009' },
  { serial: 'T8131N0000000003', name: 'Backyard', model: 'T8131', doorbell: false, online: false, color: '0xd68a2b', station: 'T8010P0000000009' }
];

/** Sound that ffmpeg can't read (for the tests): random bytes. */
function badAudio(p) {
  const { PassThrough } = require('stream');
  const out = new PassThrough();
  const t = setInterval(() => out.write(require('crypto').randomBytes(400)), 100);
  p.on('exit', () => { clearInterval(t); out.end(); });
  return out;
}

class FakeSource extends EventEmitter {
  constructor(cfg) {
    super();
    this.cfg = cfg;
    this.ff = ffmpeg.find(cfg);
    this.pictures = new Map();
    this.procs = new Map();
    this.starts = [];   // serials, for tests
    this.stops = [];
    this.state = 'connecting';
  }

  async start() {
    CAMS.forEach(c => { this.makePicture(c); });
    setTimeout(() => {
      this.state = 'connected';
      this.statusInfo = { state: 'connected' };
      this.emit('status', this.statusInfo);
      CAMS.forEach(c => this.emit('camera', this.info(c)));
    }, 50);
  }

  info(c) {
    return { serial: c.serial, name: c.name, model: c.model, doorbell: c.doorbell, station: c.station || c.serial, online: c.online };
  }

  makePicture(c, label) {
    if (!this.ff) return;
    const text = (c.name + ' ' + (label || 'last event')).replace(/[:']/g, ' ');
    const r = spawnSync(this.ff.path, ['-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=' + c.color + ':s=1280x720',
      '-vf', "drawbox=x=500:y=300:w=280:h=280:color=white@0.8:t=fill,drawtext=text='" + text + "':x=40:y=40:fontsize=48:fontcolor=white",
      '-frames:v', '1', '-f', 'image2', '-c:v', 'mjpeg', 'pipe:1']);
    let data = r.stdout;
    if (r.status !== 0 || !data || !data.length) {
      // drawtext needs a font; retry without text.
      const r2 = spawnSync(this.ff.path, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=' + c.color + ':s=1280x720',
        '-frames:v', '1', '-f', 'image2', '-c:v', 'mjpeg', 'pipe:1']);
      data = r2.stdout;
    }
    if (data && data.length) this.pictures.set(c.serial, { data, mime: 'image/jpeg', time: Date.now() });
  }

  cameras() { return CAMS.map(c => this.info(c)); }
  picture(serial) { return this.pictures.get(serial) || null; }

  /** Test hook: simulate a eufy event (and, like eufy, a new picture after it). */
  trigger(serial, kind) {
    const c = CAMS.find(x => x.serial === serial);
    if (!c) return false;
    this.emit('event', { serial, kind, state: true });
    setTimeout(() => {
      this.makePicture(c, kind + ' ' + new Date().toLocaleTimeString());
      this.emit('picture', serial);
    }, 300);
    setTimeout(() => this.emit('event', { serial, kind, state: false }), 5000);
    return true;
  }

  startLive(serial) {
    const c = CAMS.find(x => x.serial === serial);
    if (!c) return Promise.reject(new Error('unknown camera'));
    if (!c.online) return Promise.reject(new Error('camera is offline'));
    if (!this.ff) return Promise.reject(new Error('ffmpeg not found'));
    this.starts.push(serial);
    // Like a HomeBase: starting one of its cameras ends the other's stream.
    if (c.station) CAMS.forEach(o => {
      const op = o !== c && o.station === c.station && this.procs.get(o.serial);
      if (op) op.kill('SIGKILL');
    });
    const h265 = process.env.FAKE_H265 === '1';
    // Doorbells send a tall picture, like the Video Doorbell Dual (two cameras stacked).
    const w = c.doorbell ? 800 : 1280, h = c.doorbell ? 1150 : 720;
    // Audio like eufy's: AAC (16 kHz mono) as ADTS frames, on its own stream.
    const audio = process.env.FAKE_NO_AUDIO !== '1';
    const p = spawn(this.ff.path, ['-hide_banner', '-loglevel', 'error', '-re',
      '-f', 'lavfi', '-i', 'testsrc=size=' + w + 'x' + h + ':rate=15']
      .concat(audio ? ['-re', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000'] : [])
      .concat(['-map', '0:v',
      '-c:v', h265 ? 'libx265' : 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency',
      // Doorbells send keyframes rarely (battery saving): one every 30 s here.
      '-pix_fmt', 'yuv420p', '-g', c.doorbell ? '450' : '15', '-bsf:v', h265 ? 'hevc_mp4toannexb' : 'h264_mp4toannexb',
      '-f', h265 ? 'hevc' : 'h264', 'pipe:1'])
      .concat(audio ? ['-map', '1:a', '-c:a', 'aac', '-ar', '16000', '-ac', '1', '-b:a', '32k', '-f', 'adts', 'pipe:3'] : []),
    { stdio: ['ignore', 'pipe', 'pipe', 'pipe'] });
    p.stderr.on('data', () => {});
    this.procs.set(serial, p);
    p.on('exit', () => {
      if (this.procs.get(serial) === p) { this.procs.delete(serial); this.emit('live-end', serial); }
    });
    // eufy takes a few seconds to start a stream; keep the test quick.
    return new Promise(resolve => setTimeout(() => resolve({
      // Like eufy, report a size that isn't this camera's (the doorbell's).
      // ...and, like the doorbell, H.265 announced as H.264.
      codec: 'h264', fps: 15, width: 1600, height: 2300, video: p.stdout,
      audioCodec: audio ? 'aac' : null, audio: audio ? (process.env.FAKE_BAD_AUDIO === '1' ? badAudio(p) : p.stdio[3]) : null
    }), 400));
  }

  stopLive(serial) {
    this.stops.push(serial);
    const p = this.procs.get(serial);
    this.procs.delete(serial);
    if (p) p.kill('SIGKILL');
    return Promise.resolve();
  }

  submitCode() { return Promise.resolve(); }
  submitCaptcha() { return Promise.resolve(); }
  close() { this.procs.forEach(p => p.kill('SIGKILL')); }
}

FakeSource.CAMS = CAMS;
module.exports = FakeSource;
