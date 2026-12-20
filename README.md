# Eufy Cam Viewer for LG webOS

A webOS TV app that shows your eufy cameras through **Home Assistant**, with
optional **go2rtc** WebRTC for low-latency live view, and motion/doorbell
**pop-ups** over whatever you're watching in the app.

It skips eufy's expiring web PIN and talks to the Home Assistant you already
run on your LAN.

> Not affiliated with eufy / Anker. "eufy" is used only to describe which
> cameras this works with.

| Grid | Doorbell pop-up | Settings |
|---|---|---|
| ![grid](docs/grid.png) | ![popup](docs/popup.png) | ![settings](docs/settings.png) |

## How it works

```
eufy cameras ──► Home Assistant (eufy_security) ──► WebSocket API ──► webOS app
        └──────► go2rtc (RTSP / P2P) ─────────────► WebRTC or MSE ──┘
```

* **Camera list, state and events** come from the Home Assistant WebSocket
  API. Cameras are found automatically (every `camera.*` entity).
* **Live view** tries, in order, until one works (change it in Settings; on
  the remote, the yellow button switches method):

  | Method | Source | Notes |
  |---|---|---|
  | `webrtc` | go2rtc | Lowest latency (< 1 s). Needs the go2rtc URL. |
  | `mse` | go2rtc | fMP4 over WebSocket. Very reliable on TVs. |
  | `hls` | HA `camera/stream` | No go2rtc needed. 5–10 s delay. |
  | `mjpeg` | HA `camera_proxy_stream` | Works almost everywhere. |
  | `snapshot` | HA `camera_proxy` | Last resort, one frame a second. |

* **eufy streams on demand.** For cameras from the `eufy_security`
  integration the app calls `eufy_security.start_p2p_livestream` when you
  open one and `stop_p2p_livestream` when you leave.
* **Pop-ups.** Binary sensors with *motion, person, pet, vehicle, sound, ring,
  doorbell* in their name are paired to the camera on the same device (or with
  the same name prefix). When one turns on, the camera pops up in the corner
  with live MJPEG: **OK** goes full screen, **BACK** dismisses it.

## Remote control

| Key | Grid | Full screen |
|---|---|---|
| Arrows | Move | Previous / next camera |
| OK | Open camera | — |
| 1–9 | Open camera *n* | Switch to camera *n* |
| Red | Settings | — |
| Green | Reload | — |
| Yellow | — | Next stream method |
| Blue | — | Sound on/off |
| Back | Exit | Back to grid |

The Magic Remote pointer works too.

## Home Assistant setup

1. **eufy cameras in HA.** Install the
   [eufy_security](https://github.com/fuatakgun/eufy_security) integration
   (with the `eufy-security-ws` add-on). Cameras show up as `camera.*`
   entities and sensors like `binary_sensor.front_door_motion_detected`.
2. **Long-lived token.** In HA: your profile → *Security* → *Long-lived
   access tokens* → *Create token*. Use an **admin** user's token if you can:
   that lets the app read the entity registry to pair sensors to cameras by
   device. (Without it, pairing falls back to name prefixes.)
3. **go2rtc (optional, recommended).** Install the go2rtc add-on (or
   standalone go2rtc) and use [`homeassistant/go2rtc.yaml`](homeassistant/go2rtc.yaml).
   Two settings matter:
   * `api: origin: "*"` — the app runs from `file://`, so go2rtc must accept
     its WebSocket.
   * Stream names: name streams after the camera entity
     (`camera.front_door` → `front_door`) or map them in `cameraOptions`.

   For eufy cameras that support it, enable RTSP in the eufy app
   (*NAS (RTSP)*) and point go2rtc at `rtsp://user:pass@camera-ip/live0`.

Home Assistant itself needs no CORS changes: everything goes over the
WebSocket API, and images use the per-camera signed URLs HA provides.

### Notifications when the app isn't open

The app only sees events while it's open. For the rest of the time, use HA
and the **LG webOS TV** integration; examples are in
[`homeassistant/automations.yaml`](homeassistant/automations.yaml):

1. **Snapshot toast**: `camera.snapshot` then `notify.lg_webos_tv` with
   `data: icon:` set to the image. It shows on top of any app or input. Toasts
   can't play video.
2. **Launch the viewer on doorbell press**: `webostv.command` with
   `system.launcher/launch` and `params: { camera: camera.front_door }` opens
   the app straight on that camera (`popup: true` for a corner pop-up).
3. **Pop up any camera from any automation** while the app is open: fire the
   `eufy_viewer_show` event with `entity_id`, and optionally `reason`,
   `seconds` or `fullscreen: true`.

## Install on the TV

You need the TV in **Developer Mode** (install the *Developer Mode* app from
the LG Content Store and sign in with an LG developer account), or a rooted
TV with Homebrew Channel.

```sh
npm install
npm run package                       # -> dist/io.github.fishboyjr.eufyviewer_1.0.0_all.ipk
npx ares-setup-device                 # add the TV (IP shown in the Developer Mode app)
npx ares-novacom --device tv --getkey # enter the passphrase from the Developer Mode app
npm run install-tv
npm run launch
```

Developer Mode sessions expire unless you press *Extend* in the Developer Mode
app (or use a tool that renews it). Homebrew Channel installs don't expire.

### Pre-filling settings

Typing a token on a TV keyboard is slow. Create `js/config.local.js` (git
ignored) before `npm run package`:

```js
Object.assign(window.EUFY_VIEWER_DEFAULTS, {
  haUrl: 'http://192.168.1.10:8123',
  haToken: 'eyJhbGciOi...',
  go2rtcUrl: 'http://192.168.1.10:1984'
});
```

Anything in [`js/config.js`](js/config.js) can be set this way, including
camera order (`cameras`), names and go2rtc stream names (`cameraOptions`),
manual sensor pairing (`popupTriggers`) and the stream method order. Values
changed on the TV's Settings screen take precedence.

**Keep an .ipk with a token private**: the token is full access to your
Home Assistant.

## Supported TVs

webOS 5 (2020) and later. The code avoids newer JavaScript and CSS so it runs on the
Chromium 68 engine in webOS 5. WebRTC and MSE depend on the TV's codecs: H.264
works everywhere; H.265 cameras may need go2rtc to transcode, or HLS/MJPEG.

## Development

```sh
npm install
npm run mock      # fake Home Assistant on :8123 (token "dev")
npm run serve     # app on http://localhost:8080
npm test          # headless end-to-end test against the mocks
```

Mock triggers: `curl localhost:8123/mock/ring`,
`curl 'localhost:8123/mock/motion?camera=driveway'`,
`curl 'localhost:8123/mock/show?camera=backyard'`.
`tools/mock-go2rtc.js` serves an ffmpeg test pattern over go2rtc's MSE
protocol (it refuses WebRTC, which tests the fallback).

In a desktop browser, Esc/Backspace act as BACK, and `?camera=camera.x` mimics
launch params. On the TV, `npm run inspect` opens the web inspector.

## Files

```
appinfo.json          webOS app manifest
index.html            screens: grid, full screen, settings, pop-up
css/app.css           1920×1080 TV styles
js/config.js          default settings (override in js/config.local.js)
js/ha.js              Home Assistant WebSocket client
js/players.js         WebRTC / MSE / HLS / MJPEG / snapshot players + fallback
js/app.js             UI, remote navigation, pop-ups, launch params
homeassistant/        example go2rtc config and automations
tools/                mock HA and go2rtc, smoke test, packaging script
```
