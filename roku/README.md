# Eufy Cam Viewer for Roku

A Roku channel for your eufy cameras. It uses the same eufy TV bridge as the
LG app: the bridge on the Mac does the eufy login and the video, and the
channel only shows it.

- **Grid** of cameras with their latest pictures (refreshed every 5 s).
- **OK** on a camera: live video full screen. **Left / Right**: other camera.
  **Back**: grid.
- **Doorbell ring while the channel is open:** live pop-up in the corner.
  **OK** makes it full screen; **Back** closes it. Motion and person events
  show the camera's picture (can be turned off in Settings).
- **Ring while you're watching something else:** the bridge switches the
  Roku to the channel, on the doorbell, live. Roku doesn't let a channel show
  a notification or draw over another channel, so this replaces what you
  were watching. To turn it off, set `rokuLaunchOn: []` in the bridge config.
- **\*** (options key): Settings. **Replay** key: reload.
- **Sound** plays in full screen (OK mutes it). The pop-up is silent.

## Set up (once)

1. **Developer Mode on the Roku.** With the Roku remote, press
   **Home ×3, Up ×2, Right, Left, Right, Left, Right**. Accept, choose a
   password (the user name is `rokudev`), and let the Roku restart. Note the
   address it shows, or find it at Settings → Network → About.
2. **Let the Mac control the Roku.** On the Roku: Settings → System →
   Advanced system settings → Control by mobile apps → Network access:
   **Default** (or Permissive).
3. **On the Mac**, in the `webos-eufy` folder (use your Roku's address):
   ```
   git pull
   npm run roku:install -- 192.168.1.30
   npm run roku:setup -- 192.168.1.30
   node bridge/bin/service.js restart
   ```
   - `roku:install` packages the channel and installs it. It asks for the
     Developer Mode password; `ROKU_PASSWORD=…` in front skips the question.
   - `roku:setup` sends the bridge's address and token to the channel, and
     remembers the Roku for rings (`rokuHost` in the bridge config).
4. **Test a ring:** `npm run roku:test -- doorbell` opens the channel live on
   the camera named Doorbell. Use another camera's name to test that one
   (lower case, spaces as `_`, e.g. `front_door`).

The channel stays installed: unlike LG's, Roku's Developer Mode doesn't
expire. After an update, run `npm run roku:install` again (the address is
remembered).

## If something doesn't work

The channel writes its video problems to the bridge log, as `[app] roku: …`
lines. Run this on the Mac and send the output:

```
grep -E "\[app\]|\[live\]|\[hls\]|\[event\]|\[roku\]" ~/Library/Logs/eufy-tv-bridge.log | tail -40
```

- `[roku] could not open the channel: Roku answered 403`: allow network
  access in step 2.
- Full screen says "Still waiting for the camera…": the doorbell can take
  about 20 s to send its first picture, and the channel tries again by itself.
- Live video is a few seconds behind: that's the Roku's buffering of HLS.

## For developers

- Channel source: `manifest`, `source/main.brs`, `components/` (SceneGraph
  XML with BrightScript). `npm run roku:package` builds `dist/eufy-roku.zip`.
- The channel talks to the bridge's `/api/cameras`, `/api/events`
  (long-poll), `/api/hls/…` and `/api/app_log` (see `bridge/lib/server.js`
  and `bridge/lib/hls.js`). The ring launch is `bridge/lib/roku-launcher.js`.
- Validate the code with BrighterScript: `npx -p brighterscript bsc --rootDir roku --createPackage false`.
- Debug console: `telnet <roku> 8085`.
