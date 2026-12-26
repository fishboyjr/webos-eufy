'use strict';
/*
 * Shares one eufy live stream per camera between any number of viewers.
 *
 * eufy delivers raw H.264/H.265 (Annex B). The manager keeps the current
 * group of pictures (from the last SPS/keyframe), so a viewer that joins
 * mid-stream starts with a decodable frame. Each viewer gets its own ffmpeg:
 *   mse   -> fragmented MP4 (copy, or H.265 -> H.264 transcode)
 *   mjpeg -> multipart JPEG
 */
const { spawn } = require('child_process');
const ffmpeg = require('./ffmpeg');

// A doorbell's keyframes can be 20 s apart: keep a long group.
const MAX_GOP_BYTES = 32 * 1024 * 1024;

/** NAL unit types present in an Annex B buffer. */
function nalTypes(buf, codec) {
  const types = [];
  for (let i = 0; i + 3 < buf.length; i++) {
    if (buf[i] === 0 && buf[i + 1] === 0 && (buf[i + 2] === 1 || (buf[i + 2] === 0 && buf[i + 3] === 1))) {
      const h = buf[i + 2] === 1 ? i + 3 : i + 4;
      if (h < buf.length) types.push({ type: codec === 'h265' ? (buf[h] >> 1) & 0x3f : buf[h] & 0x1f, at: h });
      i = h;
    }
  }
  return types;
}

/**
 * The codec of an Annex B buffer, from its NAL headers, or null if it can't
 * tell. eufy's stream metadata can name the wrong one: the Video Doorbell
 * Dual has sent H.265 announced as H.264, which then never shows a keyframe.
 */
function sniffCodec(buf) {
  for (let i = 0; i + 4 < buf.length; i++) {
    if (buf[i] !== 0 || buf[i + 1] !== 0) continue;
    let h;
    if (buf[i + 2] === 1) h = i + 3;
    else if (buf[i + 2] === 0 && buf[i + 3] === 1) h = i + 4;
    else continue;
    if (h + 1 >= buf.length) break;
    const b0 = buf[h], b1 = buf[h + 1];
    // H.265: VPS/SPS/PPS/IDR headers are 0x40 0x01, 0x42 0x01, 0x44 0x01, 0x26/0x28 0x01.
    if ((b0 === 0x40 || b0 === 0x42 || b0 === 0x44) && b1 === 0x01) return 'h265';
    // H.264: SPS (type 7) or IDR (type 5), forbidden bit clear and used as a reference.
    if ((b0 & 0x80) === 0 && (b0 & 0x60) && ((b0 & 0x1f) === 7 || (b0 & 0x1f) === 5)) return 'h264';
    i = h;
  }
  return null;
}

function isParamSet(t, codec) {
  return codec === 'h265' ? (t === 32 || t === 33) : t === 7;
}

/** The parameter-set bytes (SPS/VPS) of a buffer, to notice when a camera changes them. */
function paramSetBytes(buf, codec) {
  const nals = nalTypes(buf, codec);
  const parts = [];
  nals.forEach((n, i) => {
    if (n.type === (codec === 'h265' ? 33 : 7)) parts.push(buf.slice(n.at, i + 1 < nals.length ? nals[i + 1].at - 3 : buf.length));
  });
  return parts.length ? Buffer.concat(parts) : null;
}

/**
 * Fixed output size for transcoding. Cameras (the Video Doorbell Dual among
 * them) change their picture size mid-stream; a TV decoder fed a copy of that
 * shows a frozen or broken picture, so the bridge re-encodes to one size.
 */
function outputSize(info) {
  let w = info.width || 1920, h = info.height || 1080;
  if (h > 1080) { w = w * 1080 / h; h = 1080; }
  const even = n => Math.max(2, Math.round(n / 2) * 2);
  return { w: even(w), h: even(h) };
}

function fixedSizeFilter(size) {
  return 'scale=' + size.w + ':' + size.h + ':force_original_aspect_ratio=decrease,' +
    'pad=' + size.w + ':' + size.h + ':(ow-iw)/2:(oh-ih)/2,setsar=1';
}

/** 'avc1.PPCCLL' from an H.264 SPS. */
function avcCodecString(buf) {
  const sps = nalTypes(buf, 'h264').find(n => n.type === 7);
  if (!sps || sps.at + 3 >= buf.length) return null;
  const hex = b => ('0' + b.toString(16)).slice(-2);
  return 'avc1.' + hex(buf[sps.at + 1]) + hex(buf[sps.at + 2]) + hex(buf[sps.at + 3]);
}

const MSE_MIME = 'video/mp4; codecs="avc1.640029"';
const MSE_MIME_AUDIO = 'video/mp4; codecs="avc1.640029, mp4a.40.2"';

/**
 * The picture size of an Annex B buffer that starts at a keyframe, read by
 * ffmpeg from the stream itself. The size eufy reports with a stream can be
 * another camera's (seen: a wide camera reported as 1600x2300).
 */
function probeSize(ff, codec, data) {
  return new Promise(resolve => {
    const p = spawn(ff.path, ['-hide_banner', '-f', codec === 'h265' ? 'hevc' : 'h264', '-i', 'pipe:0',
      '-frames:v', '1', '-f', 'null', '-']);
    let err = '';
    p.stderr.on('data', d => { err += d; });
    p.stdin.on('error', () => {});
    const t = setTimeout(() => p.kill('SIGKILL'), 5000);
    p.on('error', () => { clearTimeout(t); resolve(null); });
    p.on('exit', () => {
      clearTimeout(t);
      const line = err.split('\n').find(l => /Stream #.*Video:/.test(l)) || '';
      const m = line.match(/, (\d{2,5})x(\d{2,5})/);
      resolve(m ? { width: parseInt(m[1], 10), height: parseInt(m[2], 10) } : null);
    });
    p.stdin.end(data.length > 4e6 ? data.slice(0, 4e6) : data);
  });
}

/**
 * One H.264 re-encode of a camera's stream, shared by every MSE viewer.
 * Every fMP4 fragment starts at a keyframe (one a second), and the init
 * segment and the latest fragment are kept, so a viewer that joins late
 * (View on a ring alert, after the warm-up) gets a picture at once instead
 * of waiting for the camera's next keyframe, which a doorbell may not send
 * for a long time. It starts at the camera's first keyframe.
 */
class SharedEncoder {
  constructor(s, ff, cfg, log, onExit) {
    this.s = s;
    this.ff = ff;
    this.cfg = cfg || {};
    this.log = log;
    this.onExit = onExit;
    this.subs = new Set();
    this.init = null;
    this.initParts = [];
    this.last = null;
    this.buf = Buffer.alloc(0);
    this.moof = null;
    this.early = null;     // stream data while the size is being probed
    this.started = false;
  }

  /** Called with the keyframe group (SPS onwards) once there is one. */
  start(gop) {
    if (this.started || this.killed) return;
    this.started = true;
    this.early = gop.slice();
    const s = this.s;
    (s.dimP || probeSize(this.ff, s.info.codec, Buffer.concat(gop))).then(dim => {
      this.dim = dim;
      return this.audioReady();
    }).then(audio => {
      if (this.killed) return;
      this.size = outputSize(this.dim || s.info);
      this.spawn(audio);
      const early = this.early;
      this.early = null;
      early.forEach(c => this.feed(c));
    });
  }

  /**
   * Whether to include the camera's sound: eufy says it sends AAC and some
   * has arrived (waiting up to 1.5 s for the first). `audio: false` in the
   * config turns sound off.
   */
  audioReady() {
    const s = this.s;
    if (this.cfg.audio === false || s.noAudio || s.info.audioCodec !== 'aac' || !s.info.audio) return Promise.resolve(false);
    if (s.lastAudio && Date.now() - s.lastAudio < 3000) return Promise.resolve(true);
    return new Promise(resolve => {
      const t0 = Date.now();
      const check = setInterval(() => {
        if (s.lastAudio && s.lastAudio >= t0) { clearInterval(check); resolve(true); }
        else if (Date.now() - t0 > 1500) { clearInterval(check); resolve(false); }
      }, 100);
    });
  }

  get mime() { return this.audio ? MSE_MIME_AUDIO : MSE_MIME; }

  spawn(audio) {
    const s = this.s;
    const fps = s.info.fps || 15;
    const vfmt = s.info.codec === 'h265' ? 'hevc' : 'h264';
    let args;
    if (!audio) {
      args = ['-hide_banner', '-loglevel', 'error', '-fflags', '+genpts',
        '-probesize', '256k', '-analyzeduration', '500000',
        '-r', String(fps), '-f', vfmt, '-i', 'pipe:0', '-an',
        '-vf', fixedSizeFilter(this.size), '-pix_fmt', 'yuv420p']
        .concat(ffmpeg.h264Encoder(this.ff, fps));
    } else {
      // Video and sound come as two separate streams without timestamps:
      // stamp both with their arrival time so they stay in step, then make
      // the video a steady frame rate again.
      args = ['-hide_banner', '-loglevel', 'error',
        '-use_wallclock_as_timestamps', '1', '-probesize', '256k', '-analyzeduration', '500000',
        '-f', vfmt, '-i', 'pipe:0',
        '-use_wallclock_as_timestamps', '1', '-f', 'aac', '-i', 'pipe:3',
        '-map', '0:v', '-map', '1:a',
        '-vf', 'fps=' + fps + ',' + fixedSizeFilter(this.size), '-pix_fmt', 'yuv420p']
        .concat(ffmpeg.h264Encoder(this.ff, fps))
        .concat(['-c:a', 'aac', '-b:a', '64k', '-ar', '48000', '-ac', '2', '-af', 'aresample=async=1000',
          '-max_interleave_delta', '1000000']);
    }
    // A fragment per keyframe: every fragment can start a viewer.
    args = args.concat(['-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1']);
    this.audio = audio;
    this.buf = Buffer.alloc(0);      // a replaced ffmpeg may have left half a box
    this.initParts = [];
    this.moof = null;
    const p = this.proc = spawn(this.ff.path, args, { stdio: audio ? ['pipe', 'pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'] });
    p.stdin.on('error', () => {});
    if (audio) p.stdio[3].on('error', () => {});
    p.stdout.on('data', d => { if (p === this.proc) this.onOutput(d); });
    let err = '';
    p.stderr.on('data', d => { err += d; if (err.length > 4000) err = err.slice(-2000); });
    p.on('exit', code => {
      if (p !== this.proc) return;     // replaced (see the watchdog below)
      clearTimeout(this.watchdog);
      if (!this.killed && audio && !this.init) {
        // Failed on the sound before any video went out: go on without it.
        this.log.warn('[live] ' + s.serial + ' ffmpeg failed with sound (' + (err.trim().split('\n').pop() || 'exit ' + code) + '); going on without sound');
        s.noAudio = true;
        this.spawn(false);
        (s.gop || []).forEach(c => this.feed(c));
        return;
      }
      if (!this.killed && code) this.log.warn('[live] ffmpeg (shared) exited ' + code + ': ' + err.trim().split('\n').pop());
      // Sound trouble: the next stream of this camera goes without it.
      if (!this.killed && audio) s.noAudio = true;
      this.subs.forEach(sub => sub.end());
      this.subs.clear();
      this.onExit(this);
    });
    if (audio) {
      // No video at all with sound: start again without it. Nobody has
      // received anything yet, so viewers carry on unaware.
      this.watchdog = setTimeout(() => {
        if (this.init || this.killed || p !== this.proc) return;
        this.log.warn('[live] ' + s.serial + ' no video with sound after 8 s (' + (err.trim().split('\n').pop() || 'no error') + '); going on without sound');
        s.noAudio = true;
        this.proc = null;
        try { p.kill('SIGKILL'); } catch (e) { /* ignore */ }
        this.spawn(false);
        (s.gop || []).forEach(c => this.feed(c));
      }, 8000);
    }
    this.log.info('[live] ' + s.serial + ' re-encoding to H.264 ' + this.size.w + 'x' + this.size.h +
      (this.dim ? ' (camera sends ' + this.dim.width + 'x' + this.dim.height + ')' : '') + (audio ? ' with sound' : '') + ', shared');
  }

  /** The camera's sound (ADTS AAC frames). */
  feedAudio(chunk) {
    if (this.killed || !this.audio || !this.proc) return;
    const a = this.proc.stdio[3];
    if (a && a.writable) a.write(chunk);
  }

  feed(chunk) {
    if (this.killed || !this.started) return;   // nothing decodable before a keyframe
    if (this.early) { this.early.push(chunk); return; }
    if (this.proc && this.proc.stdin.writable) this.proc.stdin.write(chunk);
  }

  onOutput(d) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    while (this.buf.length >= 8) {
      const size = this.buf.readUInt32BE(0);
      if (size < 8) { this.buf = Buffer.alloc(0); return; }   // not expected from ffmpeg
      if (this.buf.length < size) return;
      const box = this.buf.slice(0, size);
      this.buf = this.buf.slice(size);
      const type = box.toString('latin1', 4, 8);
      if (!this.init) {
        if (type === 'moof') { this.init = Buffer.concat(this.initParts); this.initParts = []; }
        else { this.initParts.push(box); continue; }
      }
      if (type === 'moof') { this.moof = box; continue; }
      if (type !== 'mdat' || !this.moof) continue;
      const frag = this.last = Buffer.concat([this.moof, box]);
      this.moof = null;
      this.subs.forEach(sub => sub.send(frag));
    }
  }

  /**
   * Streams init + the latest fragment, then live ones, to onOutput. Starts
   * on the next tick: the caller first tells the TV the stream type, and
   * the TV drops video that arrives before that.
   */
  subscribe(onOutput, onEnd) {
    const sub = { send() {}, end: onEnd };
    this.subs.add(sub);
    setImmediate(() => {
      if (!this.subs.has(sub)) return;
      const flush = frag => {
        onOutput(this.init);
        if (frag) onOutput(frag);
        sub.send = onOutput;
      };
      if (this.init && this.last) flush(this.last);
      else sub.send = frag => flush(frag);
    });
    return () => this.subs.delete(sub);
  }

  kill() {
    this.killed = true;
    this.early = null;
    clearTimeout(this.watchdog);
    if (this.proc) {
      try { this.proc.stdin.end(); } catch (e) { /* ignore */ }
      this.proc.kill('SIGKILL');
    }
  }
}

class LiveManager {
  constructor(source, cfg, log) {
    this.source = source;
    this.cfg = cfg;
    this.log = log || console;
    this.sessions = new Map(); // serial -> session
    this.lastDims = new Map(); // serial -> {width, height} of its last stream
    source.on('live-end', serial => this.onEnded(serial));
  }

  /** Get (starting if needed) the live session for a camera. */
  session(serial) {
    let s = this.sessions.get(serial);
    if (s) {
      clearTimeout(s.idleTimer);
      s.idleTimer = null;
      return s.ready;
    }
    s = { serial, viewers: new Set(), gop: [], gopBytes: 0, info: null, restarts: 0 };
    this.sessions.set(serial, s);
    // A HomeBase streams one of its cameras at a time: starting this one
    // ends the other's stream (eufy does that itself; sending a stop as
    // well can end the new stream too). Let the other go, and don't
    // restart it, or the two would keep taking the HomeBase from each other.
    const station = this.stationOf(serial);
    if (station && station !== serial) {
      this.sessions.forEach(o => {
        if (o === s || this.stationOf(o.serial) !== station) return;
        this.log.info('[live] ' + serial + ': its HomeBase streams one camera at a time, so ' + o.serial + ' stops');
        this.endSession(o);
      });
    }
    s.ready = this.begin(s).then(() => s, err => {
      this.sessions.delete(serial);
      throw err;
    });
    return s.ready;
  }

  begin(s) {
    return this.source.startLive(s.serial).then(info => {
      s.info = info;
      s.ended = false;
      s.codecKnown = false;   // check the codec eufy names against the stream
      info.video.on('data', chunk => this.onData(s, chunk));
      info.video.on('error', () => {});
      if (info.audio) {
        info.audio.on('data', chunk => {
          s.lastAudio = Date.now();
          if (s.enc) s.enc.feedAudio(chunk);
        });
        info.audio.on('error', () => {});
      }
      this.log.info('[live] ' + s.serial + ' started (' + info.codec + ', ' + (info.width || '?') + 'x' + (info.height || '?') + ')');
    });
  }

  onData(s, chunk) {
    if (!s.codecKnown) {
      const real = sniffCodec(chunk);
      if (real) {
        s.codecKnown = true;
        if (real !== s.info.codec) {
          this.log.info('[live] ' + s.serial + ' sends ' + real + ' (eufy said ' + s.info.codec + ')');
          s.info.codec = real;
        }
      }
    }
    const codec = s.info.codec;
    let encFed = false;
    if (nalTypes(chunk, codec).some(n => isParamSet(n.type, codec))) {
      const ps = paramSetBytes(chunk, codec);
      if (ps && s.paramSet && !ps.equals(s.paramSet)) {
        s.paramChanges = (s.paramChanges || 0) + 1;
        if (s.paramChanges <= 5) this.log.info('[live] ' + s.serial + ' changed its video settings mid-stream (' + s.paramChanges + ')');
      }
      if (ps) s.paramSet = ps;
      s.gop = [chunk];
      s.gopBytes = chunk.length;
      if (codec === 'h264' && !s.codecString) s.codecString = avcCodecString(chunk);
      if (s.waiters && s.waiters.length) { const w = s.waiters; s.waiters = []; w.forEach(f => f()); }
      if (!s.dimP) s.dimP = probeSize(ffmpeg.find(this.cfg) || { path: 'ffmpeg' }, codec, chunk).then(d => { s.dim = d; if (d) this.lastDims.set(s.serial, d); return d; });
      if (s.enc && !s.enc.started) { s.enc.start(s.gop); encFed = true; }   // start() takes this chunk
    } else if (s.gop.length) {
      s.gop.push(chunk);
      s.gopBytes += chunk.length;
      if (s.gopBytes > MAX_GOP_BYTES) { s.gop = []; s.gopBytes = 0; }
    }
    s.viewers.forEach(v => v.feed(chunk));
    if (s.enc && !encFed) s.enc.feed(chunk);
  }

  onEnded(serial) {
    const s = this.sessions.get(serial);
    if (!s) return;
    // eufy stops streams after maxLivestreamSeconds; keep going if anyone watches.
    if (s.viewers.size && s.restarts < 20) {
      s.restarts++;
      this.log.info('[live] ' + serial + ' ended by eufy, restarting for ' + s.viewers.size + ' viewer(s)');
      s.gop = []; s.gopBytes = 0; s.dimP = null;
      s.ready = this.begin(s).then(() => s, err => {
        this.log.warn('[live] restart failed: ' + err.message);
        s.viewers.forEach(v => v.close());
        this.sessions.delete(serial);
        throw err;
      });
      s.ready.catch(() => {});
      return;
    }
    this.sessions.delete(serial);
    this.dropEncoder(s);
    s.viewers.forEach(v => v.close());
  }

  stationOf(serial) {
    const c = this.source.cameras().find(x => x.serial === serial);
    return c && c.station;
  }

  /** Forget a session whose stream the HomeBase is ending, closing its viewers. */
  endSession(o) {
    this.sessions.delete(o.serial);
    clearTimeout(o.idleTimer);
    this.dropEncoder(o);
    o.viewers.forEach(v => v.close());
    if (this.source.forgetLive) this.source.forgetLive(o.serial);
  }

  dropEncoder(s) {
    if (s.enc) { const e = s.enc; s.enc = null; e.kill(); }
  }

  /** Re-encode this session? See `transcode` in the config. */
  wantsTranscode(s, ff) {
    const mode = this.cfg.transcode || 'auto';
    return mode === 'always' ||
      (s.info.codec === 'h265' && this.cfg.transcodeH265 !== false) ||
      (mode === 'auto' && (ff.encoders.videotoolbox || s.paramChanges > 0));
  }

  encoder(s, ff) {
    if (!s.enc) {
      s.enc = new SharedEncoder(s, ff, this.cfg, this.log, e => { if (s.enc === e) s.enc = null; });
      if (s.gop.length) s.enc.start(s.gop);
      else this.log.info('[live] ' + s.serial + ' waiting for the camera\'s next keyframe');
    }
    return s.enc;
  }

  addViewer(s, viewer) {
    s.viewers.add(viewer);
    if (!viewer.primed) {
      // Start from the last keyframe group so decoding can begin at once.
      viewer.primed = true;
      s.gop.forEach(c => viewer.feed(c));
    }
  }

  removeViewer(s, viewer) {
    s.viewers.delete(viewer);
    if (s.viewers.size || s.idleTimer || this.sessions.get(s.serial) !== s) return;
    s.idleTimer = setTimeout(() => {
      if (s.viewers.size || this.sessions.get(s.serial) !== s) return;
      this.sessions.delete(s.serial);
      this.dropEncoder(s);
      this.log.info('[live] ' + s.serial + ' stopped (no viewers)');
      this.source.stopLive(s.serial);
    }, (this.cfg.idleStopSeconds || 10) * 1000);
  }

  /**
   * Start a camera's stream with nobody watching yet and keep it up for
   * `seconds`, so a viewer that opens soon gets video at once. Used when a
   * ring notification appears on the TV: the doorbell takes ~10 s to send
   * its first frame, which now passes while the alert is on screen.
   */
  prewarm(serial, seconds) {
    const hold = { primed: true, feed() {}, close() {} };
    return this.session(serial).then(s => {
      this.log.info('[live] ' + serial + ' warming up for ' + seconds + ' s');
      s.viewers.add(hold);
      setTimeout(() => this.removeViewer(s, hold), seconds * 1000);
      // Encode already (from the camera's first keyframe), so View gets a picture at once.
      const ff = ffmpeg.find(this.cfg);
      if (ff && this.wantsTranscode(s, ff)) this.encoder(s, ff);
    }).catch(err => this.log.warn('[live] warm-up of ' + serial + ' failed: ' + err.message));
  }

  /** Resolves once a keyframe group (SPS onwards) has arrived, or after `ms`. */
  waitForKeyframe(s, ms) {
    if (s.gop.length) return Promise.resolve();
    return new Promise(resolve => {
      const done = () => { clearTimeout(t); resolve(); };
      const t = setTimeout(() => { s.waiters = (s.waiters || []).filter(f => f !== done); resolve(); }, ms);
      (s.waiters = s.waiters || []).push(done);
    });
  }

  /**
   * A viewer that turns the camera's stream into `format` via ffmpeg.
   * onOutput(buffer) gets the converted bytes; onClose() when it ends.
   * Resolves with {mime} for 'mse'.
   */
  openViewer(serial, format, onOutput, onClose) {
    const ff = ffmpeg.find(this.cfg);
    if (!ff) return Promise.reject(new Error('ffmpeg not found (see bridge README)'));
    let sess;
    return this.session(serial).then(s => { sess = s; return this.waitForKeyframe(s, 8000); })
      .then(() => sess.dimP).then(() => {
      const s = sess;
      const codec = s.info.codec;
      // transcode: 'auto' (default) re-encodes when the Mac has a hardware
      // encoder, for H.265, or once a camera has changed its settings
      // mid-stream; 'always'; 'never' (copy; H.265 still per transcodeH265).
      const transcode = this.wantsTranscode(s, ff);
      const size = outputSize(s.dim || s.info);
      if (format === 'mse' && transcode) return this.joinEncoder(s, onOutput, onClose, 'viewer');
      if (format === 'mjpeg') return this.mjpegViewer(s, ff, onOutput, onClose);
      const args = ['-hide_banner', '-loglevel', 'error',
        '-fflags', '+genpts', '-flags', 'low_delay',
        '-probesize', '256k', '-analyzeduration', '500000',
        '-r', String(s.info.fps || 15),
        '-f', codec === 'h265' ? 'hevc' : 'h264', '-i', 'pipe:0', '-an'];
      // MSE without the shared encoder (transcode 'never', or no hardware encoder).
      let mime;
      if (transcode) {
        args.push('-vf', fixedSizeFilter(size), '-pix_fmt', 'yuv420p');
        args.push.apply(args, ffmpeg.h264Encoder(ff));
        mime = 'video/mp4; codecs="avc1.640029"';
      } else if (codec === 'h265') {
        args.push('-c:v', 'copy', '-tag:v', 'hvc1');
        mime = 'video/mp4; codecs="hvc1.1.6.L120.90"';
      } else {
        args.push('-c:v', 'copy');
        mime = 'video/mp4; codecs="' + (s.codecString || 'avc1.640029') + '"';
      }
      args.push('-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-frag_duration', '250000',
        '-f', 'mp4', 'pipe:1');
      this.log.info('[live] ' + serial + ' viewer: ' + (transcode ? 're-encoding to H.264 ' + size.w + 'x' + size.h : 'copying ' + codec));
      const p = spawn(ff.path, args, { stdio: ['pipe', 'pipe', 'pipe'] });
      let closed = false;
      const viewer = {
        feed: chunk => { if (!closed && p.stdin.writable) p.stdin.write(chunk); },
        close: () => {
          if (closed) return;
          closed = true;
          this.removeViewer(s, viewer);
          try { p.stdin.end(); } catch (e) { /* ignore */ }
          p.kill('SIGKILL');
          onClose();
        }
      };
      p.stdin.on('error', () => {});
      p.stdout.on('data', onOutput);
      let err = '';
      p.stderr.on('data', d => { err += d; if (err.length > 4000) err = err.slice(-2000); });
      p.on('exit', code => {
        if (!closed && code) this.log.warn('[live] ffmpeg (' + format + ') exited ' + code + ': ' + err.trim().split('\n').pop());
        viewer.close();
      });
      this.addViewer(s, viewer);
      return { mime, close: viewer.close };
    });
  }

  /**
   * MJPEG made from the shared H.264 stream, not straight from the camera:
   * that stream has a keyframe every second and gives a late viewer a
   * picture at once, where the camera itself (the doorbell) can take 20 s
   * to send a frame anyone can decode.
   */
  mjpegViewer(s, ff, onOutput, onClose) {
    const p = spawn(ff.path, ['-hide_banner', '-loglevel', 'error', '-f', 'mp4', '-i', 'pipe:0', '-an',
      '-vf', "scale=-2:'min(720,ih)'", '-r', '8', '-c:v', 'mjpeg', '-q:v', '6',
      '-f', 'mpjpeg', '-boundary_tag', 'frame', 'pipe:1'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let closed = false;
    let joined = null;
    const close = () => {
      if (closed) return;
      closed = true;
      if (joined) joined.close();
      try { p.stdin.end(); } catch (e) { /* ignore */ }
      p.kill('SIGKILL');
      onClose();
    };
    p.stdin.on('error', () => {});
    p.stdout.on('data', onOutput);
    let err = '';
    p.stderr.on('data', d => { err += d; if (err.length > 4000) err = err.slice(-2000); });
    p.on('exit', code => {
      if (!closed && code) this.log.warn('[live] ffmpeg (mjpeg) exited ' + code + ': ' + err.trim().split('\n').pop());
      close();
    });
    joined = this.joinEncoder(s, chunk => { if (!closed && p.stdin.writable) p.stdin.write(chunk); }, close, 'MJPEG viewer');
    return { mime: null, close };
  }

  /** A viewer of the shared H.264 encoder (fMP4): init segment, then fragments. */
  joinEncoder(s, onOutput, onClose, what) {
    const enc = this.encoder(s, ffmpeg.find(this.cfg));
    let done = false;
    const viewer = { primed: true, feed() {}, close: () => {
      if (done) return;
      done = true;
      unsub();
      this.removeViewer(s, viewer);
      onClose();
    } };
    const unsub = enc.subscribe(onOutput, () => viewer.close());
    this.addViewer(s, viewer);
    this.log.info('[live] ' + s.serial + ' ' + what + ' joined the shared H.264 stream' + (enc.last ? ' (picture ready)' : ''));
    // The type is read when the first data goes out: with or without sound
    // is only known once the encoder starts.
    return { get mime() { return enc.mime; }, close: viewer.close };
  }

  /**
   * The shared H.264 fMP4 stream, re-encoded whatever `transcode` says
   * (used for HLS, which needs a keyframe every second). Resolves {close}.
   */
  openEncoded(serial, onOutput, onClose, what) {
    if (!ffmpeg.find(this.cfg)) return Promise.reject(new Error('ffmpeg not found (see bridge README)'));
    return this.session(serial).then(s => this.joinEncoder(s, onOutput, onClose, what || 'viewer'));
  }

  active() {
    return Array.from(this.sessions.values()).map(s => ({ serial: s.serial, viewers: s.viewers.size }));
  }

  stopAll() {
    this.sessions.forEach(s => { s.viewers.forEach(v => v.close()); this.dropEncoder(s); this.source.stopLive(s.serial); });
    this.sessions.clear();
  }
}

module.exports = { LiveManager, nalTypes, avcCodecString, sniffCodec };
