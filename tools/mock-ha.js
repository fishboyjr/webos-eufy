#!/usr/bin/env node
/*
 * A tiny fake Home Assistant for developing the app without a real one.
 *
 *   npm run mock          # HA on http://localhost:8123, token "dev"
 *   npm run serve         # app on http://localhost:8080
 *
 * Open http://localhost:8080, enter http://localhost:8123 and token "dev".
 *
 *   curl localhost:8123/mock/motion?camera=front_door   # fire a motion sensor
 *   curl localhost:8123/mock/ring                        # doorbell
 *   curl localhost:8123/mock/show?camera=backyard        # eufy_viewer_show event
 *   curl 'localhost:8123/mock/devmode?hours=20'          # Developer Mode running out
 *
 * Images are generated SVGs, so this has no dependencies beyond `ws`.
 */
'use strict';
const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = parseInt(process.env.PORT || '8123', 10);
const TOKEN = process.env.HA_TOKEN || 'dev';

const CAMS = [
  ['front_door', 'Front Door', '#2b6fd6'],
  ['driveway', 'Driveway', '#2fbf58'],
  ['backyard', 'Backyard', '#d68a2b'],
  ['garage', 'Garage', '#8a4bd6']
];

const states = {};
const registry = [];
function setState(id, state, attributes) {
  const now = new Date().toISOString();
  const old = states[id] || null;
  states[id] = {
    entity_id: id, state, attributes: Object.assign({}, old ? old.attributes : {}, attributes || {}),
    last_changed: now, last_updated: now, context: { id: String(Math.random()) }
  };
  return { old, now: states[id] };
}
CAMS.forEach(([oid, name], i) => {
  setState('camera.' + oid, i === 3 ? 'unavailable' : 'idle', {
    friendly_name: name, access_token: 'tok' + i, supported_features: 2
  });
  registry.push({ entity_id: 'camera.' + oid, platform: 'eufy_security', device_id: 'dev_' + oid });
  setState('binary_sensor.' + oid + '_motion_detected', 'off', { friendly_name: name + ' Motion', device_class: 'motion' });
  registry.push({ entity_id: 'binary_sensor.' + oid + '_motion_detected', platform: 'eufy_security', device_id: 'dev_' + oid });
});
// Doorbell sensor that only shares a device with the camera (no name prefix).
setState('binary_sensor.doorbell_ringing', 'off', { friendly_name: 'Doorbell Ringing' });
registry.push({ entity_id: 'binary_sensor.doorbell_ringing', platform: 'eufy_security', device_id: 'dev_front_door' });
setState('light.kitchen', 'on', { friendly_name: 'Kitchen' });
// From homeassistant/packages/webos_devmode.yaml; DEVMODE_HOURS=30 shows the TV banner.
setState('sensor.lg_webos_dev_mode_remaining', process.env.DEVMODE_HOURS || '999.5', { friendly_name: 'LG webOS dev mode remaining', unit_of_measurement: 'h' });

const clients = new Set();
function broadcast(eventType, data) {
  for (const c of clients) {
    const sub = c.subs[eventType];
    if (sub) c.ws.send(JSON.stringify({ id: sub, type: 'event', event: { event_type: eventType, data, origin: 'LOCAL', time_fired: new Date().toISOString() } }));
  }
}
function change(id, state) {
  const { old, now } = setState(id, state);
  broadcast('state_changed', { entity_id: id, old_state: old, new_state: now });
}
function pulse(id) {
  change(id, 'on');
  setTimeout(() => change(id, 'off'), 5000);
}

// Rotate camera access tokens like HA does (every 5 minutes there; 60s here).
setInterval(() => {
  CAMS.forEach(([oid], i) => {
    const id = 'camera.' + oid;
    const { old, now } = setState(id, states[id].state, { access_token: 'tok' + i + '_' + Date.now() });
    broadcast('state_changed', { entity_id: id, old_state: old, new_state: now });
  });
}, 60000);

function frame(oid) {
  const cam = CAMS.find(c => c[0] === oid) || ['?', 'Unknown', '#555'];
  const t = new Date().toLocaleTimeString();
  const x = 200 + Math.round(600 * (0.5 + 0.5 * Math.sin(Date.now() / 1500)));
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720">
<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${cam[2]}"/><stop offset="1" stop-color="#0b0f14"/></linearGradient></defs>
<rect width="1280" height="720" fill="url(#g)"/>
<rect x="0" y="520" width="1280" height="200" fill="#1a2028"/>
<circle cx="${x}" cy="460" r="60" fill="#ffffff" opacity=".8"/>
<text x="40" y="70" font-family="monospace" font-size="40" fill="#fff">${cam[1]}  ${t}</text>
</svg>`;
}

function validToken(oid, token) {
  const st = states['camera.' + oid];
  return st && (token === st.attributes.access_token || /^tok\d/.test(token || ''));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  let m;
  if ((m = /^\/api\/camera_proxy\/camera\.(\w+)$/.exec(p))) {
    if (!validToken(m[1], url.searchParams.get('token'))) { res.writeHead(401); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' });
    return res.end(frame(m[1]));
  }
  if ((m = /^\/api\/camera_proxy_stream\/camera\.(\w+)$/.exec(p))) {
    if (!validToken(m[1], url.searchParams.get('token'))) { res.writeHead(401); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace; boundary=frame', 'Cache-Control': 'no-store' });
    const send = () => {
      const body = Buffer.from(frame(m[1]));
      res.write(`--frame\r\nContent-Type: image/svg+xml\r\nContent-Length: ${body.length}\r\n\r\n`);
      res.write(body); res.write('\r\n');
    };
    send();
    const t = setInterval(send, 200);
    req.on('close', () => clearInterval(t));
    return;
  }
  if (p === '/mock/motion') {
    const oid = url.searchParams.get('camera') || 'front_door';
    pulse('binary_sensor.' + oid + '_motion_detected');
    return res.end('motion ' + oid + '\n');
  }
  if (p === '/mock/devmode') {
    change('sensor.lg_webos_dev_mode_remaining', url.searchParams.get('hours') || '10');
    return res.end('devmode\n');
  }
  if (p === '/mock/ring') { pulse('binary_sensor.doorbell_ringing'); return res.end('ring\n'); }
  if (p === '/mock/show') {
    broadcast('eufy_viewer_show', { entity_id: 'camera.' + (url.searchParams.get('camera') || 'front_door'), reason: url.searchParams.get('reason') || 'Package' });
    return res.end('show\n');
  }
  res.writeHead(404); res.end();
});

const wss = new WebSocketServer({ server, path: '/api/websocket' });
wss.on('connection', ws => {
  const client = { ws, subs: {}, authed: false };
  ws.send(JSON.stringify({ type: 'auth_required', ha_version: '2026.12.0' }));
  ws.on('message', raw => {
    const msg = JSON.parse(raw);
    if (!client.authed) {
      if (msg.type === 'auth' && msg.access_token === TOKEN) {
        client.authed = true; clients.add(client);
        ws.send(JSON.stringify({ type: 'auth_ok', ha_version: '2026.12.0' }));
      } else {
        ws.send(JSON.stringify({ type: 'auth_invalid', message: 'Invalid access token or password' }));
        ws.close();
      }
      return;
    }
    const ok = result => ws.send(JSON.stringify({ id: msg.id, type: 'result', success: true, result }));
    const fail = (code, message) => ws.send(JSON.stringify({ id: msg.id, type: 'result', success: false, error: { code, message } }));
    switch (msg.type) {
      case 'ping': return ws.send(JSON.stringify({ id: msg.id, type: 'pong' }));
      case 'get_states': return ok(Object.values(states));
      case 'config/entity_registry/list': return ok(registry);
      case 'subscribe_events': client.subs[msg.event_type] = msg.id; return ok(null);
      case 'unsubscribe_events': return ok(null);
      case 'call_service':
        console.log('[service]', msg.domain + '.' + msg.service, JSON.stringify(msg.target || {}));
        return ok({ context: {} });
      case 'camera/stream': return fail('start_stream_failed', 'Mock HA has no HLS stream');
      default: return fail('unknown_command', 'Unknown command ' + msg.type);
    }
  });
  ws.on('close', () => clients.delete(client));
});

server.listen(PORT, () => console.log(`Mock Home Assistant on http://localhost:${PORT} (token "${TOKEN}")`));
