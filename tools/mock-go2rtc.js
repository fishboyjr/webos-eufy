#!/usr/bin/env node
/*
 * Fake go2rtc WebSocket API for testing the app's MSE player.
 * Streams a fragmented-MP4 H.264 test pattern made by ffmpeg (must be on PATH).
 * WebRTC offers are refused, so the app's fallback from WebRTC to MSE is
 * exercised too.
 *
 *   PORT=1984 node tools/mock-go2rtc.js
 */
'use strict';
const http = require('http');
const { spawn } = require('child_process');
const { WebSocketServer } = require('ws');

const PORT = parseInt(process.env.PORT || '1984', 10);
// REQUIRE_ORIGIN=1 mimics go2rtc without `api: origin: "*"` (rejects file:// apps).
const STRICT = process.env.REQUIRE_ORIGIN === '1';
const STREAMS = (process.env.STREAMS || 'front_door,driveway').split(',');

const server = http.createServer((req, res) => {
  if (req.url === '/api/streams') {
    const out = {};
    STREAMS.forEach(n => { out[n] = { producers: [], consumers: [] }; });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(out));
  }
  res.writeHead(404); res.end();
});
const wss = new WebSocketServer({
  server, path: '/api/ws',
  verifyClient: info => !(STRICT && info.origin === 'null')
});

wss.on('connection', (ws, req) => {
  const src = new URL(req.url, 'http://x').searchParams.get('src');
  let ff = null;
  console.log('[go2rtc] connect src=' + src);
  ws.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw); } catch (e) { return; }
    if (msg.type === 'webrtc/offer') {
      ws.send(JSON.stringify({ type: 'error', value: 'webrtc disabled in mock' }));
    } else if (msg.type === 'mse') {
      console.log('[go2rtc] mse codecs=' + msg.value);
      ws.send(JSON.stringify({ type: 'mse', value: 'video/mp4; codecs="avc1.42E01E"' }));
      ff = spawn('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-re',
        '-f', 'lavfi', '-i', 'testsrc=size=1280x720:rate=15',
        '-c:v', 'libx264', '-profile:v', 'baseline', '-level', '3.0', '-pix_fmt', 'yuv420p',
        '-preset', 'ultrafast', '-tune', 'zerolatency', '-g', '15',
        '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1'
      ]);
      ff.stdout.on('data', chunk => { if (ws.readyState === 1) ws.send(chunk); });
      ff.stderr.pipe(process.stderr);
    }
  });
  ws.on('close', () => { if (ff) ff.kill('SIGKILL'); });
});

server.listen(PORT, () => console.log('Mock go2rtc on ws://localhost:' + PORT + '/api/ws'));
