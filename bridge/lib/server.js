'use strict';
/*
 * The bridge's network side. To keep the TV app simple it speaks the same
 * small API the app already uses:
 *
 *   WS  /api/websocket                  Home Assistant WebSocket API subset:
 *                                       auth, get_states, entity registry,
 *                                       subscribe_events, call_service, ping
 *   GET /api/camera_proxy/camera.X      latest picture (JPEG)
 *   GET /api/camera_proxy_stream/camera.X   live MJPEG
 *   WS  /api/ws?src=X                   live fMP4 in go2rtc's MSE protocol
 *
 * Every request needs the bridge token (auth message, or ?token=).
 * Cameras appear as camera.<slug>, with binary_sensor.<slug>_motion,
 * _person, _ringing (doorbells) ... that turn on when eufy reports an event.
 *
 * For players without WebSockets or MSE (the Roku channel):
 *   GET /api/cameras                    cameras as plain JSON, with URLs
 *   GET /api/states                     all states (Home Assistant REST style)
 *   GET /api/events?since=N             long-poll: events after N (waits up to 25 s)
 *   GET /api/hls/camera.X/index.m3u8    live HLS (see hls.js)
 *   POST /api/app_log                   a line for this log, from a TV app
 *
 *   GET /             status page (from this Mac, or with ?token=)
 *   GET /bridge/info  public: {bridge: true, version, ...} for discovery
 */
const http = require('http');
const crypto = require('crypto');
const { URL } = require('url');
const { WebSocketServer } = require('ws');
const { LiveManager } = require('./live');
const { HlsManager } = require('./hls');
const pkg = require('../package.json');

const KINDS = {
  motion: { suffix: 'motion', label: 'Motion', device_class: 'motion' },
  person: { suffix: 'person', label: 'Person', device_class: 'occupancy' },
  pet: { suffix: 'pet', label: 'Pet', device_class: 'motion' },
  vehicle: { suffix: 'vehicle', label: 'Vehicle', device_class: 'motion' },
  sound: { suffix: 'sound', label: 'Sound', device_class: 'sound' },
  crying: { suffix: 'crying', label: 'Crying', device_class: 'sound' },
  package: { suffix: 'package', label: 'Package', device_class: 'occupancy' },
  loitering: { suffix: 'loitering', label: 'Loitering', device_class: 'occupancy' },
  ring: { suffix: 'ringing', label: 'Doorbell', device_class: 'sound' }
};
const BASE_KINDS = ['motion', 'person', 'pet', 'vehicle', 'sound', 'package'];
const DEVMODE_ENTITY = 'sensor.lg_webos_dev_mode_remaining';

function slugify(name) {
  return String(name || 'camera').toLowerCase().normalize('NFKD').replace(/[^\w]+/g, '_').replace(/^_+|_+$/g, '') || 'camera';
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

class BridgeServer {
  constructor(opts) {
    this.cfg = opts.config;
    this.source = opts.source;
    this.devmode = opts.devmode;
    this.launcher = opts.launcher || null;
    this.notifier = opts.notifier || null;
    this.log = opts.log || console;
    this.fake = !!opts.fake;
    this.live = new LiveManager(this.source, this.cfg, this.log);
    this.hls = new HlsManager(this.live, this.cfg, this.log);
    this.roku = opts.roku || null;
    this.events = [];        // recent events, for /api/events
    this.eventSeq = 0;
    this.pollers = new Set();
    this.cams = new Map();     // slug -> {serial, name, model, doorbell, online}
    this.bySerial = new Map(); // serial -> slug
    this.states = {};
    this.clients = new Set();

    this.source.on('camera', c => this.upsertCamera(c));
    this.source.on('removed', serial => this.removeCamera(serial));
    this.source.on('event', e => this.onEvent(e));
    this.source.on('picture', serial => this.onPicture(serial));
    this.source.on('status', st => {
      this.log.info('[eufy] ' + st.state + (st.message ? ': ' + st.message : ''));
    });
    if (this.devmode) this.devmode.on('update', () => this.updateDevMode());
  }

  // -------------------------------------------------------------- state
  setState(id, state, attributes) {
    const now = new Date().toISOString();
    const old = this.states[id] || null;
    const changed = !old || old.state !== state;
    const st = {
      entity_id: id, state: String(state),
      attributes: Object.assign({}, attributes || (old && old.attributes) || {}),
      last_changed: changed ? now : old.last_changed, last_updated: now,
      context: { id: crypto.randomBytes(8).toString('hex'), parent_id: null, user_id: null }
    };
    this.states[id] = st;
    this.broadcast('state_changed', { entity_id: id, old_state: old, new_state: st });
  }

  removeState(id) {
    const old = this.states[id];
    if (!old) return;
    delete this.states[id];
    this.broadcast('state_changed', { entity_id: id, old_state: old, new_state: null });
  }

  upsertCamera(c) {
    let slug = this.bySerial.get(c.serial);
    if (!slug) {
      slug = slugify(c.name);
      if (this.cams.has(slug)) slug = slug + '_' + c.serial.slice(-4).toLowerCase();
      this.bySerial.set(c.serial, slug);
    }
    this.cams.set(slug, c);
    this.setState('camera.' + slug, c.online ? 'idle' : 'unavailable', {
      friendly_name: c.name, access_token: this.cfg.token, brand: 'eufy',
      model: c.model, serial_number: c.serial, supported_features: 2,
      // On a HomeBase, which streams one of its cameras at a time.
      homebase: !!(c.station && c.station !== c.serial),
      entity_picture: '/api/camera_proxy/camera.' + slug + '?token=' + this.cfg.token
    });
    const kinds = BASE_KINDS.concat(c.doorbell ? ['ring'] : []);
    kinds.forEach(k => {
      const id = 'binary_sensor.' + slug + '_' + KINDS[k].suffix;
      if (!this.states[id]) {
        this.setState(id, 'off', { friendly_name: c.name + ' ' + KINDS[k].label, device_class: KINDS[k].device_class });
      }
    });
  }

  removeCamera(serial) {
    const slug = this.bySerial.get(serial);
    if (!slug) return;
    Object.keys(this.states).filter(id => id === 'camera.' + slug || id.indexOf('binary_sensor.' + slug + '_') === 0)
      .forEach(id => this.removeState(id));
    this.cams.delete(slug);
    this.bySerial.delete(serial);
  }

  onEvent(e) {
    const slug = this.bySerial.get(e.serial);
    const k = KINDS[e.kind];
    if (!slug || !k) return;
    const id = 'binary_sensor.' + slug + '_' + k.suffix;
    const cam = this.cams.get(slug);
    this.log.info('[event] ' + cam.name + ': ' + e.kind + (e.state ? '' : ' ended'));
    this.recordEvent({ camera: 'camera.' + slug, name: cam.name, kind: e.kind, label: k.label, state: e.state ? 'on' : 'off', doorbell: !!cam.doorbell });
    if (this.launcher) this.launcher.onEvent(e, 'camera.' + slug);
    const onRoku = this.roku ? this.roku.onEvent(e, 'camera.' + slug) : false;
    const onTv = this.notifier ? this.notifier.onEvent(e, cam, 'camera.' + slug) : false;
    if ((onTv || onRoku) && cam.online !== false) {
      // The notification's View opens this camera: have the stream ready.
      const secs = this.cfg.prewarmSeconds === undefined ? 40 : Number(this.cfg.prewarmSeconds);
      if (secs > 0) this.live.prewarm(e.serial, secs);
    }
    if (!this.states[id]) this.setState(id, 'off', { friendly_name: cam.name + ' ' + k.label, device_class: k.device_class });
    this.setState(id, e.state ? 'on' : 'off');
  }

  /** Keep the event for /api/events and answer waiting long-polls. */
  recordEvent(ev) {
    ev.seq = ++this.eventSeq;
    ev.time = new Date().toISOString();
    this.events.push(ev);
    if (this.events.length > 100) this.events.shift();
    this.pollers.forEach(p => p.answer());
  }

  /** The cameras as plain JSON, with ready-made URLs (for the Roku channel). */
  cameraList() {
    const t = '?token=' + encodeURIComponent(this.cfg.token);
    return Array.from(this.cams.entries()).map(([slug, c]) => ({
      id: 'camera.' + slug, name: c.name, model: c.model, online: c.online !== false,
      doorbell: !!c.doorbell, homebase: !!(c.station && c.station !== c.serial),
      tall: this.isTall(c),
      picture: '/api/camera_proxy/camera.' + slug + t,
      hls: '/api/hls/camera.' + slug + '/index.m3u8' + t
    })).sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Taller than wide: from its last stream, else the Video Doorbell Dual (T8213). */
  isTall(c) {
    const d = this.live.lastDims.get(c.serial);
    if (d) return d.height > d.width * 1.05;
    return /^T8213/.test(c.model || '') || /^T8213/.test(c.serial || '');
  }

  serveEvents(url, req, res, send) {
    const since = url.searchParams.has('since') ? parseInt(url.searchParams.get('since'), 10) : null;
    const wait = Math.min(55, Math.max(0, parseInt(url.searchParams.get('timeout') || '25', 10) || 0)) * 1000;
    const answer = () => {
      const events = since === null ? [] : this.events.filter(e => e.seq > since);
      send(200, JSON.stringify({ seq: this.eventSeq, events }), 'application/json');
    };
    // No `since` (first call), something new, or no wait: answer now.
    if (since === null || since < this.eventSeq || !wait) return answer();
    const p = { answer: () => { clearTimeout(p.timer); this.pollers.delete(p); answer(); } };
    p.timer = setTimeout(p.answer, wait);
    this.pollers.add(p);
    req.on('close', () => { clearTimeout(p.timer); this.pollers.delete(p); });
  }

  serveHls(p, url, res, send) {
    const m = /^\/api\/hls\/(?:camera\.)?([^/]+)\/([^/]+)$/.exec(p);
    const cam = m && this.cams.get(decodeURIComponent(m[1]));
    if (!cam) return send(404, 'Not found');
    const file = m[2];
    if (file === 'index.m3u8') {
      if (!cam.online) return send(503, 'Camera offline');
      this.hls.open(cam.serial).then(st => {
        res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' });
        res.end(st.playlist(this.cfg.token));
      }, err => {
        this.log.warn('[hls] ' + cam.name + ': no video for the player (' + err.message + ')');
        send(503, 'No video: ' + err.message);
      });
      return;
    }
    const st = this.hls.get(cam.serial);
    const data = st && st.segment(file);
    if (!data) return send(404, 'No such segment');
    res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': data.length, 'Cache-Control': 'no-store' });
    res.end(data);
  }

  onPicture(serial) {
    const slug = this.bySerial.get(serial);
    if (!slug) return;
    const st = this.states['camera.' + slug];
    if (st) this.setState(st.entity_id, st.state, Object.assign({}, st.attributes, { last_picture: new Date().toISOString() }));
  }

  updateDevMode() {
    const h = this.devmode.hours;
    this.setState(DEVMODE_ENTITY, h === null ? 'unavailable' : h, {
      friendly_name: 'LG webOS dev mode remaining', unit_of_measurement: 'h', device_class: 'duration',
      last_renew: this.devmode.lastRenew
    });
  }

  registry() {
    return Object.keys(this.states).map(id => {
      const slug = id.indexOf('camera.') === 0 ? id.slice(7)
        : Array.from(this.cams.keys()).sort((a, b) => b.length - a.length).find(s => id.indexOf('binary_sensor.' + s + '_') === 0);
      const cam = slug && this.cams.get(slug);
      return { entity_id: id, platform: 'eufy_tv_bridge', device_id: cam ? 'eufy_' + cam.serial : null, disabled_by: null, hidden_by: null };
    });
  }

  broadcast(eventType, data) {
    const event = { event_type: eventType, data, origin: 'LOCAL', time_fired: new Date().toISOString() };
    this.clients.forEach(c => {
      const id = c.subs[eventType];
      if (id !== undefined && c.ws.readyState === 1) c.ws.send(JSON.stringify({ id, type: 'event', event }));
    });
  }

  // --------------------------------------------------------------- http
  authorized(url, req) {
    return safeEqual(url.searchParams.get('token'), this.cfg.token) ||
      safeEqual((req.headers.authorization || '').replace(/^Bearer\s+/i, ''), this.cfg.token);
  }

  isLocal(req) {
    const a = req.socket.remoteAddress || '';
    return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
  }

  camFromPath(p, prefix) {
    if (p.indexOf(prefix) !== 0) return null;
    const slug = decodeURIComponent(p.slice(prefix.length)).replace(/^camera\./, '');
    const cam = this.cams.get(slug);
    return cam ? { slug, cam } : null;
  }

  handle(req, res) {
    const url = new URL(req.url, 'http://bridge');
    const p = url.pathname;
    const send = (code, body, type) => {
      res.writeHead(code, { 'Content-Type': type || 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(body);
    };

    if (p === '/api/' || p === '/api') return send(200, JSON.stringify({ message: 'API running.' }), 'application/json');
    if (p === '/bridge/info') {
      return send(200, JSON.stringify({
        bridge: true, name: 'eufy TV bridge', version: pkg.version,
        eufy: (this.source.statusInfo || {}).state || 'connecting', cameras: this.cams.size
      }), 'application/json');
    }

    if (p === '/' || p.indexOf('/admin/') === 0) {
      if (!this.isLocal(req) && !this.authorized(url, req)) return send(403, 'Open this page on the Mac running the bridge, or add ?token=...');
      if (req.method === 'POST' && (p === '/admin/code' || p === '/admin/captcha')) return this.adminSubmit(req, res, p);
      return send(200, this.statusPage(url), 'text/html; charset=utf-8');
    }

    if (this.fake && p === '/fake/stats') {
      return send(200, JSON.stringify({ starts: this.source.starts, stops: this.source.stops, live: this.live.active() }), 'application/json');
    }
    if (this.fake && p === '/fake/event') {
      const hit = this.cams.get(url.searchParams.get('camera') || '');
      const ok = hit && this.source.trigger(hit.serial, url.searchParams.get('kind') || 'motion');
      return send(ok ? 200 : 404, ok ? 'ok\n' : 'unknown camera\n');
    }

    if (!this.authorized(url, req)) return send(401, 'Unauthorized');

    let hit = this.camFromPath(p, '/api/camera_proxy/');
    if (hit) {
      const pic = this.source.picture(hit.cam.serial);
      if (!pic) return send(404, 'No picture yet');
      res.writeHead(200, { 'Content-Type': pic.mime, 'Cache-Control': 'no-store', 'Content-Length': pic.data.length });
      return res.end(pic.data);
    }

    hit = this.camFromPath(p, '/api/camera_proxy_stream/');
    if (hit) {
      if (!hit.cam.online) return send(503, 'Camera offline');
      let started = false;
      this.live.openViewer(hit.cam.serial, 'mjpeg', chunk => {
        if (!started) {
          started = true;
          res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace; boundary=frame', 'Cache-Control': 'no-store', Connection: 'close' });
        }
        res.write(chunk);
      }, () => { if (!started) send(502, 'Stream ended'); else res.end(); }).then(v => {
        req.on('close', v.close);
      }, err => {
        this.log.warn('[live] ' + hit.cam.name + ': no MJPEG for the TV (' + err.message + ')');
        send(502, 'Cannot start stream: ' + err.message);
      });
      return;
    }

    if (p === '/api/cameras') return send(200, JSON.stringify(this.cameraList()), 'application/json');
    if (p === '/api/states') return send(200, JSON.stringify(Object.values(this.states)), 'application/json');
    if (p === '/api/events') return this.serveEvents(url, req, res, send);
    if (p.indexOf('/api/hls/') === 0) return this.serveHls(p, url, res, send);

    // The TV app reports its video problems here, so they show in this log.
    if (p === '/api/app_log' && req.method === 'POST') {
      let body = '';
      req.on('data', d => { body += d; if (body.length > 4000) req.destroy(); });
      req.on('end', () => {
        const line = String(body).replace(/[\r\n]+/g, ' ').replace(/[^\x20-\x7e]/g, '').slice(0, 400);
        if (line) this.log.info('[app] ' + line);
        send(204, '');
      });
      return;
    }

    send(404, 'Not found');
  }

  adminSubmit(req, res, p) {
    let body = '';
    req.on('data', d => { body += d; if (body.length > 10000) req.destroy(); });
    req.on('end', () => {
      const code = new URLSearchParams(body).get('code') || '';
      const fn = p === '/admin/code' ? this.source.submitCode(code) : this.source.submitCaptcha(code);
      Promise.resolve(fn).catch(err => this.log.warn('[eufy] login: ' + err.message));
      res.writeHead(303, { Location: '/' });
      res.end();
    });
  }

  statusPage() {
    const st = this.source.statusInfo || { state: 'connecting' };
    const cams = Array.from(this.cams.entries());
    const live = this.live.active();
    const dm = this.devmode && this.devmode.enabled()
      ? (this.devmode.hours === null ? 'checking…' : this.devmode.hours + ' hours left') +
        (this.devmode.lastRenew ? ' · last renewal ' + (this.devmode.lastRenew.ok ? 'OK' : 'FAILED') + ' ' + esc(this.devmode.lastRenew.time) : '')
      : 'not set up (run <code>npm run setup</code> in the bridge folder)';
    let login = '';
    if (st.state === 'tfa') {
      login = '<form method="post" action="/admin/code"><p>' + esc(st.message) + '. Enter it:</p>' +
        '<input name="code" autofocus autocomplete="one-time-code"> <button>Send</button></form>';
    } else if (st.state === 'captcha') {
      login = '<form method="post" action="/admin/captcha"><p>Type the characters in the picture:</p>' +
        '<img src="' + esc(st.captcha) + '" alt="captcha"><br><input name="code" autofocus> <button>Send</button></form>';
    }
    return '<!DOCTYPE html><html><head><meta charset="utf-8"><title>eufy TV bridge</title>' +
      (st.state === 'connected' ? '<meta http-equiv="refresh" content="15">' : '') +
      '<style>body{font:16px -apple-system,Helvetica,sans-serif;max-width:760px;margin:40px auto;padding:0 20px;color:#1d2530}' +
      'h1{font-size:26px}code{background:#eef1f5;padding:2px 6px;border-radius:4px}table{border-collapse:collapse;width:100%}' +
      'td,th{text-align:left;padding:8px;border-bottom:1px solid #e3e7ec}.ok{color:#18864b}.bad{color:#c62828}' +
      'form{background:#fff6e0;padding:16px;border-radius:8px}input{font-size:18px;padding:6px}</style></head><body>' +
      '<h1>eufy TV bridge</h1>' +
      '<p>eufy: <b class="' + (st.state === 'connected' ? 'ok' : 'bad') + '">' + esc(st.state) + '</b>' + (st.message && st.state !== 'tfa' ? ' — ' + esc(st.message) : '') + '</p>' +
      login +
      '<h2>Cameras</h2><table><tr><th>Name</th><th>Model</th><th>Status</th><th>Picture</th></tr>' +
      cams.map(([slug, c]) => '<tr><td>' + esc(c.name) + '<br><small><code>camera.' + esc(slug) + '</code></small></td><td>' + esc(c.model) + '</td><td class="' + (c.online ? 'ok' : 'bad') + '">' +
        (c.online ? 'online' : 'offline') + (live.some(l => l.serial === c.serial) ? ' · streaming' : '') + '</td><td>' +
        (this.source.picture(c.serial) ? 'yes' : 'not yet') + '</td></tr>').join('') +
      (cams.length ? '' : '<tr><td colspan="4">None yet</td></tr>') + '</table>' +
      '<h2>TV connection</h2><p>In the app on the TV choose <b>eufy bridge</b>, or run <code>npm run setup</code> at the repo root to send these automatically.</p>' +
      '<p>Bridge port: <code>' + this.cfg.port + '</code> · Token: <code>' + esc(this.cfg.token) + '</code></p>' +
      '<h2>Developer Mode renewal</h2><p>' + dm + '</p>' +
      '</body></html>';
  }

  // ------------------------------------------------------------------ ws
  onHaSocket(ws) {
    const client = { ws, subs: {}, authed: false };
    ws.send(JSON.stringify({ type: 'auth_required', ha_version: 'eufy-tv-bridge-' + pkg.version }));
    ws.on('message', raw => {
      let msg;
      try { msg = JSON.parse(raw); } catch (e) { return; }
      if (!client.authed) {
        if (msg.type === 'auth' && safeEqual(msg.access_token, this.cfg.token)) {
          client.authed = true;
          this.clients.add(client);
          ws.send(JSON.stringify({ type: 'auth_ok', ha_version: 'eufy-tv-bridge-' + pkg.version }));
        } else {
          ws.send(JSON.stringify({ type: 'auth_invalid', message: 'Invalid bridge token' }));
          ws.close();
        }
        return;
      }
      const ok = result => ws.send(JSON.stringify({ id: msg.id, type: 'result', success: true, result }));
      const fail = (code, message) => ws.send(JSON.stringify({ id: msg.id, type: 'result', success: false, error: { code, message } }));
      switch (msg.type) {
        case 'ping': return ws.send(JSON.stringify({ id: msg.id, type: 'pong' }));
        case 'get_states': return ok(Object.values(this.states));
        case 'config/entity_registry/list': return ok(this.registry());
        case 'subscribe_events': client.subs[msg.event_type || '*'] = msg.id; return ok(null);
        case 'unsubscribe_events':
          Object.keys(client.subs).forEach(k => { if (client.subs[k] === msg.subscription) delete client.subs[k]; });
          return ok(null);
        case 'call_service': return ok({ context: {} }); // streams start on demand; nothing to do
        case 'camera/stream': return fail('start_stream_failed', 'Use the MSE stream (/api/ws)');
        default: return fail('unknown_command', 'Unknown command ' + msg.type);
      }
    });
    ws.on('close', () => this.clients.delete(client));
  }

  onMseSocket(ws, url) {
    const slug = (url.searchParams.get('src') || '').replace(/^camera\./, '');
    const cam = this.cams.get(slug);
    const error = m => { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'error', value: m })); };
    let viewer = null;
    ws.on('message', raw => {
      let msg;
      try { msg = JSON.parse(raw); } catch (e) { return; }
      if (msg.type === 'webrtc/offer') return error('WebRTC is not supported by the bridge; use MSE');
      if (msg.type !== 'mse' || viewer) return;
      if (!cam) return error('unknown camera ' + slug);
      if (!cam.online) return error('camera is offline');
      let sentType = false;
      let pendingMime = null;
      viewer = this.live.openViewer(cam.serial, 'mse', chunk => {
        if (ws.readyState !== 1) return;
        if (!sentType && pendingMime) { ws.send(JSON.stringify({ type: 'mse', value: pendingMime })); sentType = true; }
        if (!sentType) return;
        if (ws.bufferedAmount > 8 * 1024 * 1024) return; // TV can't keep up: drop rather than lag
        ws.send(chunk);
      }, () => { try { ws.close(); } catch (e) { /* ignore */ } });
      viewer.then(v => {
        pendingMime = v.mime;
        if (ws.readyState !== 1) v.close();
        ws.on('close', v.close);
      }, err => {
        this.log.warn('[live] ' + cam.name + ': no video for the TV (' + err.message + ')');
        error(err.message); ws.close();
      });
    });
  }

  // --------------------------------------------------------------- start
  listen() {
    const server = this.server = http.createServer((req, res) => {
      try { this.handle(req, res); } catch (e) {
        this.log.error(e);
        if (!res.headersSent) { res.writeHead(500); res.end('Error'); }
      }
    });
    const wssHa = new WebSocketServer({ noServer: true });
    const wssMse = new WebSocketServer({ noServer: true });
    server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url, 'http://bridge');
      if (url.pathname === '/api/websocket') {
        wssHa.handleUpgrade(req, socket, head, ws => this.onHaSocket(ws));
      } else if (url.pathname === '/api/ws' && this.authorized(url, req)) {
        wssMse.handleUpgrade(req, socket, head, ws => this.onMseSocket(ws, url));
      } else {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
      }
    });
    if (this.devmode && this.devmode.enabled()) this.updateDevMode();
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.cfg.port, () => resolve(server.address().port));
    });
  }

  close() {
    this.hls.closeAll();
    this.pollers.forEach(p => p.answer());
    this.live.stopAll();
    if (this.server) this.server.close();
  }
}

module.exports = { BridgeServer, slugify };
