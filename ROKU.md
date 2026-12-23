# Brief: a Roku version of Eufy Cam Viewer

> **Status (2026-12-23):** the first version is built. The channel is in
> `roku/` (setup: `roku/README.md`). The bridge has `/api/cameras`,
> `/api/states`, `/api/events` (long-poll), HLS (`bridge/lib/hls.js`) and the
> ECP ring launch (`bridge/lib/roku-launcher.js`). The bridge's HLS is tested
> here; **the channel itself hasn't run on a Roku yet** (it passes
> BrighterScript's validation). The plan below is kept for reference.

Goal: show the user's eufy cameras on a **Roku**, as the webOS app does on their
LG TV:
- a grid of cameras;
- live video full screen;
- a doorbell pop-up.

Reuse the existing **bridge** (Node.js, in `bridge/` of the repo
`fishboyjr/webos-eufy`), which already handles eufy and the video. Only the
TV side is new. A Roku channel is written in **BrightScript + SceneGraph
(XML)**. None of the webOS app's HTML/JS can be reused, but its behaviour and
the lessons below carry over.

Also read `CLAUDE.md` (the webOS notes) and `bridge/README.md` in that repo.

## The bridge today (what the Roku app talks to)

The bridge runs on the user's always-on Mac mini as a launchd service, on port 8124.
- It logs in to eufy with `eufy-security-client`.
- Every request needs the bridge **token**: `?token=…` or `Authorization: Bearer …`.
- Logs are at `~/Library/Logs/eufy-tv-bridge.log`.

| Endpoint | What | Usable from Roku? |
|---|---|---|
| `GET /bridge/info` | name, version, eufy state, camera count | yes |
| `GET /api/camera_proxy/camera.<slug>?token=` | latest event picture (JPEG) | yes: Poster node |
| `GET /api/camera_proxy_stream/camera.<slug>?token=` | live MJPEG (multipart) | **no**: Roku Video can't play MJPEG |
| WebSocket `/api/websocket` | Home Assistant–style API: `auth` with the token, `get_states`, `subscribe_events` (`state_changed`) | awkward: BrightScript has no built-in WebSocket |
| WebSocket `/api/ws?src=camera.<slug>` | live fMP4 for MSE (send `{"type":"mse"}`) | **no** |
| `POST /api/app_log` | the TV app writes a line to the bridge log (`[app] …`) | yes: `roUrlTransfer.AsyncPostFromString` |

Cameras appear as `camera.<slug>` entities. Their attributes are
`friendly_name`, `model`, `serial_number`, `entity_picture`, and
`homebase: true` when the camera is on a HomeBase.
Events appear as `binary_sensor.<slug>_<kind>`:
- `motion`, `person`, `ring` (doorbell), and others;
- `state` is `on`/`off`;
- the bridge log shows each one as `[event] <camera>: <kind>`.

## What the bridge needs for Roku

1. **HLS live stream**: `GET /api/hls/camera.<slug>/index.m3u8?token=`.
   - Roku Video plays HLS (fMP4 or MPEG-TS segments, H.264), so this is the
     main piece of work.
   - Build it on the existing `SharedEncoder` in `bridge/lib/live.js`. It
     already re-encodes each camera once to H.264 at a fixed size, one
     fragment per keyframe (`-g fps`). Give it a second output: HLS
     segments plus a sliding playlist, e.g. 1 s segments and a list of 4–6.
     The simplest path is ffmpeg's `-f hls -hls_time 1 -hls_list_size 6
     -hls_flags delete_segments+independent_segments`, writing to a temp
     directory per camera.
   - Viewers are HTTP requests, not sockets. Count a viewer as active while
     it keeps fetching the playlist, and let the session idle-stop (the
     existing 10 s timer) once fetches stop.
   - Pass the token in the segment URLs, or the playlist and segments the
     player fetches won't be authorised.
2. **A way to get events without WebSockets.** Either:
   - REST `GET /api/states` (JSON, like Home Assistant) for the grid and
     polling, plus a long-poll `GET /api/events?since=<n>` that returns new
     events or times out after ~25 s; or
   - BrightScript `roStreamSocket` with a hand-written WebSocket client
     (harder; avoid).
3. **Opening the app on a ring (over another channel)**, through Roku's
   **ECP** (External Control Protocol, HTTP on port 8060):
   `POST http://<roku>:8060/launch/<channelId>?contentId=camera.<slug>&mediaType=live`
   - A sideloaded channel's id is `dev`.
   - This is the Roku counterpart of `bridge/lib/tv-launcher.js`.
   - If the channel is already running, the app gets the params as an
     `roInput` event (deep link), not a relaunch.
   - Add a `rokuHost` setting and a `test-roku` command like `bridge/bin/tv.js test`.
   - **To check on the user's Roku:** the ECP setting "Control by mobile
     apps" (Settings → System → Advanced system settings) must allow network
     access. "Limited" or "Disabled" blocks launch.
   - Launching takes over the screen. **Roku has no notification or toast
     API for channels**, and like webOS, a channel can't draw over another
     channel. Make launching on a ring opt-in, and say what it does.
4. Optional: `GET /api/cameras`, the camera list as plain JSON, to keep the
   Roku code simple.

Keep the webOS app working: add endpoints, don't change the existing ones.
Run both existing tests (below) before every commit.

## The Roku channel

- **Layout:** `manifest`, `source/main.brs` (makes the `roSGScreen`),
  `components/*.xml` with `*.brs`. Sideload a zip of these.
- **Screens:**
  - **Grid:** a `RowList` or `MarkupGrid` of `Poster`s showing
    `camera_proxy` pictures, refreshed every ~5 s. A HomeBase camera must
    never be live in the grid (see below).
  - **Full screen:** a `Video` node with `content.streamFormat = "hls"`,
    `live = true`, and the HLS URL. ◀▶ change camera, Back returns.
  - **Doorbell pop-up while the channel is open:** a small `Video` in a
    corner (portrait-shaped for the doorbell's tall picture, see below). It
    has a countdown that starts only once the video plays (`state =
    "playing"`), opens full screen on OK and closes on Back.
  - **Settings:** bridge URL and token. Use a `Keyboard`/`StandardKeyboardDialog`,
    or better, have the bridge's setup send them by ECP launch params, as it
    does for webOS (`bridge/bin/setup.js`). Store them in `roRegistrySection`.
- **Networking:**
  - All HTTP goes through a `Task` node (`roUrlTransfer` isn't allowed on
    the render thread).
  - For a LAN `http://` URL no certificate setup is needed.
  - Long-poll events in a Task loop.
- **Remote:** Roku remotes have ◀▶▲▼, OK, Back, Home, ↺ (instant replay),
  ✱ (options), ⏪⏯⏩. There are no colour or number keys. Map ✱ to
  Settings/Reload.
- **Developer setup:**
  - Enable Developer Mode on the Roku: Home ×3, Up ×2, Right, Left, Right,
    Left, Right. Set a password; the user name is `rokudev`.
  - Sideload at `http://<roku>` (web installer, digest auth) or with the
    CLI tools (e.g. `roku-deploy` from npm).
  - The debug console is on telnet port 8085. Unlike webOS, Developer Mode
    doesn't expire.
  - Write an `npm run roku:install` script that zips and uploads.
- **Testing in the cloud container:** there's no Roku emulator. Unit-test
  BrightScript with **brs** (`brs-engine` or `@rokucommunity/brs` on npm)
  where practical. Test the new bridge endpoints for real with the fake
  source: check the HLS with ffprobe, or play it in Chromium with `hls.js`.
  Tell the user that on-device behaviour is untested until they try it.

## Lessons from the webOS version that carry over

- **eufy's stream metadata lies** about picture size and codec. The doorbell
  sends H.265 labelled as H.264. The bridge already reads both from the
  stream (`probeSize`, `sniffCodec` in `live.js`); keep using that path.
- **Video Doorbell Dual S330:**
  - Its picture is 1600x2300 (two cameras stacked); the bridge scales it to
    752x1080. Show it with letterboxing (Roku Video does that by default),
    never cropped.
  - It sometimes switches codec, and its keyframes are rare: the first can
    take ~17 s. Allow ~35 s before declaring "no video", and show
    "Waiting for the camera…" meanwhile.
- **A HomeBase 2 streams one of its cameras at a time.** Starting another
  camera on it ends the current one. eufy-security-client does that itself:
  never send a stop right before a start. The bridge handles this
  (`LiveManager.session`). In the app: no live grid tiles for HomeBase
  cameras.
- **On a ring**, the bridge warms up the doorbell stream for 40 s
  (`prewarmSeconds`), so opening it gives a picture at once. With HLS, a
  late viewer just reads the current playlist.
- **Report video failures to the bridge** (`/api/app_log`) from the start.
  Almost every bug was found from the bridge log, and guesses without it
  were wrong more than once. Ask the user for the log early:
  ```
  grep -E "\[app\]|\[live\]|\[event\]" ~/Library/Logs/eufy-tv-bridge.log | tail -40
  ```

## Existing tests (run before every commit)

```
npm install && npm --prefix bridge install
node tools/smoke-test.js            # webOS app vs mock Home Assistant
node bridge/test/bridge-test.js     # bridge (fake cameras) + webOS app end to end
```

## The user

- Mac mini runs the bridge.
- eufy cameras: a Video Doorbell Dual S330, cameras on a HomeBase 2, and one
  camera on Wi-Fi by itself.
- They use a separate eufy account for the bridge.
- They prefer short, plain replies: what was wrong, the commands to run on
  the Mac, and what to try next. They paste terminal output back.
- Keep their personal details (email, serial numbers, IP addresses) out of
  commits and docs.
- Develop on the branch the session names. No pull requests unless asked.
