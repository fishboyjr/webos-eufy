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

const MAX_GOP_BYTES = 6 * 1024 * 1024;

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

class LiveManager {
  constructor(source, cfg, log) {
    this.source = source;
    this.cfg = cfg;
    this.log = log || console;
    this.sessions = new Map(); // serial -> session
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
      info.video.on('data', chunk => this.onData(s, chunk));
      info.video.on('error', () => {});
      this.log.info('[live] ' + s.serial + ' started (' + info.codec + ', ' + (info.width || '?') + 'x' + (info.height || '?') + ')');
    });
  }

  onData(s, chunk) {
    const codec = s.info.codec;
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
    } else if (s.gop.length) {
      s.gop.push(chunk);
      s.gopBytes += chunk.length;
      if (s.gopBytes > MAX_GOP_BYTES) { s.gop = []; s.gopBytes = 0; }
    }
    s.viewers.forEach(v => v.feed(chunk));
  }

  onEnded(serial) {
    const s = this.sessions.get(serial);
    if (!s) return;
    // eufy stops streams after maxLivestreamSeconds; keep going if anyone watches.
    if (s.viewers.size && s.restarts < 20) {
      s.restarts++;
      this.log.info('[live] ' + serial + ' ended by eufy, restarting for ' + s.viewers.size + ' viewer(s)');
      s.gop = []; s.gopBytes = 0;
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
    s.viewers.forEach(v => v.close());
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
    if (s.viewers.size || s.idleTimer) return;
    s.idleTimer = setTimeout(() => {
      if (s.viewers.size) return;
      this.sessions.delete(s.serial);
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
    }, err => this.log.warn('[live] warm-up of ' + serial + ' failed: ' + err.message));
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
    return this.session(serial).then(s => { sess = s; return this.waitForKeyframe(s, 8000); }).then(() => {
      const s = sess;
      const codec = s.info.codec;
      // transcode: 'auto' (default) re-encodes when the Mac has a hardware
      // encoder, for H.265, or once a camera has changed its settings
      // mid-stream; 'always'; 'never' (copy; H.265 still per transcodeH265).
      const mode = this.cfg.transcode || 'auto';
      const transcode = mode === 'always' ||
        (codec === 'h265' && this.cfg.transcodeH265 !== false) ||
        (mode === 'auto' && (ff.encoders.videotoolbox || s.paramChanges > 0));
      const size = outputSize(s.info);
      const args = ['-hide_banner', '-loglevel', 'error',
        '-fflags', '+genpts+nobuffer', '-flags', 'low_delay',
        '-probesize', '256k', '-analyzeduration', '500000',
        '-r', String(s.info.fps || 15),
        '-f', codec === 'h265' ? 'hevc' : 'h264', '-i', 'pipe:0', '-an'];
      let mime = null;
      if (format === 'mjpeg') {
        const small = size.h > 720 ? { w: Math.round(size.w * 720 / size.h / 2) * 2, h: 720 } : size;
        args.push('-vf', fixedSizeFilter(small), '-r', '8', '-c:v', 'mjpeg', '-q:v', '6',
          '-f', 'mpjpeg', '-boundary_tag', 'frame', 'pipe:1');
      } else {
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
      }
      if (format !== 'mjpeg') this.log.info('[live] ' + serial + ' viewer: ' + (transcode ? 're-encoding to H.264 ' + size.w + 'x' + size.h : 'copying ' + codec));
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

  active() {
    return Array.from(this.sessions.values()).map(s => ({ serial: s.serial, viewers: s.viewers.size }));
  }

  stopAll() {
    this.sessions.forEach(s => { s.viewers.forEach(v => v.close()); this.source.stopLive(s.serial); });
    this.sessions.clear();
  }
}

module.exports = { LiveManager, nalTypes, avcCodecString };
