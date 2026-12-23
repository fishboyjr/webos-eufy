'use strict';
/*
 * Live HLS for players that can't use MSE or MJPEG (Roku).
 *
 *   GET /api/hls/camera.X/index.m3u8?token=   sliding playlist
 *   GET /api/hls/camera.X/segNNNNN.ts?token=  1 s MPEG-TS segments
 *
 * Each camera's HLS is a copy (no second encode) of the bridge's shared
 * H.264 stream, which already has a keyframe every second. The stream stays
 * up while a player keeps fetching the playlist; `hlsIdleSeconds` after the
 * last fetch it stops, and the camera's session idle-stops as usual.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const ffmpeg = require('./ffmpeg');

const SEGMENT = /^seg\d{5}\.ts$/;

class HlsStream {
  constructor(mgr, serial) {
    this.mgr = mgr;
    this.serial = serial;
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eufy-hls-'));
    this.lastFetch = Date.now();
    this.closed = false;
    this.waiters = [];
    this.ready = false;
  }

  start() {
    const ff = ffmpeg.find(this.mgr.cfg);
    if (!ff) return Promise.reject(new Error('ffmpeg not found'));
    const playlist = path.join(this.dir, 'index.m3u8');
    const p = this.proc = spawn(ff.path, ['-hide_banner', '-loglevel', 'error',
      '-f', 'mp4', '-i', 'pipe:0', '-c', 'copy', '-an',
      '-f', 'hls', '-hls_time', '1', '-hls_list_size', String(this.mgr.cfg.hlsListSize || 6),
      '-hls_flags', 'delete_segments+independent_segments+omit_endlist',
      '-hls_segment_type', 'mpegts',
      '-hls_segment_filename', path.join(this.dir, 'seg%05d.ts'), playlist],
    { stdio: ['pipe', 'ignore', 'pipe'] });
    p.stdin.on('error', () => {});
    let err = '';
    p.stderr.on('data', d => { err += d; if (err.length > 4000) err = err.slice(-2000); });
    p.on('exit', code => {
      if (!this.closed && code) this.mgr.log.warn('[hls] ' + this.serial + ' ffmpeg exited ' + code + ': ' + err.trim().split('\n').pop());
      this.close();
    });
    // The playlist is ready once it lists two segments.
    this.poll = setInterval(() => {
      if (this.ready) return;
      let text = '';
      try { text = fs.readFileSync(playlist, 'utf8'); } catch (e) { return; }
      if ((text.match(/\.ts\s*$/gm) || []).length >= 2) {
        this.ready = true;
        const w = this.waiters; this.waiters = [];
        w.forEach(f => f.resolve());
      }
    }, 250);
    return this.mgr.live.openEncoded(this.serial, chunk => {
      if (!this.closed && p.stdin.writable) p.stdin.write(chunk);
    }, () => this.close(), 'HLS player').then(v => {
      this.viewer = v;
      if (this.closed) v.close();
      this.mgr.log.info('[hls] ' + this.serial + ' started');
    });
  }

  /** Resolves when the playlist has segments, rejects after `ms`. */
  waitReady(ms) {
    if (this.ready) return Promise.resolve();
    if (this.closed) return Promise.reject(new Error('stream ended'));
    return new Promise((resolve, reject) => {
      const w = { resolve: () => { clearTimeout(t); resolve(); }, reject: e => { clearTimeout(t); reject(e); } };
      const t = setTimeout(() => {
        this.waiters = this.waiters.filter(x => x !== w);
        reject(new Error('no video within ' + Math.round(ms / 1000) + ' s'));
      }, ms);
      this.waiters.push(w);
    });
  }

  playlist(token) {
    const text = fs.readFileSync(path.join(this.dir, 'index.m3u8'), 'utf8');
    // Segment URLs are relative: carry the token, which a relative URL drops.
    return text.replace(/^(seg\d{5}\.ts)[ \t]*$/gm, '$1?token=' + encodeURIComponent(token));
  }

  segment(name) {
    if (!SEGMENT.test(name)) return null;
    try { return fs.readFileSync(path.join(this.dir, name)); } catch (e) { return null; }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.poll);
    const w = this.waiters; this.waiters = [];
    w.forEach(f => f.reject(new Error('stream ended')));
    if (this.viewer) this.viewer.close();
    if (this.proc) { try { this.proc.stdin.end(); } catch (e) { /* ignore */ } this.proc.kill('SIGKILL'); }
    this.mgr.streams.delete(this.serial);
    fs.rm(this.dir, { recursive: true, force: true }, () => {});
    this.mgr.log.info('[hls] ' + this.serial + ' stopped');
  }
}

class HlsManager {
  constructor(live, cfg, log) {
    this.live = live;
    this.cfg = cfg;
    this.log = log || console;
    this.streams = new Map();   // serial -> HlsStream
    this.sweeper = setInterval(() => this.sweep(), 2000);
    if (this.sweeper.unref) this.sweeper.unref();
  }

  /** The camera's HLS stream, started if needed; resolves once it has segments. */
  open(serial, waitMs) {
    let st = this.streams.get(serial);
    if (!st) {
      st = new HlsStream(this, serial);
      this.streams.set(serial, st);
      st.started = st.start().catch(err => { st.close(); throw err; });
    }
    st.lastFetch = Date.now();
    return st.started.then(() => st.waitReady(waitMs || 40000)).then(() => st);
  }

  get(serial) {
    const st = this.streams.get(serial);
    if (st) st.lastFetch = Date.now();
    return st || null;
  }

  sweep() {
    const idle = (this.cfg.hlsIdleSeconds || 20) * 1000;
    this.streams.forEach(st => { if (Date.now() - st.lastFetch > idle) st.close(); });
  }

  closeAll() {
    clearInterval(this.sweeper);
    this.streams.forEach(st => st.close());
  }
}

module.exports = { HlsManager };
