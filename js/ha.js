/*
 * Minimal Home Assistant WebSocket API client.
 *
 * Everything goes over the WebSocket API on purpose: a webOS app is served
 * from file://, and HA's REST API would need `http: cors_allowed_origins`
 * to accept that origin. WebSockets are not subject to CORS.
 *
 * Written without async/await, optional chaining or object spread so it
 * runs on older webOS (Chromium 53+).
 */
(function (global) {
  'use strict';

  function HAClient(baseUrl, token, label) {
    this.baseUrl = String(baseUrl || '').replace(/\/+$/, '');
    this.token = token;
    this.label = label || 'Home Assistant';
    this.ws = null;
    this.nextId = 1;
    this.pending = {};        // id -> {resolve, reject}
    this.subscriptions = {};  // id -> callback
    this.listeners = {};      // 'open' | 'close' | 'error' -> [fn]
    this.connected = false;
    this.closedByUser = false;
    this.retryDelay = 2000;
    this.pingTimer = null;
    this.lastPong = 0;
  }

  HAClient.prototype.wsUrl = function () {
    return this.baseUrl.replace(/^http/i, 'ws') + '/api/websocket';
  };

  HAClient.prototype.on = function (name, fn) {
    (this.listeners[name] = this.listeners[name] || []).push(fn);
  };

  HAClient.prototype.emit = function (name, arg) {
    (this.listeners[name] || []).forEach(function (fn) {
      try { fn(arg); } catch (e) { console.error(e); }
    });
  };

  /** Connect and authenticate. Resolves once `auth_ok` arrives. */
  HAClient.prototype.connect = function () {
    var self = this;
    self.closedByUser = false;
    return new Promise(function (resolve, reject) {
      var settled = false;
      var ws;
      try {
        ws = new WebSocket(self.wsUrl());
      } catch (e) {
        reject(e);
        return;
      }
      self.ws = ws;

      ws.onmessage = function (ev) {
        var msg;
        try { msg = JSON.parse(ev.data); } catch (e) { return; }
        // HA may batch messages into an array (coalesce_messages feature).
        var list = Array.isArray(msg) ? msg : [msg];
        list.forEach(function (m) {
          if (m.type === 'auth_required') {
            ws.send(JSON.stringify({ type: 'auth', access_token: self.token }));
          } else if (m.type === 'auth_ok') {
            self.connected = true;
            self.retryDelay = 2000;
            self.startPing();
            if (!settled) { settled = true; resolve(m); }
            self.emit('open', m);
          } else if (m.type === 'auth_invalid') {
            self.closedByUser = true; // do not retry with a bad token
            if (!settled) { settled = true; reject(new Error('Authentication failed: ' + (m.message || 'invalid token'))); }
            ws.close();
          } else {
            self.handleMessage(m);
          }
        });
      };

      ws.onerror = function () {
        if (!settled) { settled = true; reject(new Error('Cannot reach ' + self.label + ' at ' + self.baseUrl)); }
        self.emit('error');
      };

      ws.onclose = function () {
        var wasConnected = self.connected;
        self.connected = false;
        self.stopPing();
        Object.keys(self.pending).forEach(function (id) {
          self.pending[id].reject(new Error('Connection closed'));
        });
        self.pending = {};
        self.subscriptions = {};
        if (!settled) { settled = true; reject(new Error('Connection closed')); }
        self.emit('close', { wasConnected: wasConnected });
        if (!self.closedByUser) self.scheduleReconnect();
      };
    });
  };

  HAClient.prototype.scheduleReconnect = function () {
    var self = this;
    var delay = self.retryDelay;
    self.retryDelay = Math.min(self.retryDelay * 2, 30000);
    setTimeout(function () {
      if (self.closedByUser || self.connected) return;
      self.connect().catch(function () { /* onclose schedules the next retry */ });
    }, delay);
  };

  HAClient.prototype.close = function () {
    this.closedByUser = true;
    this.stopPing();
    if (this.ws) this.ws.close();
  };

  HAClient.prototype.startPing = function () {
    var self = this;
    self.stopPing();
    self.lastPong = Date.now();
    self.pingTimer = setInterval(function () {
      if (Date.now() - self.lastPong > 60000) {
        // Socket is silently dead (common after the TV wakes from standby).
        if (self.ws) self.ws.close();
        return;
      }
      self.send({ type: 'ping' }).then(function () {
        self.lastPong = Date.now();
      }, function () {});
    }, 20000);
  };

  HAClient.prototype.stopPing = function () {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
  };

  HAClient.prototype.handleMessage = function (m) {
    if (m.type === 'event' && this.subscriptions[m.id]) {
      this.subscriptions[m.id](m.event);
      return;
    }
    var p = this.pending[m.id];
    if (!p) return;
    delete this.pending[m.id];
    if (m.type === 'pong') {
      p.resolve();
    } else if (m.success === false) {
      p.reject(new Error((m.error && m.error.message) || 'Request failed'));
    } else {
      p.resolve(m.result);
    }
  };

  /** Send a command; resolves with its `result`. */
  HAClient.prototype.send = function (payload) {
    var self = this;
    if (!self.ws || self.ws.readyState !== 1) {
      return Promise.reject(new Error('Not connected'));
    }
    var id = self.nextId++;
    var msg = Object.assign({ id: id }, payload);
    return new Promise(function (resolve, reject) {
      self.pending[id] = { resolve: resolve, reject: reject };
      self.ws.send(JSON.stringify(msg));
    });
  };

  /** Subscribe; `callback` receives each event. Resolves with an unsubscribe fn. */
  HAClient.prototype.subscribe = function (payload, callback) {
    var self = this;
    var id = self.nextId; // send() will use this id
    self.subscriptions[id] = callback;
    return self.send(payload).then(function () {
      return function unsubscribe() {
        delete self.subscriptions[id];
        return self.send({ type: 'unsubscribe_events', subscription: id }).catch(function () {});
      };
    }, function (err) {
      delete self.subscriptions[id];
      throw err;
    });
  };

  HAClient.prototype.getStates = function () {
    return this.send({ type: 'get_states' });
  };

  HAClient.prototype.getEntityRegistry = function () {
    // Requires an admin user's token; callers should tolerate failure.
    return this.send({ type: 'config/entity_registry/list' });
  };

  HAClient.prototype.subscribeEvents = function (eventType, callback) {
    return this.subscribe({ type: 'subscribe_events', event_type: eventType }, callback);
  };

  HAClient.prototype.callService = function (domain, service, data, target) {
    var payload = { type: 'call_service', domain: domain, service: service };
    if (data) payload.service_data = data;
    if (target) payload.target = target;
    return this.send(payload);
  };

  /** Ask HA's stream component for an HLS playlist. Resolves with an absolute URL. */
  HAClient.prototype.getHlsUrl = function (entityId) {
    var self = this;
    return self.send({ type: 'camera/stream', entity_id: entityId, format: 'hls' }).then(function (r) {
      return self.absolute(r.url);
    });
  };

  HAClient.prototype.absolute = function (path) {
    if (/^https?:\/\//i.test(path)) return path;
    return this.baseUrl + path;
  };

  /** Still image URL, signed with the entity's rotating access_token. */
  HAClient.prototype.snapshotUrl = function (state) {
    var token = state && state.attributes && state.attributes.access_token;
    return this.baseUrl + '/api/camera_proxy/' + state.entity_id +
      '?token=' + encodeURIComponent(token || '') + '&t=' + Date.now();
  };

  HAClient.prototype.mjpegUrl = function (state) {
    var token = state && state.attributes && state.attributes.access_token;
    return this.baseUrl + '/api/camera_proxy_stream/' + state.entity_id +
      '?token=' + encodeURIComponent(token || '');
  };

  global.HAClient = HAClient;
})(window);
