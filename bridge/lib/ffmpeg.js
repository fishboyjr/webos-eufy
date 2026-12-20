'use strict';
/* Finds ffmpeg: config.ffmpegPath, $FFMPEG_PATH, the ffmpeg-static package, then PATH. */
const fs = require('fs');
const { spawnSync } = require('child_process');

let cached = null;

function find(cfg) {
  if (cached) return cached;
  const candidates = [];
  if (cfg && cfg.ffmpegPath) candidates.push(cfg.ffmpegPath);
  if (process.env.FFMPEG_PATH) candidates.push(process.env.FFMPEG_PATH);
  try { candidates.push(require('ffmpeg-static')); } catch (e) { /* optional */ }
  candidates.push('/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', 'ffmpeg');
  for (const c of candidates) {
    if (!c) continue;
    if (c !== 'ffmpeg' && !fs.existsSync(c)) continue;
    const r = spawnSync(c, ['-hide_banner', '-version'], { encoding: 'utf8' });
    if (r.status === 0) {
      cached = { path: c, encoders: encoders(c) };
      return cached;
    }
  }
  return null;
}

function encoders(bin) {
  const r = spawnSync(bin, ['-hide_banner', '-encoders'], { encoding: 'utf8' });
  const out = r.stdout || '';
  return {
    videotoolbox: /h264_videotoolbox/.test(out),
    libx264: /libx264/.test(out),
    mjpeg: /\bmjpeg\b/.test(out)
  };
}

/** Arguments for an H.264 encoder: Apple's hardware encoder on a Mac, else libx264. */
function h264Encoder(ff, gop) {
  const g = String(gop || 30);
  if (ff.encoders.videotoolbox) {
    return ['-c:v', 'h264_videotoolbox', '-realtime', '1', '-profile:v', 'high', '-b:v', '3M', '-g', g];
  }
  return ['-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-profile:v', 'high', '-level', '4.1', '-pix_fmt', 'yuv420p', '-g', g];
}

module.exports = { find, h264Encoder };
