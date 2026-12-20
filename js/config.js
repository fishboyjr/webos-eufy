/*
 * Default settings. Everything here can also be changed on the TV in
 * Settings (stored in localStorage, which wins over this file).
 *
 * Typing a long-lived token with a TV remote is painful, so you can
 * pre-fill it here before packaging. If you do, keep the .ipk private:
 * the token gives full access to your Home Assistant.
 */
window.EUFY_VIEWER_DEFAULTS = {
  // What the app connects to:
  //   'bridge' - the eufy TV bridge (bridge/ folder) on an always-on Mac or PC
  //   'ha'     - Home Assistant with the eufy_security integration
  // haUrl / haToken below are then the bridge's URL and token.
  backend: 'bridge',

  // Home Assistant base URL as the TV sees it (LAN address, no trailing slash).
  haUrl: '',            // e.g. 'http://192.168.1.10:8123'

  // Profile > Security > Long-lived access tokens. An admin user's token
  // lets the app read the entity registry to pair sensors with cameras.
  haToken: '',

  // Optional go2rtc server for WebRTC / MSE (low latency).
  // The go2rtc add-on listens on :1984. Needs `api: origin: "*"`.
  go2rtcUrl: '',        // e.g. 'http://192.168.1.10:1984'

  // Order in which stream methods are tried when a camera is opened.
  streamOrder: ['webrtc', 'mse', 'hls', 'mjpeg', 'snapshot'],

  // Grid tiles show refreshed snapshots (cheap) or 'live' MJPEG.
  gridMode: 'snapshot',
  gridRefreshSeconds: 5,
  gridColumns: 0,       // 0 = automatic

  // Only show these cameras (entity ids), in this order. Empty = all cameras.
  cameras: [],

  // Per-camera overrides, keyed by entity id:
  //   go2rtc: stream name in go2rtc.yaml (default: entity id without "camera.")
  //   name:   display name
  //   start / stop: services to call when opening/closing the live view.
  // Example:
  //   'camera.front_door': { go2rtc: 'front_door', name: 'Front door' }
  cameraOptions: {},

  // eufy cameras on the eufy_security integration only stream on demand.
  // When a camera comes from that integration these services are called
  // with the camera as target. Set to '' to disable.
  startService: 'eufy_security.start_p2p_livestream',
  stopService: 'eufy_security.stop_p2p_livestream',

  // Motion / doorbell pop-ups while the app is open.
  popupEnabled: true,
  popupSeconds: 30,
  // Entities whose state turning "on" (binary_sensor) or changing (event.*)
  // pops up the matching camera. Empty = detect automatically: binary
  // sensors with motion/person/ring/doorbell in their id that share a device
  // (or a name prefix) with a camera.
  popupTriggers: {},    // e.g. { 'binary_sensor.front_door_ringing': 'camera.front_door' }
  // Live video in the pop-up instead of the event picture: true, false, or
  // 'auto' = always with Home Assistant; with the bridge only for doorbell
  // rings, because each live view wakes a battery camera.
  popupLive: 'auto',

  // An automation can fire this HA event to pop up any camera:
  //   event: eufy_viewer_show   event_data: { entity_id: camera.front_door }
  popupEventType: 'eufy_viewer_show',

  // Settings > "Set up from your phone": the QR code imports this script
  // blueprint into Home Assistant through a My Home Assistant link.
  // Point it at your fork if you change the app id.
  setupBlueprintUrl: 'https://github.com/fishboyjr/webos-eufy/blob/HEAD/homeassistant/blueprints/script/eufy_viewer_setup.yaml',

  // Developer Mode expiry warning. The sensor comes from
  // homeassistant/packages/webos_devmode.yaml (hours left). A banner shows
  // in the top bar when fewer than devModeWarnHours remain. '' disables it.
  devModeSensor: 'sensor.lg_webos_dev_mode_remaining',
  devModeWarnHours: 72
};
