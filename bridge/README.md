# eufy TV bridge

Runs on an always-on Mac (or any computer with Node.js). It signs in to your
eufy account and gives the **Eufy Cam Viewer** TV app:

* the camera list, with each camera's latest event picture,
* motion, person, pet, vehicle, sound, package and doorbell events, for the
  TV pop-ups,
* live video from any camera, RTSP or not, including battery cameras and
  doorbells,
* daily renewal of the TV's Developer Mode, and a banner on the TV when it
  is running low.

No Home Assistant and no Docker needed. It uses
[eufy-security-client](https://github.com/bropat/eufy-security-client), the
library [eufy-security-ws](https://github.com/bropat/eufy-security-ws) is built
on, in a single process.

```
eufy cameras ─(P2P / cloud)─► bridge on the Mac ─(LAN: events, pictures, fMP4 / MJPEG)─► TV app
```

## Install on the Mac mini

1. **Node.js 24 or newer** and **ffmpeg** (`ffmpeg` also installs
   automatically with `npm install`; Homebrew's is used if present):

   ```sh
   brew install node ffmpeg
   ```

2. Get the code and install:

   ```sh
   git clone https://github.com/fishboyjr/webos-eufy.git
   cd webos-eufy
   npm install            # ares-cli for the TV, setup tools
   npm run bridge:install # the bridge's own dependencies
   ```

3. Run the setup:

   ```sh
   npm run bridge:setup
   ```

   It asks for your eufy email, password and country, then:

   * logs in once and lists your cameras. If eufy sends a verification code,
     type it in; if it asks for a captcha, the image opens and you type the
     characters;
   * offers to renew the TV's Developer Mode every day (reads the token from
     the TV, which must be on and set up with `ares-setup-device`);
   * installs the bridge as a background service that starts at login and
     restarts if it stops;
   * sends the bridge's address and token to the TV app.

4. **Keep the Mac awake**: System Settings → Energy → turn on *Prevent
   automatic sleeping when the display is off*. If macOS asks whether `node`
   may accept incoming network connections, choose **Allow**.

**Use a second eufy account** if you can. eufy allows one app session per
account, and signing in from the bridge can sign your phone out. Create
another account, share your cameras to it from the eufy app (*Settings →
Sharing*), and use that one here.

## Day to day

| | |
|---|---|
| Status page (on the Mac) | <http://localhost:8124> — eufy login state, cameras, Developer Mode, TV token |
| Service status | `npm run status` (in `bridge/`) |
| Restart / stop | `node bin/service.js restart` · `npm run uninstall-service` |
| Logs | `~/Library/Logs/eufy-tv-bridge.log` |
| Settings file | `~/Library/Application Support/eufy-tv-bridge/config.json` (owner-only) |

If eufy asks for a new verification code later (for example after a password
change), the status page shows a box to type it in.

## Settings

`config.json` holds:

| Key | Default | |
|---|---|---|
| `port` | `8124` | Port the TV connects to |
| `token` | random | The TV app's password for the bridge |
| `eufy.username`, `eufy.password`, `eufy.country` | | eufy account |
| `maxLivestreamSeconds` | `600` | eufy stops a stream after this; the bridge restarts it while you watch |
| `idleStopSeconds` | `10` | Keep a stream open this long after you stop watching |
| `transcodeH265` | `true` | Re-encode H.265 cameras to H.264 for the TV (VideoToolbox on a Mac) |
| `ffmpegPath` | auto | Use a specific ffmpeg |
| `devModeToken` | | LG Developer Mode session token; renewal is off when empty |
| `devModeRenewHour` | `4` | Hour of the daily renewal |
| `notifyOn` | `["ring"]` | Events that show a TV notification over any app (live TV, Netflix, …). Add `"person"`, `"motion"`, … or `[]` for none |
| `notifyStyle` | `"toast"` | `"toast"`: small notification. `"alert"`: a box with **View** / **Dismiss** |
| `alertSeconds` | `30` | Close an alert by itself after this long if nobody answers it (`0` = never) |
| `prewarmSeconds` | `40` | Start the camera's stream when its notification appears and keep it up this long, so View shows video sooner (`0` = off) |
| `notifyPicture` | `false` | Attach the camera picture to toasts (many recent TVs can't show it) |
| `launchOn` | `[]` | Events that switch the TV to the Eufy app for a live pop-up (leaves what you were watching) |
| `transcode` | `"auto"` | `"auto"` re-encodes video on the Mac when it has a hardware encoder (keeps the picture steady when a camera changes size mid-stream), `"always"`, or `"never"` |
| `tvHost`, `tvDevice` | from ares-setup-device | The TV's address / ares-cli name |

Restart the service after editing: `node bin/service.js restart`.

## How it behaves

* **Battery cameras stay asleep** until you open them. The grid shows each
  camera's latest event picture. A motion pop-up shows the event picture;
  a **doorbell ring** pop-up goes live. Press OK for full-screen live video.
* **Over other apps you get a TV notification.** webOS doesn't let an app
  draw over another one, so when the doorbell rings while you're watching
  something else, the bridge asks the TV to show a notification with the
  doorbell's picture. Select it (or open Eufy Cam Viewer) to watch live.
  While the Eufy app is on screen it shows its own live pop-up instead.
  Pair the bridge with the TV once: `npm run bridge:pair-tv` at the repo root,
  then choose **Allow** on the TV. `npm run bridge:test-tv` sends a test.
  Toasts go away after about 5 seconds (the TV decides); for a box that
  stays until you choose View or Dismiss (closed after `alertSeconds`), run
  `node bridge/bin/tv.js style alert` and restart the bridge.
  Notifications are text only by default: recent LG TVs never answer one
  with a picture and then stop showing notifications for a while. To try
  pictures on your TV: `node bridge/bin/tv.js test picture`, and if that
  shows, set `notifyPicture: true` (`notifyPictureWidth`, default 160).
  Every event is written to the log as `[event] <camera>: <kind>`.
  Why not live video over other apps? webOS gives a launched app the whole
  screen. `npm run overlay-test` (repo root) tries a transparent window and
  the overlay, floating and popup window types: on a 2025 webOS TV in
  Developer Mode all four showed on a plain screen, with the show gone.
* **One eufy stream per camera**, shared by the pop-up, full screen and any
  other TV. It stops 10 seconds after the last viewer leaves.
* **A HomeBase streams one of its cameras at a time.** Opening a second
  camera on the same HomeBase stops the first (a ring pop-up takes over
  from a camera you were watching). With live grid tiles, cameras on a
  HomeBase show snapshots; cameras that connect over Wi-Fi by themselves
  stay live.
* The TV app writes its video problems to this log as `[app] …` lines.
* **Roku:** the same bridge serves the Roku channel (`roku/README.md`):
  live HLS, a JSON camera list and events, and on a ring it switches the
  Roku to the channel (`rokuHost`, `rokuLaunchOn`).
* Live video reaches the TV as fragmented MP4 (MSE), or MJPEG as a fallback.
  **Sound**: the camera's audio comes along (AAC). Full screen plays it
  (OK mutes); pop-ups stay silent. `audio: false` in the config turns it off.
* **Security**: anything on your network that has the token can see your
  cameras, so treat it like a password. The status page answers only on the
  Mac itself, or with `?token=`. Don't expose port 8124 to the internet.

## Development

```sh
npm run fake    # bridge with three fake cameras (needs ffmpeg with libx264)
curl 'http://localhost:8124/fake/event?camera=front_door&kind=ring'
npm test        # app + fake bridge end-to-end in headless Chromium
```

The bridge serves the same small API the app uses with Home Assistant (the
WebSocket API's states and events, `camera_proxy` pictures, and go2rtc's MSE
WebSocket), so the app needs no separate code path. See `lib/server.js`.
