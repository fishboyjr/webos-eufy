/*
 * Eufy Cam Viewer - webOS app UI.
 * Screens: home (camera grid), viewer (full-screen live), settings.
 * Plus a motion/doorbell pop-up that can appear over any screen.
 */
(function () {
  'use strict';

  var STORAGE_KEY = 'eufyViewer.settings';
  var KEY = {
    LEFT: 37, UP: 38, RIGHT: 39, DOWN: 40, ENTER: 13,
    BACK: 461, ESC: 27, BACKSPACE: 8,
    RED: 403, GREEN: 404, YELLOW: 405, BLUE: 406
  };
  var TRIGGER_RE = /(motion|person|pet|vehicle|crying|sound|ring|doorbell|press|package|loitering)/;

  var $ = function (id) { return document.getElementById(id); };

  var app = {
    settings: null,
    ha: null,
    states: {},
    registry: {},       // entity_id -> registry entry
    cameras: [],        // [{ id, name, platform, deviceId }]
    triggers: {},       // trigger entity -> camera entity
    screen: 'home',
    gridPlayers: {},    // camera id -> player
    viewerIndex: -1,
    viewer: null,       // LivePlayer
    viewerMuted: false,  // full screen plays the camera's sound; OK mutes
    popup: null,        // { camId, player, timer, ends }
    lastFocus: {}
  };

  // ------------------------------------------------------------ settings
  function loadSettings() {
    var defaults = window.EUFY_VIEWER_DEFAULTS || {};
    var saved = {};
    try { saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') || {}; } catch (e) {}
    return Object.assign({}, defaults, saved);
  }

  function saveSettings(changes) {
    var saved = {};
    try { saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') || {}; } catch (e) {}
    Object.assign(saved, changes);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(saved));
    app.settings = loadSettings();
  }

  function isBridge() { return app.settings.backend === 'bridge'; }
  function serverName() { return isBridge() ? 'the eufy bridge' : 'Home Assistant'; }

  /** "MSE · SOUND" / "MSE · MUTED" in the full-screen corner. */
  function soundLabel() {
    var p = app.viewer;
    if (!p || !p.method) return;
    $('viewer-method').textContent = p.method.toUpperCase() +
      (p.hasAudio() ? (app.viewerMuted ? ' · MUTED' : ' · SOUND') : '');
  }

  /** Write a line to the bridge's log, so video problems on the TV show there. */
  function bridgeLog(text) {
    if (!isBridge() || !app.settings.haUrl) return;
    try {
      var x = new XMLHttpRequest();
      x.open('POST', app.settings.haUrl + '/api/app_log?token=' + encodeURIComponent(app.settings.haToken || ''));
      x.setRequestHeader('Content-Type', 'text/plain');
      x.send(String(text));
    } catch (e) { /* ignore */ }
  }

  function camOpts(id) {
    return (app.settings.cameraOptions || {})[id] || {};
  }

  // ---------------------------------------------------------- connection
  function setConn(state, label) {
    var el = $('conn');
    el.className = 'conn ' + state;
    el.querySelector('.label').textContent = label;
  }

  function connect() {
    if (app.ha) { app.ha.close(); app.ha = null; }
    stopGrid();
    var s = app.settings;
    if (!s.haUrl || !s.haToken) {
      setConn('off', 'Not configured');
      showEmpty('Welcome', isBridge()
        ? 'Enter the eufy bridge address and token (run npm run setup on the Mac to send them automatically).'
        : 'Enter your Home Assistant address and a long-lived access token to get started.');
      showScreen('settings');
      return Promise.resolve();
    }
    setConn('busy', 'Connecting…');
    var ha = app.ha = new window.HAClient(s.haUrl, s.haToken, isBridge() ? 'the eufy bridge' : 'Home Assistant');

    ha.on('open', function () {
      setConn('ok', hostOf(s.haUrl));
      // Fires on every (re)connect, so data and subscriptions are rebuilt.
      loadEverything();
    });
    ha.on('close', function (info) {
      if (app.ha !== ha) return;
      setConn(ha.closedByUser ? 'off' : 'busy', ha.closedByUser ? 'Disconnected' : 'Reconnecting…');
      if (info && info.wasConnected) toast('Lost connection to ' + serverName());
    });

    return ha.connect().catch(function (err) {
      if (app.ha !== ha) return;
      setConn('err', 'Error');
      showEmpty('Cannot connect', err.message + '. Check the address and token in Settings.');
      if (ha.closedByUser) showScreen('settings', err.message);
    });
  }

  function hostOf(url) {
    var m = /^\w+:\/\/([^\/]+)/.exec(url || '');
    return m ? m[1] : url;
  }

  function loadEverything() {
    var ha = app.ha;
    return Promise.all([
      ha.getStates(),
      ha.getEntityRegistry().catch(function () { return []; })
    ]).then(function (res) {
      if (app.ha !== ha) return;
      app.states = {};
      res[0].forEach(function (st) { app.states[st.entity_id] = st; });
      app.registry = {};
      (res[1] || []).forEach(function (r) { app.registry[r.entity_id] = r; });
      buildCameras();
      buildTriggers();
      renderGrid();
      updateDevMode();
      return Promise.all([
        ha.subscribeEvents('state_changed', onStateChanged),
        ha.subscribeEvents(app.settings.popupEventType || 'eufy_viewer_show', onShowEvent)
      ]);
    }).then(function () {
      handleLaunchParams(app.pendingLaunch);
      app.pendingLaunch = null;
    }).catch(function (err) {
      console.error(err);
      toast('Could not load cameras: ' + err.message);
    });
  }

  // --------------------------------------------------- cameras & triggers
  function buildCameras() {
    var s = app.settings;
    var ids = Object.keys(app.states).filter(function (id) { return id.indexOf('camera.') === 0; });
    if (s.cameras && s.cameras.length) {
      ids = s.cameras.filter(function (id) { return app.states[id]; });
    } else {
      ids.sort(function (a, b) { return nameOf(a).localeCompare(nameOf(b)); });
    }
    app.cameras = ids.map(function (id) {
      var reg = app.registry[id] || {};
      return { id: id, name: nameOf(id), platform: reg.platform || '', deviceId: reg.device_id || null };
    });
  }

  function nameOf(id) {
    var o = camOpts(id);
    var st = app.states[id];
    return o.name || (st && st.attributes && st.attributes.friendly_name) || id.replace(/^camera\./, '');
  }

  function objectId(id) { return id.split('.')[1] || id; }

  function buildTriggers() {
    var manual = app.settings.popupTriggers || {};
    var t = {};
    if (Object.keys(manual).length) {
      Object.keys(manual).forEach(function (k) { t[k] = manual[k]; });
      app.triggers = t;
      return;
    }
    var byDevice = {};
    app.cameras.forEach(function (c) { if (c.deviceId) byDevice[c.deviceId] = c.id; });

    Object.keys(app.states).forEach(function (id) {
      var domain = id.split('.')[0];
      if (domain !== 'binary_sensor' && domain !== 'event') return;
      var st = app.states[id];
      var dc = (st.attributes && st.attributes.device_class) || '';
      var interesting = TRIGGER_RE.test(id) || dc === 'motion' || dc === 'occupancy' || dc === 'doorbell';
      if (!interesting) return;
      var reg = app.registry[id];
      var cam = reg && reg.device_id && byDevice[reg.device_id];
      if (!cam) {
        // No registry (non-admin token) or no device: match by name prefix,
        // e.g. binary_sensor.front_door_motion_detected -> camera.front_door
        var oid = objectId(id);
        var best = '';
        app.cameras.forEach(function (c) {
          var coid = objectId(c.id);
          if (oid.indexOf(coid + '_') === 0 && coid.length > best.length) { best = coid; cam = c.id; }
        });
      }
      if (cam) t[id] = cam;
    });
    app.triggers = t;
  }

  function reasonFor(triggerId) {
    if (/ring|doorbell|press/.test(triggerId)) return 'Doorbell';
    if (/person/.test(triggerId)) return 'Person';
    if (/pet/.test(triggerId)) return 'Pet';
    if (/vehicle/.test(triggerId)) return 'Vehicle';
    if (/crying|sound/.test(triggerId)) return 'Sound';
    if (/package/.test(triggerId)) return 'Package';
    if (/loitering/.test(triggerId)) return 'Loitering';
    return 'Motion';
  }

  function cameraIndex(id) {
    for (var i = 0; i < app.cameras.length; i++) if (app.cameras[i].id === id) return i;
    return -1;
  }

  // -------------------------------------------------------------- events
  function onStateChanged(ev) {
    var d = ev.data || {};
    var id = d.entity_id;
    var ns = d.new_state;
    var os = d.old_state;
    if (ns) app.states[id] = ns; else delete app.states[id];

    if (id === app.settings.devModeSensor) { updateDevMode(); return; }

    if (id.indexOf('camera.') === 0) {
      var tile = document.querySelector('.tile[data-id="' + id + '"]');
      if (tile) tile.classList.toggle('offline', !ns || ns.state === 'unavailable');
      if (cameraIndex(id) === -1 && ns && !(app.settings.cameras || []).length) {
        buildCameras(); buildTriggers(); renderGrid();
      }
      return;
    }

    var cam = app.triggers[id];
    if (!cam || !ns || !app.settings.popupEnabled || app.settings.popupEnabled === 'false') return;
    var fired;
    if (id.indexOf('event.') === 0) {
      fired = os && ns.state !== os.state && ns.state !== 'unavailable' && ns.state !== 'unknown';
    } else {
      fired = ns.state === 'on' && (!os || os.state !== 'on');
    }
    if (!fired) return;
    flagTile(cam, reasonFor(id));
    showPopup(cam, reasonFor(id));
  }

  function onShowEvent(ev) {
    var d = ev.data || {};
    var cam = d.entity_id || d.camera;
    if (!cam || !app.states[cam]) return;
    if (d.fullscreen) { openViewer(cameraIndex(cam)); return; }
    showPopup(cam, d.reason || d.message || 'Alert', d.seconds);
  }

  function flagTile(cam, reason) {
    var tile = document.querySelector('.tile[data-id="' + cam + '"]');
    if (!tile) return;
    tile.querySelector('.badge').textContent = reason || 'Motion';
    tile.classList.remove('flag');
    void tile.offsetWidth; // restart animation
    tile.classList.add('flag');
  }

  // ---------------------------------------------------------------- grid
  function showEmpty(title, text) {
    $('empty-title').textContent = title;
    $('empty-text').textContent = text;
    $('empty').classList.remove('hidden');
    $('grid').innerHTML = '';
  }

  function gridColumns(n) {
    var c = parseInt(app.settings.gridColumns, 10);
    if (c > 0) return c;
    if (n <= 1) return 1;
    if (n <= 4) return 2;
    if (n <= 9) return 3;
    return 4;
  }

  function renderGrid() {
    stopGrid();
    var grid = $('grid');
    grid.innerHTML = '';
    if (!app.cameras.length) {
      showEmpty('No cameras found', isBridge()
        ? 'The eufy bridge has no cameras yet. Open its status page on the Mac (http://localhost:8124) to check the eufy login.'
        : 'Home Assistant has no camera entities. Set up the eufy_security integration (or go2rtc) first.');
      return;
    }
    $('empty').classList.add('hidden');
    var cols = gridColumns(app.cameras.length);
    var rows = Math.ceil(app.cameras.length / cols);
    grid.style.gridTemplateColumns = 'repeat(' + cols + ', 1fr)';
    grid.className = 'grid' + (rows <= cols ? ' fit' : '');
    grid.style.gridTemplateRows = rows <= cols ? 'repeat(' + rows + ', 1fr)' : '';

    app.cameras.forEach(function (c, i) {
      var tile = document.createElement('div');
      tile.className = 'tile focusable';
      tile.tabIndex = 0;
      tile.setAttribute('data-id', c.id);
      tile.setAttribute('data-index', i);
      var st = app.states[c.id];
      if (!st || st.state === 'unavailable') tile.classList.add('offline');
      tile.innerHTML =
        '<div class="tile-media"></div>' +
        '<div class="tile-label">' +
          (i < 9 ? '<span class="num">' + (i + 1) + '</span>' : '') +
          '<span class="name"></span>' +
          '<span class="badge">Motion</span>' +
        '</div>' +
        '<div class="tile-offline">Offline</div>';
      tile.querySelector('.name').textContent = c.name;
      tile.addEventListener('click', function () { openViewer(i); });
      grid.appendChild(tile);
    });
    startGrid();
    if (app.screen === 'home') focusFirst($('home'), app.lastFocus.home);
  }

  function startGrid() {
    var live = app.settings.gridMode === 'live';
    app.cameras.forEach(function (c) {
      if (app.gridPlayers[c.id]) return;
      var tile = document.querySelector('.tile[data-id="' + c.id + '"]');
      if (!tile) return;
      var media = tile.querySelector('.tile-media');
      var opts = {
        ha: app.ha,
        getState: function () { return app.states[c.id]; },
        interval: app.settings.gridRefreshSeconds || 5,
        firstFrameTimeout: isBridge() ? 35000 : 0,
        onFrame: function () { tile.classList.remove('err'); },
        onFrameError: function () { tile.classList.add('err'); }
      };
      // A HomeBase streams one of its cameras at a time, so its cameras
      // show snapshots here even with live tiles on.
      var st = app.states[c.id];
      var shared = isBridge() && st && st.attributes && st.attributes.homebase;
      var P = live && !shared ? window.Players.types.mjpeg : window.Players.SnapshotPlayer;
      var p = new P(media, opts);
      app.gridPlayers[c.id] = p;
      p.start().then(function () { tile.classList.remove('err'); }, function (err) {
        tile.classList.add('err');
        if (P !== window.Players.SnapshotPlayer && err && err.message !== 'stopped') bridgeLog('grid tile ' + c.name + ': mjpeg failed: ' + err.message);
      });
    });
  }

  function stopGrid() {
    Object.keys(app.gridPlayers).forEach(function (id) { app.gridPlayers[id].stop(); });
    app.gridPlayers = {};
  }

  // -------------------------------------------------------------- viewer
  function startService(cam, which) {
    var svc = which === 'start'
      ? (camOpts(cam.id).start !== undefined ? camOpts(cam.id).start : app.settings.startService)
      : (camOpts(cam.id).stop !== undefined ? camOpts(cam.id).stop : app.settings.stopService);
    var explicit = camOpts(cam.id)[which] !== undefined;
    if (!svc || (!explicit && cam.platform !== 'eufy_security')) return Promise.resolve(false);
    var parts = svc.split('.');
    return app.ha.callService(parts[0], parts[1], null, { entity_id: cam.id })
      .then(function () { return true; }, function (err) {
        console.warn('[service] ' + svc + ': ' + err.message);
        return false;
      });
  }

  function openViewer(index) {
    if (index < 0 || index >= app.cameras.length || !app.ha) return;
    hidePopup();
    closeViewerStream();
    app.viewerIndex = index;
    var cam = app.cameras[index];
    stopGrid(); // free the TV's decoders and bandwidth for the live stream
    showScreen('viewer');
    $('viewer-name').textContent = cam.name;
    $('viewer-method').textContent = '';
    viewerMsg('Connecting…');
    flashOverlay();

    var stage = $('viewer-stage');
    stage.innerHTML = '';
    var s = app.settings;
    var bridge = isBridge();
    var player = app.viewer = new window.Players.LivePlayer(stage, {
      // The bridge serves MSE (fMP4) and MJPEG itself, at its own address.
      order: (s.streamOrder || []).filter(function (m) { return !bridge || (m !== 'webrtc' && m !== 'hls'); }),
      ha: app.ha,
      entityId: cam.id,
      getState: function () { return app.states[cam.id]; },
      go2rtcUrl: bridge ? s.haUrl : s.go2rtcUrl,
      go2rtcToken: bridge ? s.haToken : '',
      firstFrameTimeout: bridge ? 35000 : 0,
      onFail: function (method, msg) { bridgeLog('full screen ' + cam.name + ': ' + method + ' failed: ' + msg); },
      src: camOpts(cam.id).go2rtc || objectId(cam.id),
      interval: 1,
      onStatus: function (status, method) {
        if (app.viewer !== player) return;
        $('viewer-method').textContent = method.toUpperCase();
        var st = app.states[cam.id];
        var offline = !st || st.state === 'unavailable';
        if (status === 'connecting') viewerMsg('Connecting via ' + method.toUpperCase() + '…');
        else viewerMsg(offline && method === 'snapshot' ? 'Camera offline · showing the last picture' : '');
      }
    });

    startService(cam, 'start').then(function (started) {
      if (app.viewer !== player) return null;
      // eufy's P2P stream needs a moment before HA can serve it.
      return started ? delay(1500) : null;
    }).then(function () {
      if (app.viewer !== player) return null;
      return player.start();
    }).then(function () {
      if (app.viewer === player) { player.setMuted(app.viewerMuted); soundLabel(); }
    }, function (err) {
      if (app.viewer !== player || err.message === 'stopped') return;
      viewerMsg('Stream unavailable\n' + err.message);
      $('viewer-method').textContent = '';
    });
  }

  function closeViewerStream() {
    if (!app.viewer) return;
    app.viewer.stop();
    app.viewer = null;
    var cam = app.cameras[app.viewerIndex];
    if (cam && app.ha && app.ha.connected) startService(cam, 'stop');
  }

  function closeViewer() {
    closeViewerStream();
    $('viewer-stage').innerHTML = '';
    showScreen('home');
    startGrid();
    var tile = document.querySelector('.tile[data-index="' + app.viewerIndex + '"]');
    if (tile) focus(tile);
  }

  function viewerMsg(text) {
    var el = $('viewer-msg');
    el.textContent = text;
    el.style.display = text ? '' : 'none';
  }

  var overlayTimer = null;
  function flashOverlay() {
    var ov = $('viewer-overlay');
    ov.classList.add('show');
    clearTimeout(overlayTimer);
    overlayTimer = setTimeout(function () { ov.classList.remove('show'); }, 4000);
  }

  // --------------------------------------------------------------- popup
  function showPopup(camId, reason, seconds) {
    // Already watching that camera full screen? Nothing to do.
    if (app.screen === 'viewer' && app.cameras[app.viewerIndex] && app.cameras[app.viewerIndex].id === camId) return;
    var s = app.settings;
    var secs = parseInt(seconds || s.popupSeconds, 10) || 30;
    // Same camera already popped up (the bridge both sends the event and
    // relaunches the app on a ring): keep it and restart the countdown.
    if (app.popup && app.popup.camId === camId) {
      if (!app.popup.waiting) app.popup.ends = Date.now() + secs * 1000;
      $('popup-reason').textContent = reason;
      return;
    }
    hidePopup();
    var stage = $('popup-stage');
    stage.innerHTML = '';
    var live = s.popupLive === 'auto' || s.popupLive === undefined
      ? (!isBridge() || reason === 'Doorbell')
      : s.popupLive !== false && s.popupLive !== 'false';
    var opts = { ha: app.ha, getState: function () { return app.states[camId]; }, interval: 1 };
    var player;
    if (live && isBridge()) {
      // Same fMP4 stream as full screen (and shared with it on the bridge);
      // MJPEG and then the event picture if the TV can't play it.
      player = new window.Players.LivePlayer(stage, Object.assign({}, opts, {
        order: ['mse', 'mjpeg', 'snapshot'], entityId: camId,
        go2rtcUrl: s.haUrl, go2rtcToken: s.haToken, src: objectId(camId), firstFrameTimeout: 35000,
        onFail: function (method, msg) {
          bridgeLog('pop-up ' + nameOf(camId) + ': ' + method + ' failed: ' + msg);
          if (app.popup === pop) popupMsg(method.toUpperCase() + ' failed: ' + msg);
        }
      }));
    } else {
      var P = live ? window.Players.types.mjpeg : window.Players.SnapshotPlayer;
      player = new P(stage, opts);
    }
    // Live: the countdown starts once the picture shows (a battery doorbell
    // can take 20 s to send its first frame), waiting at most 45 s for it.
    var pop = app.popup = { camId: camId, player: player, waiting: live, secs: secs,
      opened: Date.now(), ends: Date.now() + (live ? 45 : secs) * 1000 };
    var shown = function () {
      if (app.popup !== pop || !pop.waiting) return;
      pop.waiting = false;
      pop.ends = Date.now() + secs * 1000;
      tick();
      popupMsg('');
      if (live) bridgeLog('pop-up ' + nameOf(camId) + ': video playing after ' + Math.round((Date.now() - pop.opened) / 1000) + ' s');
    };
    if (live) popupMsg('Waiting for the camera…');

    player.start().then(shown, function () {
      if (app.popup !== pop) return;
      // Live not available: fall back to snapshots.
      bridgeLog('pop-up ' + nameOf(camId) + ': no live video, showing the last picture');
      player.stop();
      pop.player = new window.Players.SnapshotPlayer(stage, opts);
      pop.player.start().catch(function () {});
      shown();
    });

    $('popup-name').textContent = nameOf(camId);
    $('popup-reason').textContent = reason;
    $('popup-reason').className = 'pill alert' + (reason === 'Doorbell' ? ' ring' : '');
    $('popup').classList.remove('hidden');

    function tick() {
      var left = Math.max(0, Math.ceil((pop.ends - Date.now()) / 1000));
      $('popup-countdown').textContent = pop.waiting ? 'Connecting…' : left + 's';
      if (left <= 0) {
        if (pop.waiting) bridgeLog('pop-up ' + nameOf(camId) + ': closed after ' + Math.round((Date.now() - pop.opened) / 1000) + ' s without video');
        hidePopup();
      }
    }
    tick();
    pop.timer = setInterval(tick, 500);
  }

  /** A line over the pop-up's picture (cleared with ''). */
  function popupMsg(text) {
    var stage = $('popup-stage');
    var m = stage.querySelector('.popup-msg');
    if (!m) { m = document.createElement('div'); m.className = 'popup-msg'; stage.appendChild(m); }
    m.textContent = text || '';
    m.style.display = text ? '' : 'none';
  }

  function hidePopup() {
    var pop = app.popup;
    if (!pop) return;
    clearInterval(pop.timer);
    pop.player.stop();
    app.popup = null;
    $('popup').classList.add('hidden');
    $('popup').classList.remove('portrait');
    $('popup-stage').style.height = '';
    $('popup-stage').innerHTML = '';
  }

  // ------------------------------------------------------------ settings
  /** Relabel the settings form for the chosen server type. */
  function applyBackendUi() {
    var bridge = $('s-backend').value === 'bridge';
    $('l-haUrl').textContent = bridge ? 'eufy bridge URL' : 'Home Assistant URL';
    $('l-haToken').textContent = bridge ? 'Bridge token' : 'Long-lived access token';
    $('s-haUrl').placeholder = bridge ? 'http://192.168.1.20:8124' : 'http://192.168.1.10:8123';
    $('s-haToken').placeholder = bridge ? 'Shown on the bridge status page' : 'Profile → Security → Long-lived access tokens';
    $('row-go2rtc').classList.toggle('hidden', bridge);
    $('phone-setup').classList.toggle('hidden', bridge);
    $('bridge-setup').classList.toggle('hidden', !bridge);
    if (!bridge) renderSetupQr();
  }

  function fillSettings() {
    var s = app.settings;
    $('s-backend').value = s.backend === 'ha' ? 'ha' : 'bridge';
    applyBackendUi();
    $('s-haUrl').value = s.haUrl || '';
    $('s-haToken').value = s.haToken || '';
    $('s-go2rtcUrl').value = s.go2rtcUrl || '';
    $('s-gridMode').value = s.gridMode || 'snapshot';
    var order = (s.streamOrder || []).join(',');
    var sel = $('s-streamPreset');
    sel.value = order;
    if (sel.value !== order) {
      // Custom order from config.js: keep it as an extra choice.
      var o = document.createElement('option');
      o.value = order; o.textContent = 'Custom (' + order + ')';
      sel.appendChild(o);
      sel.value = order;
    }
    $('s-popupEnabled').value = String(s.popupEnabled !== false && s.popupEnabled !== 'false');
    $('s-popupSeconds').value = s.popupSeconds || 30;
    refreshPickers();
  }

  // ------------------------------------------------------------- pickers
  // The TV's own drop-down list (a <select>) can freeze the app when used
  // with the remote, so each <select> is hidden behind a button: OK or
  // right picks the next choice, left the previous one.
  function makePickers() {
    var sels = $('settings').querySelectorAll('select');
    for (var i = 0; i < sels.length; i++) {
      (function (sel) {
        sel.classList.remove('focusable');
        sel.classList.add('hidden-select');
        sel.tabIndex = -1;
        var b = document.createElement('button');
        b.type = 'button';
        b.className = 'picker focusable';
        b.pickerFor = sel;
        b.addEventListener('click', function () { stepPicker(b, 1); });
        sel.parentNode.insertBefore(b, sel.nextSibling);
      })(sels[i]);
    }
    refreshPickers();
  }

  function stepPicker(b, delta) {
    var sel = b.pickerFor, n = sel.options.length;
    if (!n) return;
    sel.selectedIndex = ((sel.selectedIndex < 0 ? 0 : sel.selectedIndex) + delta + n) % n;
    var ev = document.createEvent('HTMLEvents');
    ev.initEvent('change', true, false);
    sel.dispatchEvent(ev);
    refreshPickers();
  }

  function refreshPickers() {
    var bs = document.querySelectorAll('.picker');
    for (var i = 0; i < bs.length; i++) {
      var o = bs[i].pickerFor.options[bs[i].pickerFor.selectedIndex];
      bs[i].textContent = '\u25C0  ' + (o ? o.textContent : '') + '  \u25B6';
    }
  }

  function normalizeUrl(u) {
    u = String(u || '').trim().replace(/\/+$/, '');
    if (u && !/^https?:\/\//i.test(u)) u = 'http://' + u;
    return u;
  }

  function onSave() {
    var haUrl = normalizeUrl($('s-haUrl').value);
    var token = $('s-haToken').value.trim();
    if (!haUrl || !token) {
      settingsMsg('Home Assistant URL and token are both required.', true);
      return;
    }
    var prev = app.settings;
    saveSettings({
      backend: $('s-backend').value,
      haUrl: haUrl,
      haToken: token,
      go2rtcUrl: normalizeUrl($('s-go2rtcUrl').value),
      gridMode: $('s-gridMode').value,
      streamOrder: $('s-streamPreset').value.split(','),
      popupEnabled: $('s-popupEnabled').value === 'true',
      popupSeconds: Math.max(5, parseInt($('s-popupSeconds').value, 10) || 30)
    });
    settingsMsg('Saved.', false);
    showScreen('home');
    if (prev.haUrl !== haUrl || prev.haToken !== token || prev.backend !== app.settings.backend || !app.ha || !app.ha.connected) {
      connect();
    } else {
      renderGrid();
    }
  }

  function settingsMsg(text, isErr) {
    var el = $('settings-msg');
    el.textContent = text || '';
    el.className = 'msg' + (isErr ? ' err' : '');
  }

  // ------------------------------------------------------------- screens
  function showScreen(name, message) {
    if (app.screen === 'home' && document.activeElement && document.activeElement.classList.contains('tile')) {
      app.lastFocus.home = document.activeElement;
    }
    app.screen = name;
    ['home', 'viewer', 'settings'].forEach(function (n) {
      $(n).classList.toggle('hidden', n !== name);
    });
    document.body.setAttribute('data-screen', name);
    if (name === 'settings') {
      fillSettings();
      settingsMsg(message || '', !!message);
      focus($('s-haUrl'));
    } else if (name === 'home') {
      focusFirst($('home'), app.lastFocus.home);
    }
  }

  // ---------------------------------------------------------- navigation
  function visibleFocusables(scope) {
    var all = scope.querySelectorAll('.focusable');
    var out = [];
    for (var i = 0; i < all.length; i++) {
      if (all[i].offsetParent !== null) out.push(all[i]);
    }
    return out;
  }

  function focus(el) {
    if (!el) return;
    var prev = document.querySelector('.focused');
    if (prev) prev.classList.remove('focused');
    el.classList.add('focused');
    if (el.focus) el.focus();
    if (el.scrollIntoView && el.classList.contains('tile')) {
      el.scrollIntoView({ block: 'nearest' });
    }
  }

  function focusFirst(scope, preferred) {
    if (preferred && scope.contains(preferred) && preferred.offsetParent !== null) { focus(preferred); return; }
    var f = visibleFocusables(scope);
    if (f.length) focus(f[0]);
  }

  /** Move focus to the nearest focusable element in a direction. */
  function moveFocus(scope, dir) {
    var items = visibleFocusables(scope);
    var cur = document.activeElement;
    if (items.indexOf(cur) === -1) { if (items.length) focus(items[0]); return; }
    var r = cur.getBoundingClientRect();
    var cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    var best = null, bestScore = Infinity;
    items.forEach(function (el) {
      if (el === cur) return;
      var b = el.getBoundingClientRect();
      var x = b.left + b.width / 2, y = b.top + b.height / 2;
      var dx = x - cx, dy = y - cy;
      var main, cross;
      if (dir === 'left') { if (b.right > r.left + 1) return; main = -dx; cross = Math.abs(dy); }
      else if (dir === 'right') { if (b.left < r.right - 1) return; main = dx; cross = Math.abs(dy); }
      else if (dir === 'up') { if (b.bottom > r.top + 1) return; main = -dy; cross = Math.abs(dx); }
      else { if (b.top < r.bottom - 1) return; main = dy; cross = Math.abs(dx); }
      var score = main + cross * 2;
      if (score < bestScore) { bestScore = score; best = el; }
    });
    if (best) focus(best);
  }

  function isBack(e) {
    if (e.keyCode === KEY.BACK || e.keyCode === KEY.ESC) return true;
    if (e.keyCode === KEY.BACKSPACE) {
      var t = document.activeElement;
      return !(t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA'));
    }
    return false;
  }

  function dirOf(code) {
    return code === KEY.LEFT ? 'left' : code === KEY.RIGHT ? 'right' :
           code === KEY.UP ? 'up' : code === KEY.DOWN ? 'down' : null;
  }

  function onKey(e) {
    var code = e.keyCode;
    var dir = dirOf(code);
    var handled = true;

    // The pop-up captures OK and Back wherever it shows.
    if (app.popup && (code === KEY.ENTER || isBack(e))) {
      if (code === KEY.ENTER) {
        var idx = cameraIndex(app.popup.camId);
        hidePopup();
        openViewer(idx);
      } else {
        hidePopup();
      }
      e.preventDefault();
      return;
    }

    if (app.screen === 'viewer') {
      flashOverlay();
      if (isBack(e)) closeViewer();
      else if (code === KEY.LEFT) openViewer((app.viewerIndex - 1 + app.cameras.length) % app.cameras.length);
      else if (code === KEY.RIGHT) openViewer((app.viewerIndex + 1) % app.cameras.length);
      else if ((code === KEY.YELLOW || code === KEY.UP || code === KEY.DOWN) && app.viewer) {
        viewerMsg('Switching stream…');
        app.viewer.next().catch(function (err) { if (err.message !== 'stopped') viewerMsg('Stream unavailable\n' + err.message); });
      } else if ((code === KEY.BLUE || code === KEY.ENTER) && app.viewer) {
        app.viewerMuted = !app.viewerMuted;
        toast(app.viewer.setMuted(app.viewerMuted) ? (app.viewerMuted ? 'Sound off' : 'Sound on') : 'No sound from this camera');
        soundLabel();
      } else if (code >= 49 && code <= 57) openViewer(code - 49);
      else handled = false;
    } else if (app.screen === 'settings') {
      var t = document.activeElement;
      var typing = t && t.tagName === 'INPUT';
      if (isBack(e)) {
        if (app.settings.haUrl && app.settings.haToken) showScreen('home');
        else platformBack();
      } else if (t && t.pickerFor && (dir === 'left' || dir === 'right')) {
        stepPicker(t, dir === 'left' ? -1 : 1);
      } else if (dir && !(typing && (dir === 'left' || dir === 'right'))) {
        moveFocus($('settings'), dir);
      } else if (code === KEY.ENTER && t && t.tagName === 'BUTTON') {
        t.click();
      } else handled = false;
    } else { // home
      if (dir) moveFocus($('home'), dir);
      else if (code === KEY.ENTER) {
        var el = document.activeElement;
        if (el && el.classList.contains('tile')) openViewer(parseInt(el.getAttribute('data-index'), 10));
        else if (el && el.click) el.click();
      } else if (code === KEY.RED) showScreen('settings');
      else if (code === KEY.GREEN) { toast('Reloading…'); connect(); }
      else if (code >= 49 && code <= 57) openViewer(code - 49);
      else if (isBack(e)) platformBack();
      else handled = false;
    }
    if (handled) e.preventDefault();
  }

  // Keep the .focused class in sync if the pointer (Magic Remote) is used.
  function onPointerFocus(e) {
    var el = e.target.closest ? e.target.closest('.focusable') : null;
    if (el && el !== document.activeElement) focus(el);
  }

  // --------------------------------------------------------- launch params
  function parseLaunchParams(raw) {
    if (!raw) return null;
    if (typeof raw === 'object') return raw;
    try { return JSON.parse(raw); } catch (e) { return null; }
  }

  /**
   * Settings sent in launch params, by the Home Assistant setup script
   * (webostv.command system.launcher/launch) or `npm run setup`
   * (ares-launch --params). Returns true if settings were saved.
   */
  function takeSetup(setup) {
    if (!setup || typeof setup !== 'object') return false;
    var haUrl = normalizeUrl(setup.haUrl || setup.ha_url);
    var token = String(setup.haToken || setup.token || '').trim();
    if (!haUrl || !token) {
      toast('Setup is missing the URL or token');
      return false;
    }
    var changes = { haUrl: haUrl, haToken: token };
    // The Home Assistant setup script predates the bridge and sends no backend.
    changes.backend = setup.backend === 'bridge' ? 'bridge' : 'ha';
    var g2r = setup.go2rtcUrl !== undefined ? setup.go2rtcUrl : setup.go2rtc_url;
    if (g2r) changes.go2rtcUrl = normalizeUrl(g2r); // blank keeps the current one
    saveSettings(changes);
    toast('Settings received. Connecting to ' + hostOf(haUrl) + '…');
    return true;
  }

  function handleLaunchParams(p) {
    if (!p) return;
    if (p.setup) {
      var setup = p.setup;
      delete p.setup;
      if (takeSetup(setup)) {
        if (p.camera || p.entity_id) app.pendingLaunch = p;
        showScreen('home');
        connect();
        return;
      }
    }
    var cam = p.camera || p.entity_id;
    if (!cam) return;
    if (!app.ha || !app.ha.connected || !app.cameras.length) { app.pendingLaunch = p; return; }
    var idx = cameraIndex(cam);
    if (idx === -1) return;
    if (p.popup) showPopup(cam, p.reason || 'Alert', p.seconds);
    else openViewer(idx);
  }

  // -------------------------------------------------------- dev mode
  /** Banner when the TV's Developer Mode session is about to expire. */
  function updateDevMode() {
    var el = $('devmode');
    var st = app.settings.devModeSensor && app.states[app.settings.devModeSensor];
    var hours = st ? parseFloat(st.state) : NaN;
    var warn = parseFloat(app.settings.devModeWarnHours) || 72;
    if (isNaN(hours) || hours >= warn) { el.classList.add('hidden'); return; }
    el.textContent = hours <= 0
      ? 'Developer Mode expired: renew it in the Developer Mode app'
      : 'Developer Mode expires in ' + (hours < 48 ? Math.round(hours) + ' h' : Math.round(hours / 24) + ' days');
    el.className = 'devmode' + (hours < 24 ? ' bad' : '');
  }

  // ---------------------------------------------------------------- setup QR
  function renderSetupQr() {
    var box = $('setup-qr');
    var side = $('phone-setup');
    var url = app.settings.setupBlueprintUrl;
    if (!url || typeof window.qrcode !== 'function') { side.classList.add('hidden'); return; }
    var link = 'https://my.home-assistant.io/redirect/blueprint_import/?blueprint_url=' + encodeURIComponent(url);
    if (box.getAttribute('data-link') === link) return;
    var qr = window.qrcode(0, 'M');
    qr.addData(link);
    qr.make();
    box.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 0, scalable: true, alt: 'QR code: ' + link });
    box.setAttribute('data-link', link);
  }

  // ---------------------------------------------------------------- misc
  /** BACK on the top screen: hand it to webOS (exit prompt / previous app). */
  function platformBack() {
    if (window.PalmSystem && window.PalmSystem.platformBack) window.PalmSystem.platformBack();
  }

  function delay(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  var toastTimer = null;
  function toast(text) {
    var el = $('toast');
    el.textContent = text;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.add('hidden'); }, 3000);
  }

  function tickClock() {
    var d = new Date();
    var h = d.getHours(), m = d.getMinutes();
    $('clock').textContent = (h < 10 ? '0' : '') + h + ':' + (m < 10 ? '0' : '') + m;
  }

  // ---------------------------------------------------------------- boot
  function init() {
    app.settings = loadSettings();
    tickClock();
    setInterval(tickClock, 15000);

    makePickers();
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('mouseover', onPointerFocus);
    $('s-save').addEventListener('click', onSave);
    $('s-backend').addEventListener('change', applyBackendUi);
    $('s-cancel').addEventListener('click', function () {
      if (app.settings.haUrl && app.settings.haToken) showScreen('home');
    });
    $('s-test').addEventListener('click', function () {
      if (!app.cameras.length) { settingsMsg('Connect first: no cameras loaded.', true); return; }
      showScreen('home');
      showPopup(app.cameras[0].id, 'Test', 15);
    });
    $('empty-settings').addEventListener('click', function () { showScreen('settings'); });
    // On-screen buttons for remotes without colour keys (and the pointer).
    $('btn-settings').addEventListener('click', function () { showScreen('settings'); });
    $('btn-reload').addEventListener('click', function () { toast('Reloading…'); connect(); });
    // Fit the pop-up to the picture's shape: the Video Doorbell Dual sends
    // a tall picture (its two cameras stacked), others a wide one.
    var fitPopup = function () {
      var m = $('popup-stage').querySelector('video, img');
      var w = m && (m.videoWidth || m.naturalWidth), h = m && (m.videoHeight || m.naturalHeight);
      var tall = !!(w && h && h > w * 1.05);
      $('popup').classList.toggle('portrait', tall);
      $('popup-stage').style.height = tall ? Math.round(Math.min(690, 480 * h / w)) + 'px' : '';
    };
    ['loadedmetadata', 'resize', 'load'].forEach(function (ev) { $('popup-stage').addEventListener(ev, fitPopup, true); });
    // The countdown starts when the live picture actually plays.
    $('popup-stage').addEventListener('playing', function () {
      var pop = app.popup;
      if (pop && pop.waiting) { pop.waiting = false; pop.ends = Date.now() + pop.secs * 1000; }
    }, true);
    $('popup').addEventListener('click', function () {
      if (!app.popup) return;
      var idx = cameraIndex(app.popup.camId);
      hidePopup();
      openViewer(idx);
    });

    // webOS: launch params, e.g. from HA's webostv.command service.
    if (window.PalmSystem && window.PalmSystem.launchParams) {
      app.pendingLaunch = parseLaunchParams(window.PalmSystem.launchParams);
    }
    // Desktop testing: index.html?camera=camera.front_door or ?params={json}
    var q = /[?&]camera=([^&]+)/.exec(location.search);
    if (q) app.pendingLaunch = { camera: decodeURIComponent(q[1]) };
    q = /[?&]params=([^&]+)/.exec(location.search);
    if (q) app.pendingLaunch = parseLaunchParams(decodeURIComponent(q[1]));
    // Settings in the launch params are saved before the first connect.
    if (app.pendingLaunch && app.pendingLaunch.setup) {
      takeSetup(app.pendingLaunch.setup);
      delete app.pendingLaunch.setup;
    }

    document.addEventListener('webOSRelaunch', function (e) {
      // Params arrive in the event detail on some webOS versions and in
      // PalmSystem.launchParams on others; an empty detail means "look there".
      var p = parseLaunchParams(e.detail);
      if (!p || !Object.keys(p).length) p = parseLaunchParams(window.PalmSystem && window.PalmSystem.launchParams);
      handleLaunchParams(p);
      if (window.PalmSystem && window.PalmSystem.activate) window.PalmSystem.activate();
    });

    // Pause streams while the app is in the background.
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) {
        hidePopup();
        if (app.screen === 'viewer') closeViewer();
        stopGrid();
      } else if (app.screen === 'home' && app.ha && app.ha.connected) {
        startGrid();
      }
    });

    showScreen('home');
    connect();
  }

  // Exposed for debugging from the web inspector (ares-inspect).
  window.eufyViewer = app;

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
