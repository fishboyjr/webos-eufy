# Eufy Cam Viewer for LG webOS

A webOS TV app for your eufy cameras: a camera grid, full-screen live video,
motion/doorbell **pop-ups** with live video while the app is open, and a TV
notification with the doorbell's picture over whatever else you're watching.

It connects to one of two servers on your network:

* **The eufy TV bridge** ([`bridge/`](bridge/README.md)): a small program for an
  always-on Mac (or PC). It signs in to eufy and serves cameras, events, live
  video and Developer Mode renewal. **No Home Assistant needed.**
* **Home Assistant** with the eufy_security integration, optionally with go2rtc
  for WebRTC.

> Not affiliated with eufy / Anker. "eufy" is used only to describe which
> cameras this works with.

## Quick start with the bridge (Mac)

On the Mac mini, with the TV on and in Developer Mode:

```sh
brew install node ffmpeg
git clone https://github.com/fishboyjr/webos-eufy.git && cd webos-eufy
npm install && npm run bridge:install
npx ares-setup-device                  # add the TV (IP from the Developer Mode app)
npx ares-novacom --device tv --getkey  # passphrase from the Developer Mode app
npm run bridge:setup                   # eufy login, Developer Mode renewal, service, TV
npm run bridge:pair-tv                 # once: choose Allow on the TV (notifications)
```

`bridge:setup` installs the TV app if it's missing and sends it the bridge's
address and token, so the cameras appear on the TV. Details, settings and
troubleshooting: [bridge/README.md](bridge/README.md).

The rest of this page covers the app itself and the Home Assistant option.

| Grid | Doorbell pop-up | Settings |
|---|---|---|
| ![grid](docs/grid.png) | ![popup](docs/popup.png) | ![settings](docs/settings.png) |

## How it works

```
eufy cameras ──► eufy TV bridge (Mac) ──────────────► events, pictures, MSE/MJPEG ──► webOS app
     or      ──► Home Assistant (eufy_security) ──► WebSocket API ──────────────────┘
        └──────► go2rtc (RTSP / P2P) ─────────────► WebRTC or MSE ──────────────────┘
```

With the bridge, live video is MSE (fragmented MP4) or MJPEG from the bridge,
and battery cameras are only woken when you watch them. The rest of this
section describes the Home Assistant setup.

* **Camera list, state and events** come from the Home Assistant WebSocket
  API. Cameras are found automatically (every `camera.*` entity).
* **Live view** tries, in order, until one works (change it in Settings; on
  the remote, ▲ or ▼ in full screen switches method):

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

| Key | Grid | Full screen | Pop-up |
|---|---|---|---|
| ◀ ▶ | Move | Previous / next camera | — |
| ▲ ▼ | Move (▲ from the top row reaches **Reload** and **Settings**) | Next stream method | — |
| OK | Open camera, or press the focused button | Sound on/off | Full screen |
| Back | Exit | Back to grid | Dismiss |

Everything works with just the arrows, OK and Back, so remotes without
coloured or number keys are fine. If yours has them, they are shortcuts:
red = Settings, green = Reload, yellow = next stream method, blue = sound,
1–9 = open camera *n*.

The Magic Remote pointer works too.

## Home Assistant setup (instead of the bridge)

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

## Connect the app to Home Assistant

With the bridge, `npm run bridge:setup` (or `npm run setup` at the repo root)
does this for you. For Home Assistant there are three ways, easiest first.
None needs typing with the TV remote.

### From your phone (QR code)

Open **Settings** on the TV (▲ from the camera grid, then Settings). Scan the QR code on the right:

1. It opens your Home Assistant and imports the
   [**Set up Eufy Cam Viewer** script blueprint](homeassistant/blueprints/script/eufy_viewer_setup.yaml).
   Create a script from it and pick your TV.
2. Create a long-lived token: your profile → *Security* → *Long-lived access
   tokens*.
3. Run the script and fill in the Home Assistant URL (the LAN address the TV
   uses, e.g. `http://192.168.1.10:8123`), the token and optionally go2rtc.

The script uses the LG webOS TV integration's `webostv.command` to launch the
app with the settings, and the cameras appear on the TV. The token is only
passed for that run: it isn't stored in the script.

The QR link uses My Home Assistant. If you haven't used My Home Assistant on
that phone before, it asks for your Home Assistant URL once.

### From your computer: `npm run setup`

Use the same computer you install the app from:

```sh
npm run setup
```

It asks for the URL and token (the token is hidden as you type), then checks
everything before sending:

* Home Assistant: the token works, which cameras exist, and whether it's an
  admin token (for pairing sensors to cameras).
* go2rtc: whether it's found on the Home Assistant host, its stream names
  against your cameras, and whether it allows the app's connection (the
  `api: origin: "*"` setting).

Then it sends the settings to the TV with `ares-launch` (packaging and
installing the app first if needed). Add `--save` to also write
`js/config.local.js`. `npm run setup -- --help` lists the other options.

### On the TV

Fill in Settings directly. The LG ThinQ phone app's remote has a keyboard
that types into the TV, so you can paste the token there.

## Keep Developer Mode from expiring

A Developer Mode session lasts a limited time. When it runs out, the TV
removes sideloaded apps, including this one. Pressing *Extend* in the
Developer Mode app resets the timer. The bridge or Home Assistant can do
that for you every day.

**With the bridge:** answer yes to the Developer Mode question in
`npm run bridge:setup`. The bridge renews daily, and the TV shows a banner
when less than 72 hours are left.

**With Home Assistant:**

1. With the TV on, run:

   ```sh
   npm run devmode
   ```

   It reads the session token from the TV over the Developer Mode connection
   that ares-cli already uses, shows how long is left, and prints two
   `secrets.yaml` lines. `npm run devmode -- --renew` also extends the
   session right away.
2. Add those two lines to `/config/secrets.yaml`.
3. Copy [`homeassistant/packages/webos_devmode.yaml`](homeassistant/packages/webos_devmode.yaml)
   to `/config/packages/`. If you don't use packages yet, add this to
   `configuration.yaml`:

   ```yaml
   homeassistant:
     packages: !include_dir_named packages
   ```

4. Restart Home Assistant.

You get:

* A daily renewal at 04:17 and at Home Assistant start-up.
* A **LG webOS dev mode remaining** sensor, in hours.
* A Home Assistant notification if renewal fails or less than 48 hours are
  left.
* A banner in the app's top bar when less than 72 hours are left (red under 24).

If renewals start failing with "Check user session", the session has already
expired, or you signed in to the Developer Mode app again and got a new token.
Sign in on the TV, reinstall the app if it was removed, then run
`npm run devmode` again and update `secrets.yaml`.

This uses the same LG web request as the *Extend* button
(`developer.lge.com/secure/ResetDevModeSession.dev`). LG doesn't document it
and could change it. A rooted TV with Homebrew Channel has no expiry at all.

## Pre-filling settings in the package

To bake settings into the .ipk instead, create `js/config.local.js` (git
ignored; `npm run setup -- --save` writes it) before `npm run package`:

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
npm run test:bridge  # the app against the bridge with fake cameras
```

`curl 'localhost:8123/mock/devmode?hours=20'` shows the Developer Mode
banner.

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
js/vendor/qrcode.js   QR code generator (Kazuhiko Arase, MIT)
js/ha.js              Home Assistant WebSocket client
js/players.js         WebRTC / MSE / HLS / MJPEG / snapshot players + fallback
js/app.js             UI, remote navigation, pop-ups, launch params
homeassistant/        go2rtc config, automations, setup blueprint, Developer Mode package
tools/                setup wizard, Developer Mode helper, mocks, smoke test, packaging
bridge/               eufy TV bridge for a Mac/PC (see bridge/README.md)
```
