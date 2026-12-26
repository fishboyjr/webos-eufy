# Eufy Cam Viewer for LG webOS: notes for the next session

The app shows eufy cameras on an LG webOS TV: a grid of cameras, live video
full screen, and a pop-up when the doorbell rings. The TV app gets everything
from a **bridge** (Node.js) that runs on the user's always-on Mac mini. The
bridge logs in to eufy with `eufy-security-client`, re-encodes the video with
ffmpeg, and serves it to the TV. The bridge speaks a small part of the Home
Assistant API, so the app can also run against a real Home Assistant with
go2rtc (the original design). The user does **not** run Home Assistant: the
bridge is the setup they use.

User-facing docs: `README.md` (the app) and `bridge/README.md` (the bridge:
install, settings, behaviour). Read those first. This file holds what they
don't: how the code is laid out, what was learned the hard way, and what is
still open.

## Layout

| Path | What |
|---|---|
| `index.html`, `css/app.css`, `js/app.js` | The TV app: grid, full-screen viewer, pop-up, settings, remote keys, launch params |
| `js/players.js` | Video players: `MSEPlayer` (fMP4 over WebSocket), MJPEG, snapshot, WebRTC/HLS (Home Assistant only); `LivePlayer` tries them in order |
| `js/ha.js` | Home Assistant–style WebSocket client (states, events), used against the bridge too |
| `js/config.js` | Defaults (`window.EUFY_VIEWER_DEFAULTS`) |
| `appinfo.json` | webOS app id `io.github.fishboyjr.eufyviewer` |
| `bridge/bin/bridge.js` | Bridge entry point |
| `bridge/bin/setup.js` | Interactive setup (eufy login, sends the settings to the TV app) |
| `bridge/bin/service.js` | macOS launchd service: `install`, `uninstall`, `restart`, `status` |
| `bridge/bin/tv.js` | TV control: `pair`, `test [toast\|alert\|picture] [camera]`, `front`, `style toast\|alert` |
| `bridge/lib/eufy-source.js` | eufy-security-client wrapper: cameras, events, pictures, `startLive`/`stopLive`/`forgetLive` |
| `bridge/lib/fake-source.js` | Fake cameras (ffmpeg test patterns) for tests: `npm run fake` in `bridge/` |
| `bridge/lib/live.js` | One live session per camera, shared by all viewers; the shared H.264 encoder; HomeBase handling |
| `bridge/lib/server.js` | HTTP and WebSocket server: the HA-style API, `/api/ws` (MSE), `/api/camera_proxy[_stream]/`, `/api/app_log`, status page |
| `bridge/lib/tv-notify.js` | TV notifications over SSAP (`lgtv2`): toast or alert with View/Dismiss |
| `bridge/lib/tv-launcher.js` | Opens the app with `ares-launch` (off by default: `launchOn: []`) |
| `bridge/lib/config.js` | Bridge config defaults; the config lives in the bridge home as `config.json` |
| `bridge/lib/ffmpeg.js` | Finds ffmpeg; `h264Encoder()` picks VideoToolbox on the Mac, libx264 otherwise |
| `tools/package.js` | Builds `dist/…ipk` |
| `tools/smoke-test.js` | App tests against a mock Home Assistant (Playwright) |
| `bridge/test/bridge-test.js` | End-to-end test: fake bridge, mock TV (SSAP on port 28390), app in Chromium |
| `tools/overlay-test.js` | Experiment showing that webOS can't draw over other apps (see below) |
| `homeassistant/` | Home Assistant alternative only (blueprint, go2rtc, dev-mode package) |
| `roku/` | The Roku channel (BrightScript/SceneGraph); see `roku/README.md` and `ROKU.md` |
| `tools/roku.js` | `npm run roku:package` / `roku:install` / `roku:setup` / `roku:test` |
| `bridge/lib/hls.js`, `bridge/lib/roku-launcher.js` | HLS for Roku (a copy of the shared H.264 stream); ring launch over ECP |

## Build and test (here, in the cloud container)

```
npm install && npm --prefix bridge install      # if node_modules is missing
node tools/smoke-test.js                         # app vs mock Home Assistant
node bridge/test/bridge-test.js                  # bridge + app end to end (needs ffmpeg)
npm run package                                  # dist/io.github.fishboyjr.eufyviewer_1.0.0_all.ipk
```

Both test scripts end with "All … checks passed" and save screenshots to
`dist/shots/`. Run both before every commit.

TV code (`js/`) must stay **ES2016** (no async/await, no optional chaining,
no spread in objects): the TV's browser is old. Lint it with ESLint at
`ecmaVersion: 2016`, with browser globals. The bridge is Node 24, CommonJS.
`lgtv2` is ESM and is loaded with a dynamic `import()`.

## Updating on the user's Mac (the commands to give them)

```
git pull
npm run package && npm run install-tv     # only when js/, css/, index.html or appinfo.json changed
node bridge/bin/service.js restart        # whenever bridge/ changed
```

To see what happened, ask the user to run this and send you the output:

```
grep -E "\[app\]|\[live\]|\[event\]|\[tv\]" ~/Library/Logs/eufy-tv-bridge.log | tail -40
```

The log file is `eufy-tv-bridge.log`, not `eufy-bridge.log`. Ask for the log
early: almost every bug in this project was found from it, and guesses
without it went wrong more than once.

## The user's setup

- Mac mini (always on) runs the bridge as a launchd service. ffmpeg uses
  VideoToolbox there; the container uses libx264, so hardware-encoder
  behaviour can't be tested here.
- LG TV from 2025 (webOS 26) in Developer Mode, registered with `ares-setup-device`.
  The bridge is paired with the TV for notifications (pairing key `tv-key` in the bridge home).
- The remote has **no colour keys and no number keys** (it has an AI button).
  Everything must work with arrows, OK and Back, plus on-screen buttons.
- The bridge uses its own eufy account (a second account shared from the main one).
- Cameras: a **Video Doorbell Dual S330** (model T8213), cameras on a
  **HomeBase 2**, and at least one camera on Wi-Fi by itself.
- Bridge config uses `notifyStyle: 'alert'`. Other settings are at their defaults.

## Facts learned the hard way

**webOS app**
- An app can't draw over another app. Transparent windows and the
  OVERLAY, FLOATING and POPUP window types all showed on a plain screen with
  the show gone (`tools/overlay-test.js`). Over other apps, the only option
  is a TV notification.
- The TV's own `<select>` drop-down froze the app. Settings now hides each
  `<select>` behind a button picker (`makePickers()` in `js/app.js`): OK and
  ▶ step forward, ◀ back. Don't add native selects.
- A frozen app stays in memory and won't reopen. `install-tv` runs
  `ares-launch --close` first to clear it.
- A relaunch while the app is running fires `webOSRelaunch`; the new params
  are in `PalmSystem.launchParams`.

**Talking to the TV over SSAP (`lgtv2`)**
- `createToast` works without a picture. With `iconData`, this TV never
  answers, whatever the size, and then stops showing toasts for a while.
  Pictures are opt-in (`notifyPicture`).
- `createAlert` with buttons works. View's `onClick` calls
  `luna://com.webos.applicationManager/launch` with
  `{id, params: {camera}}`. `closeAlert {alertId}` works; the alert closes
  after `alertSeconds` (30).
- A second client with the same key makes the TV stop answering the older
  one, so the bridge opens a fresh connection for each notification.
- Two pairing requests at once get "403 too many pairing requests".
- `getForegroundAppInfo` tells whether the Eufy app is in front. If it is,
  the bridge sends no notification and the app shows its own pop-up.

**eufy and the cameras**
- eufy's stream metadata can be wrong about both the **size** (a wide camera
  reported as 1600x2300) and the **codec** (the doorbell sends H.265 labelled
  as H.264). The bridge reads both from the stream: `probeSize()` and
  `sniffCodec()` in `live.js`. Don't trust `metadata`.
- The Video Doorbell Dual sends a tall picture (1600x2300, its two cameras
  stacked) and sometimes switches between H.264 and H.265. Its keyframes are
  rare: the first one can take about 17 s.
- A **HomeBase streams one of its cameras at a time**. eufy-security-client
  already ends the current stream when another camera on the same HomeBase
  starts. **Don't send a stop before the start**: that stop can be handled
  after the new stream begins and end it too (this happened: only the first
  camera opened would play). `LiveManager.session()` just forgets the other
  session (`endSession` → `source.forgetLive`). With live grid tiles,
  HomeBase cameras show snapshots: `homebase` is an attribute on the camera
  entity.
- Battery cameras sleep until opened. eufy ends streams after a while; the
  bridge restarts them while someone is watching (`onEnded`).

**ffmpeg and video**
- `-fflags nobuffer` makes ffmpeg emit nothing from a stream with rare
  keyframes. Don't use it.
- `-reinit_filter 0` fails on a mid-stream size change. A fixed-size
  `scale+pad` filter (`fixedSizeFilter`) handles size changes.
- **Shared encoder** (`SharedEncoder` in `live.js`):
  - One H.264 re-encode per camera, starting at the camera's first keyframe,
    with one fMP4 fragment per keyframe (`-g fps`, `frag_keyframe`).
  - It keeps the init segment and the latest fragment. A viewer that joins
    late gets both on the next tick (`setImmediate`, so the server's `mse`
    mime message goes out first).
  - On a ring, the bridge warms the doorbell up for `prewarmSeconds` (40),
    so View has a picture at once.
- **MSE player** (`js/players.js`):
  - Never drop the init segment from the queue.
  - Jump once to where a late-joined stream starts. Jumping on every
    fragment loops forever on the TV, which lands just before the start.
  - `firstFrameTimeout` is 35 s with the bridge, for the doorbell.
- The pop-up uses `object-fit: contain` and switches to a 480 px wide
  "portrait" layout for tall video. Its countdown starts when the video plays.
- The app posts video failures to the bridge (`/api/app_log`); they appear
  in the log as `[app] …` lines.
- **MJPEG** (`mjpegViewer` in `live.js`, 2026-12-26) is made from the shared
  H.264 stream (decode the fMP4, 8 fps JPEGs, at most 720 high), no longer
  from the camera's raw stream. The user reported MJPEG "never works" from
  the bridge; it was not reproduced with the fake cameras, and the cause on
  the real cameras is still unknown. Ask for the `[app] … mjpeg failed`
  and `[live]` log lines.
- **Sound** (added 2026-12-23, not yet confirmed by the user): eufy sends
  AAC as ADTS frames on a separate stream (`info.audio`,
  `metadata.audioCodec` 1/2 = AAC). The shared encoder takes it on `pipe:3`.
  Both inputs are stamped with `-use_wallclock_as_timestamps` (two raw
  streams have no common clock), and `fps=` makes the video steady again.
  Output is AAC 48 kHz stereo; the MSE type gets `mp4a.40.2`, read lazily
  (`enc.mime`) because it is only known once the encoder starts.
  Safety nets: no sound within 1.5 s, or ffmpeg failing or silent with
  sound before any output, means going on without sound (`s.noAudio`).
  Cameras without sound keep the old video-only ffmpeg command unchanged.
  Full screen is unmuted (OK mutes); pop-ups stay muted. `audio: false`
  in the config turns sound off.

## Status (2026-12-23)

Working, as confirmed by the user:
- grid
- full screen on several cameras
- the in-app doorbell pop-up with live video
- alert over other apps, closing after 30 s
- Settings pickers

Fixed and pushed in the latest commits, **not yet confirmed by the user**:
- Switching between cameras: only the first camera played; caused by the
  HomeBase stop/start race (`ee7efb7`).
- View on the alert opening live doorbell video: it failed when eufy
  labelled H.265 as H.264 (`cc1cdad`).

Roku channel (`roku/`): built 2026-12-23, not yet run on the user's Roku.

Open, or ideas the user hasn't asked for yet:
- Port the bridge to `@mega-yfue/eufy-sdk` as a switchable alternative to
  eufy-security-client. The user approved this long ago, but it was put off
  for the video problems. Confirm with the user before starting.

## Conventions

- Develop on the branch the session names (it has been `claude/friendly-thompson-smsy9b`);
  push only there. No pull requests unless asked.
- Keep the user's personal details (email, camera serial numbers, TV address)
  out of commits and docs.
- Replies to the user should be plain and short: what was wrong, the update
  commands, and what to try next. They paste terminal output and log lines
  back.
