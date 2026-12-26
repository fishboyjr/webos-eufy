/*
 * Stream players. Each player renders into a container element and exposes
 * start() -> Promise (resolves on first frame, rejects on failure) and stop().
 *
 *   webrtc   - go2rtc WebRTC over its WebSocket API (lowest latency)
 *   mse      - go2rtc fMP4 over WebSocket into Media Source Extensions
 *   hls      - Home Assistant stream component (camera/stream), native <video>
 *   mjpeg    - Home Assistant camera_proxy_stream (works almost everywhere)
 *   snapshot - Home Assistant camera_proxy polled every N seconds
 *
 * go2rtc must allow cross-origin WebSocket connections, because the webOS
 * app runs from file://. Add this to go2rtc.yaml:
 *     api:
 *       origin: "*"
 */
(function (global) {
  'use strict';

  var FIRST_FRAME_TIMEOUT = 12000;

  function makeVideo(container) {
    var v = document.createElement('video');
    v.autoplay = true;
    v.muted = true;          // autoplay policies; unmute from the UI
    v.playsInline = true;
    v.setAttribute('playsinline', '');
    v.className = 'stream';
    container.appendChild(v);
    return v;
  }

  function makeImg(container) {
    var img = document.createElement('img');
    img.className = 'stream';
    img.alt = '';
    container.appendChild(img);
    return img;
  }

  function remove(el) {
    if (el && el.parentNode) el.parentNode.removeChild(el);
  }

  /** Resolve when the video shows a frame, reject on error/timeout. */
  function waitForVideo(video, timeout) {
    return new Promise(function (resolve, reject) {
      var done = false;
      var timer = setTimeout(function () { finish(new Error('No video within ' + (timeout / 1000) + 's')); }, timeout);
      function finish(err) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        video.removeEventListener('playing', onPlay);
        video.removeEventListener('loadeddata', onPlay);
        video.removeEventListener('error', onErr);
        if (err) reject(err); else resolve();
      }
      function onPlay() { finish(); }
      function onErr() { finish(new Error('Video error ' + (video.error ? video.error.code : ''))); }
      video.addEventListener('playing', onPlay);
      video.addEventListener('loadeddata', onPlay);
      video.addEventListener('error', onErr);
    });
  }

  function go2rtcWsUrl(go2rtcUrl, src, token) {
    return String(go2rtcUrl).replace(/\/+$/, '').replace(/^http/i, 'ws') +
      '/api/ws?src=' + encodeURIComponent(src) +
      (token ? '&token=' + encodeURIComponent(token) : ''); // the eufy bridge needs its token
  }

  // ---------------------------------------------------------------- WebRTC
  function WebRTCPlayer(container, opts) {
    this.container = container;
    this.opts = opts;
  }

  WebRTCPlayer.isSupported = function () {
    return typeof global.RTCPeerConnection === 'function';
  };

  WebRTCPlayer.prototype.start = function () {
    var self = this;
    var video = self.video = makeVideo(self.container);
    var ws = self.ws = new WebSocket(go2rtcWsUrl(self.opts.go2rtcUrl, self.opts.src, self.opts.go2rtcToken));
    var pc = self.pc = new RTCPeerConnection({ iceServers: self.opts.iceServers || [] });
    var stream = new MediaStream();

    pc.ontrack = function (ev) {
      stream.addTrack(ev.track);
      if (video.srcObject !== stream) video.srcObject = stream;
    };
    pc.onicecandidate = function (ev) {
      if (ev.candidate && ws.readyState === 1) {
        ws.send(JSON.stringify({ type: 'webrtc/candidate', value: ev.candidate.candidate }));
      }
    };

    var ready = new Promise(function (resolve, reject) {
      ws.onopen = function () {
        if (pc.addTransceiver) {
          pc.addTransceiver('video', { direction: 'recvonly' });
          pc.addTransceiver('audio', { direction: 'recvonly' });
        }
        var offerOpts = pc.addTransceiver ? undefined : { offerToReceiveVideo: true, offerToReceiveAudio: true };
        pc.createOffer(offerOpts).then(function (offer) {
          return pc.setLocalDescription(offer).then(function () {
            ws.send(JSON.stringify({ type: 'webrtc/offer', value: offer.sdp }));
          });
        }).catch(reject);
      };
      ws.onmessage = function (ev) {
        var msg;
        try { msg = JSON.parse(ev.data); } catch (e) { return; }
        if (msg.type === 'webrtc/answer') {
          pc.setRemoteDescription({ type: 'answer', sdp: msg.value }).catch(reject);
        } else if (msg.type === 'webrtc/candidate') {
          pc.addIceCandidate({ candidate: msg.value, sdpMid: '0', sdpMLineIndex: 0 }).catch(function () {});
        } else if (msg.type === 'error') {
          reject(new Error('go2rtc: ' + msg.value));
        }
      };
      ws.onerror = function () { reject(new Error('Cannot reach go2rtc')); };
      pc.oniceconnectionstatechange = function () {
        if (pc.iceConnectionState === 'failed') reject(new Error('WebRTC connection failed'));
      };
    });

    return Promise.race([ready, waitForVideo(video, FIRST_FRAME_TIMEOUT)]).then(function () {
      // `ready` never resolves on success; reaching here means video plays.
      // After the video is up the signalling socket is no longer needed.
      try { ws.close(); } catch (e) {}
    });
  };

  WebRTCPlayer.prototype.stop = function () {
    try { if (this.ws) this.ws.close(); } catch (e) {}
    try { if (this.pc) this.pc.close(); } catch (e) {}
    if (this.video) { this.video.srcObject = null; remove(this.video); }
  };

  // ------------------------------------------------------------------- MSE
  var MSE_CODECS = [
    'avc1.640029', 'avc1.64002A', 'avc1.640033', 'avc1.42E01E', 'avc1.4D401F',
    'hvc1.1.6.L153.B0', 'mp4a.40.2', 'mp4a.40.5', 'flac', 'opus'
  ];

  function MSEPlayer(container, opts) {
    this.container = container;
    this.opts = opts;
  }

  MSEPlayer.isSupported = function () {
    return typeof global.MediaSource === 'function';
  };

  MSEPlayer.prototype.start = function () {
    var self = this;
    var video = self.video = makeVideo(self.container);
    var ms = new MediaSource();
    var queue = [];
    var appended = false;
    var jumped = false;
    var sb = null;

    video.src = URL.createObjectURL(ms);

    var ready = new Promise(function (resolve, reject) {
      ms.addEventListener('sourceopen', function () {
        URL.revokeObjectURL(video.src);
        var ws = self.ws = new WebSocket(go2rtcWsUrl(self.opts.go2rtcUrl, self.opts.src, self.opts.go2rtcToken));
        ws.binaryType = 'arraybuffer';
        ws.onopen = function () {
          var codecs = MSE_CODECS.filter(function (c) {
            return MediaSource.isTypeSupported('video/mp4; codecs="' + c + '"');
          });
          ws.send(JSON.stringify({ type: 'mse', value: codecs.join(',') }));
        };
        ws.onmessage = function (ev) {
          if (typeof ev.data === 'string') {
            var msg;
            try { msg = JSON.parse(ev.data); } catch (e) { return; }
            if (msg.type === 'mse') {
              self.hasAudio = /mp4a/.test(msg.value);
              try {
                sb = ms.addSourceBuffer(msg.value);
                sb.mode = 'segments';
                sb.addEventListener('updateend', pump);
              } catch (e) {
                reject(new Error('Unsupported codec: ' + msg.value));
              }
            } else if (msg.type === 'error') {
              reject(new Error('go2rtc: ' + msg.value));
            }
            return;
          }
          if (!sb) return;
          queue.push(ev.data);
          // Bound the backlog, but never drop the init segment (the first
          // one): without it nothing after can play.
          if (queue.length > 50) queue.splice(appended ? 0 : 1, queue.length - 50);
          pump();
        };
        ws.onerror = function () { reject(new Error('Cannot reach go2rtc')); };
        ws.onclose = function () { reject(new Error('go2rtc closed the stream')); };
      });
    });

    function pump() {
      if (!sb || sb.updating) return;
      // Keep latency low and memory bounded: chase the live edge and trim.
      // A stream joined late starts at its live time, not 0: jump there.
      var b = sb.buffered;
      if (b.length) {
        var end = b.end(b.length - 1);
        var start = b.start(0);
        // Jump once to where a late-joined stream starts, then only chase
        // the live edge if it falls 3 s behind. (Jumping again whenever
        // currentTime < start can loop forever: the TV rounds the time it
        // lands on to just before start, so the video never plays.)
        if (!video.seeking && (!jumped && video.currentTime < start - 0.05 || end - video.currentTime > 3)) {
          jumped = true;
          video.currentTime = Math.min(end, Math.max(start + 0.1, end - 0.5));
          video.play().catch(function () {});
        }
        if (end - start > 30) {
          try { sb.remove(start, end - 15); return; } catch (e) {}
        }
      }
      if (!queue.length) return;
      try {
        sb.appendBuffer(queue.shift());
        appended = true;
      } catch (e) {
        return;
      }
    }

    // Each live tick: if the tab paused the video, keep it moving.
    self.tick = setInterval(function () {
      if (video.paused && video.readyState >= 2) video.play().catch(function () {});
    }, 2000);

    // A battery doorbell can take 20 s or more to send a decodable frame.
    return Promise.race([ready, waitForVideo(video, self.opts.firstFrameTimeout || FIRST_FRAME_TIMEOUT)]);
  };

  MSEPlayer.prototype.stop = function () {
    clearInterval(this.tick);
    try { if (this.ws) { this.ws.onclose = null; this.ws.close(); } } catch (e) {}
    if (this.video) {
      this.video.removeAttribute('src');
      try { this.video.load(); } catch (e) {}
      remove(this.video);
    }
  };

  // ------------------------------------------------------------------- HLS
  function HLSPlayer(container, opts) {
    this.container = container;
    this.opts = opts;
  }

  HLSPlayer.isSupported = function () {
    var v = document.createElement('video');
    // webOS's media pipeline plays HLS natively; desktop Chrome does not.
    return !!(v.canPlayType('application/vnd.apple.mpegurl') ||
              v.canPlayType('application/x-mpegURL') ||
              global.PalmSystem || /Web0S|webOS/i.test(navigator.userAgent));
  };

  HLSPlayer.prototype.start = function () {
    var self = this;
    var video = self.video = makeVideo(self.container);
    return self.opts.ha.getHlsUrl(self.opts.entityId).then(function (url) {
      if (self.stopped) throw new Error('stopped');
      video.src = url;
      video.play().catch(function () {});
      // HLS start-up is slow (segments have to exist first), so be patient.
      return waitForVideo(video, FIRST_FRAME_TIMEOUT * 2);
    });
  };

  HLSPlayer.prototype.stop = function () {
    this.stopped = true;
    if (this.video) {
      this.video.removeAttribute('src');
      try { this.video.load(); } catch (e) {}
      remove(this.video);
    }
  };

  // ----------------------------------------------------------------- MJPEG
  function MJPEGPlayer(container, opts) {
    this.container = container;
    this.opts = opts;
  }

  MJPEGPlayer.isSupported = function () { return true; };

  MJPEGPlayer.prototype.start = function () {
    var self = this;
    var img = self.img = makeImg(self.container);
    return new Promise(function (resolve, reject) {
      // The bridge's doorbell can take 20 s or more (firstFrameTimeout).
      var ms = self.opts.firstFrameTimeout || FIRST_FRAME_TIMEOUT;
      var timer = setTimeout(function () { reject(new Error('No MJPEG frame within ' + Math.round(ms / 1000) + 's')); }, ms);
      img.onload = function () { clearTimeout(timer); resolve(); };
      img.onerror = function () { clearTimeout(timer); reject(new Error('MJPEG stream unavailable')); };
      img.src = self.opts.ha.mjpegUrl(self.opts.getState());
    });
  };

  MJPEGPlayer.prototype.stop = function () {
    if (this.img) {
      this.img.onload = this.img.onerror = null;
      this.img.src = 'data:,'; // closes the multipart HTTP connection
      remove(this.img);
    }
  };

  // -------------------------------------------------------------- Snapshot
  function SnapshotPlayer(container, opts) {
    this.container = container;
    this.opts = opts;
  }

  SnapshotPlayer.isSupported = function () { return true; };

  SnapshotPlayer.prototype.start = function () {
    var self = this;
    var img = self.img = makeImg(self.container);
    var interval = (self.opts.interval || 2) * 1000;
    var loading = false;

    function refresh() {
      if (loading || self.stopped) return;
      loading = true;
      // Load off-screen first so a failed fetch never blanks the tile.
      var next = new Image();
      next.onload = function () {
        loading = false;
        img.src = next.src;
        if (self.opts.onFrame) self.opts.onFrame();
      };
      next.onerror = function () {
        loading = false;
        if (self.opts.onFrameError) self.opts.onFrameError();
      };
      next.src = self.opts.ha.snapshotUrl(self.opts.getState());
    }

    return new Promise(function (resolve, reject) {
      img.onload = function () {
        img.onload = img.onerror = null;
        if (self.opts.onFrame) self.opts.onFrame();
        resolve();
      };
      img.onerror = function () {
        img.onload = img.onerror = null;
        if (self.opts.onFrameError) self.opts.onFrameError();
        reject(new Error('Snapshot unavailable'));
      };
      img.src = self.opts.ha.snapshotUrl(self.opts.getState());
      self.timer = setInterval(refresh, interval);
    });
  };

  SnapshotPlayer.prototype.stop = function () {
    this.stopped = true;
    clearInterval(this.timer);
    remove(this.img);
  };

  // ---------------------------------------------------------------- Chain
  var TYPES = {
    webrtc: WebRTCPlayer,
    mse: MSEPlayer,
    hls: HLSPlayer,
    mjpeg: MJPEGPlayer,
    snapshot: SnapshotPlayer
  };

  /**
   * Tries each method in `order` until one shows video.
   * opts: { order, ha, entityId, getState, go2rtcUrl, src, interval, onStatus }
   */
  function LivePlayer(container, opts) {
    this.container = container;
    this.opts = opts;
    this.current = null;
    this.method = null;
    this.stopped = false;
  }

  LivePlayer.prototype.available = function () {
    var o = this.opts;
    return (o.order || []).filter(function (name) {
      var T = TYPES[name];
      if (!T || !T.isSupported()) return false;
      if ((name === 'webrtc' || name === 'mse') && !(o.go2rtcUrl && o.src)) return false;
      return true;
    });
  };

  LivePlayer.prototype.start = function () {
    var self = this;
    var methods = self.available();
    var errors = [];

    function attempt(i) {
      if (self.stopped) return Promise.reject(new Error('stopped'));
      if (i >= methods.length) {
        return Promise.reject(new Error(errors.join(' · ') || 'No stream method available'));
      }
      var name = methods[i];
      var player = new TYPES[name](self.container, self.opts);
      self.current = player;
      self.method = name;
      if (self.opts.onStatus) self.opts.onStatus('connecting', name);
      return player.start().then(function () {
        if (self.stopped) { player.stop(); throw new Error('stopped'); }
        if (self.opts.onStatus) self.opts.onStatus('playing', name);
        return name;
      }, function (err) {
        player.stop();
        errors.push(name + ': ' + err.message);
        console.warn('[stream] ' + name + ' failed: ' + err.message);
        if (self.opts.onFail && !self.stopped) self.opts.onFail(name, err.message);
        return attempt(i + 1);
      });
    }
    return attempt(0);
  };

  /** Skip to the next method (bound to a remote button). */
  LivePlayer.prototype.next = function () {
    var methods = this.available();
    var i = methods.indexOf(this.method);
    var rest = methods.slice(i + 1).concat(methods.slice(0, i));
    if (!rest.length) return Promise.resolve(this.method);
    if (this.current) this.current.stop();
    this.opts.order = rest.concat([this.method]);
    return this.start();
  };

  LivePlayer.prototype.stop = function () {
    this.stopped = true;
    if (this.current) this.current.stop();
    this.current = null;
  };

  /**
   * Sound on or off. Returns false when the stream has no sound (MSE knows
   * from the stream type; other players are assumed to have some).
   */
  LivePlayer.prototype.setMuted = function (muted) {
    var v = this.container.querySelector('video');
    if (!v) return false;
    if (this.current && this.current.hasAudio === false) { v.muted = true; return false; }
    v.muted = muted;
    // If the TV won't play with sound, play muted rather than not at all.
    if (!muted && v.play) {
      v.play().catch(function () { v.muted = true; v.play().catch(function () {}); });
    }
    return true;
  };

  LivePlayer.prototype.hasAudio = function () {
    return !!(this.current && this.current.hasAudio);
  };

  global.Players = {
    LivePlayer: LivePlayer,
    SnapshotPlayer: SnapshotPlayer,
    types: TYPES
  };
})(window);
