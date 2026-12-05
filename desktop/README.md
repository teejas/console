# Console Desktop · milestones 1–2

A macOS Apple Silicon Electron shell for the existing Console Voice dashboard.
Hold either Option key to talk; release to mute. Double-tap Option to latch the
mic on, and double-tap again to latch it off. Calls start muted. The menu bar
shows Off, Muted, Live Mic or Latched, with Show/Hide, Disconnect and Quit.
Closing the window hides it; Quit ends the app. Click Connect in the dashboard
so audio starts with a user gesture.

## Configure and develop (laptop only)

Use Node 22.18 or newer and Xcode Command Line Tools (`swiftc`). From this directory:

```sh
npm ci
mkdir -p ~/.config/console-desktop
cp config.example ~/.config/console-desktop/config.json
make test
make dev
```

Edit the local JSON before launching. `allowedOrigin` must be ONE exact origin,
without a trailing slash, path, query, credentials or automatic fallback:

- `http://127.0.0.1:4791` with an SSH forward to the voice server;
- `https://voice.example` as a placeholder for your private HTTPS endpoint.

For a forward, run this separately, substituting your own SSH host:

```sh
ssh -N -L 4791:127.0.0.1:4791 YOUR_MINI_HOST
```

The server stays bound to its loopback address. Configure server authorization
for the chosen HTTPS origin separately if using a proxy. The app neither starts
the server nor reads its API key. **The server must serve this version of
`voice/public/index.html`**: deploy the dashboard bridge changes to the server
before testing native controls. Updating only the laptop shell is insufficient.

`muteShortcut` defaults to `CommandOrControl+Alt+Shift+M` as a fallback when
Option monitoring is unavailable. It is not registered while PTT is working.
A modified letter, digit or function key can be configured, or `null` disables
this fallback. Restart after editing config. Registration failure appears in
the tray and dashboard. The fallback needs no Accessibility or Input Monitoring
permission; the tray and dashboard mute buttons also remain available.

`CONSOLE_DESKTOP_CONFIG=/absolute/path/config.json make dev` selects an alternate
config. `config.local.json`, dependencies, build output and certificate exports
inside this directory are gitignored. Never commit private origins or keys.

The macOS window uses `titleBarStyle: 'hiddenInset'` with `backgroundColor:
'#00000000'`, dark `under-window` vibrancy kept active when unfocused
(`nativeTheme.themeSource = 'dark'`), and full-window content so one continuous
frosted surface runs behind the inset traffic lights and content with no clear
title-bar seam. When running inside the desktop bridge, the dashboard adds top
clearance and a draggable top strip while keeping phone/browser layout
unchanged. Open **Settings…** from the tray menu or with **Cmd+,** to adjust
window translucency (`0` opaque to `1` clear glass, default `0.7`) and
push-to-talk options live without reconnecting an active call. Settings are
served strictly locally from `app://settings/` in an isolated nonpersistent
session and saved atomically (`0600`) to `~/.config/console-desktop/config.json`,
preserving `allowedOrigin` and `ptt.maxHoldMs`. The bundled offline page uses
the same translucent backdrop and drag strip with a readable frosted card.

## Microphone selection and recovery

Open **Settings… → Microphone** to choose an audio input, then Save settings.
**System default** is always first. Device labels come from the voice page's
`enumerateDevices()` results; labels may be unavailable until the first Connect
and microphone permission. The isolated Settings window receives only bounded
local device data over the existing trusted-frame IPC and never requests media.
The choice is stored as `microphone.deviceId` in the existing private config
(default `"default"`), preserving the other settings. Device IDs and labels are
not sent to the voice server or telemetry.

An explicit input uses `deviceId: { exact: ... }`. If it disappears, capture falls
back to System default with a visible note and keeps the saved preference so it
can return when the device becomes available. While connected, `devicechange`
refreshes the list and swaps the input with `RTCRtpSender.replaceTrack` if the
active input disappears or the system default changes. The peer connection,
call, data channel, speaker audio, and current mute/PTT state are preserved. Old
tracks stop only after a successful swap; stale streams arriving after selection
changes or disconnect are stopped.

An ended track or a source `mute` lasting five continuous seconds while the mic
is live triggers one automatic reacquisition. Intentional PTT muting does not
count as a source failure. A device/selection change starts a new recovery budget;
otherwise there is one automatic retry per call. Live capture and track-replacement
operations each have a ten-second deadline; late captures are stopped. A timed-out
replacement that later succeeds receives one fresh, bounded retry using the
latest preference, only if its stale track is still on the active sender. If recovery or replacement
fails, a persistent **Mic lost** notice asks the user to select another input or
reconnect. These checks rely on browser track/device events; they do not infer
capture failure from ordinary quiet audio.

Mock tests cover enumeration, hot-plug/default changes, disappearance and return,
source failure, permission denial, PTT changes during a swap, competing events,
late captures, config persistence, and the trusted IPC boundary. Bluetooth route
changes and the reported CoreAudio failure still need an operator-supervised
laptop check after deployment. This change does not restart the running app or
voice server. Before rolling desktop code back to a version without this option,
remove `microphone` from the persisted config; older builds reject unknown keys.

## Push-to-talk and Input Monitoring

The `ptt` config object has these defaults (milliseconds):

```json
{ "modifier": "either", "holdDelayMs": 180, "doubleTapMs": 300, "maxHoldMs": 60000 }
```

`modifier` accepts `left`, `right` or `either`. Activation delay accepts 50–1000
ms, the double-tap window 100–1000 ms, and maximum hold 1000–600000 ms. Activation
must be shorter than maximum hold. A tap must finish before activation; two
clean releases within the double-tap window toggle the latch. Activated holds
do not count as taps. With `either`, holding both Options counts as one hold,
ending only when both release.

A detected Option+other-key chord immediately mutes, clears any latch and
cancels that hold until Option releases. The activation delay prevents ordinary
fast typing chords from opening the mic. **Residual limitation:** a letter typed
more than 180 ms into a hold can follow a brief live moment (or after your
configured delay). A listener cannot predict a future key press. Live PTT uses
this accepted timing tradeoff rather than waiting until release to send audio.

The bundled Swift helper uses a passive `CGEventTap` and needs **Input
Monitoring**, not Accessibility. On the laptop, open System Settings → Privacy
& Security → Input Monitoring, add/enable the signed
`~/Applications/Console Desktop.app`, then quit and reopen it. If macOS lists a
responsible helper/terminal for a development run, that permission belongs to
that process; verify the final signed app at its fixed path. No automatic
permission-dialog control or Accessibility permission is used.

The helper keeps key identities inside Swift and emits only fixed
`ready`, `down`, `up` and `cancel` JSONL messages. It checks physical state about
every 100 ms to recover a lost release under Secure Keyboard Entry, re-enables
disabled taps, and enforces maximum hold. Polling never invents a new press.
The main-process state machine also enforces maximum hold with a monotonic clock.
Release normally mutes immediately; a missed release is recovered by polling.
Permission loss, helper output loss, a crash, navigation, disconnect or quit
resets PTT/latch state. Reconnecting always starts muted. Permission loss or
helper failure enables the configured fallback shortcut after muting.

The helper is built by `make swift-helper` and automatically before Forge dev
or packaging. It is copied to `Contents/Helpers/ptt-helper`, outside asar, before
Forge signs the complete bundle with the same identity and hardened-runtime
settings, and with no entitlements on the helper binary itself. It is launched
by absolute path with no shell, no inherited environment, and no unrelated key
or pointer data sent to JavaScript.

## Dev-mode self-update

In unpacked development runs (`!app.isPackaged`), the shell can watch its own
files and apply updates automatically without a manual quit. It is **off by
default** and never runs in packaged `.app` bundles.

Enable it either by adding `"devReload": true` to
`~/.config/console-desktop/config.json` or by passing `--dev-reload` on launch.
Turn it off by setting `"devReload": false` (or removing the key) and omitting
`--dev-reload`.

- Watches only the app's own local directories (`src/`, `main/`, `preload/`,
  `build/ptt-helper`, `package.json`), never remote input, with a 1.5 s
  debounce for multi-file extracts.
- Preload or bundled local UI changes re-read local assets and call
  `webContents.reloadIgnoringCache()`.
- Main-process changes save the current window position/size (`0600` in
  `userData/window-bounds.json`), stop the helper cleanly, and call
  `app.relaunch(); app.exit(0)`.
- Helper binary (`build/ptt-helper`) changes send `cancel`/`up` and reset PTT
  state before stopping the old helper and spawning the new binary so no key
  sticks down.
- Updates never interrupt an active call or held/latched PTT state: while busy,
  the shell shows `Update ready, applies after the call.` through the existing
  status channel and applies the update as soon as the call ends.

## Headless checks (Mini or laptop)

```sh
make test         # compile Swift, then node --test; pure modules and mocked preload
make test-canvas  # canvas security, view, CLI and server-store unit tests
make lint         # Node syntax checks, including the dashboard script
make check        # syntax, Swift compile and tests
make swift-helper  # compile only; never starts the listener
node --test ../voice/test/*.test.mjs
```

The voice suite uses fake providers and temporary loopback HTTP servers; it
needs permission to bind loopback ports. No test launches Electron, runs the keyboard listener or calls a
paid API. Electron, packaging and signing must run only on the laptop.

Dependencies are pinned and the lockfile is committed. The current Forge 8.0.1
build-tool chain pulls `node-gyp` 12.4.0 and `tar` 7.5.24, which npm audit flags
as high severity. This dependency is not shipped in the app. A tar 8 override
is incompatible with node-gyp's stream extraction API; update the upstream
build tools when they support the fixed major release. Do not force an audit
fix that breaks packaging.

## Local self-signed build (documented only; run on laptop)

Use one local code-signing identity across rebuilds. The following commands
create a private personal identity in the login keychain. OpenSSL asks for an
export password; `security import` asks for it again. macOS may ask you to
confirm keychain/trust changes. Keep the imported private key in your keychain.
Do not commit any certificate or private-key files.

```sh
umask 077
cert_dir="$(mktemp -d)"
cat > "$cert_dir/signing.cnf" <<'CERT'
[req]
prompt = no
distinguished_name = name
x509_extensions = signing
[name]
CN = Console Desktop Local Signing
[signing]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
CERT
openssl req -new -newkey rsa:3072 -nodes -x509 -days 3650 \
  -config "$cert_dir/signing.cnf" \
  -keyout "$cert_dir/signing.key" -out "$cert_dir/signing.pem"
openssl pkcs12 -export -name 'Console Desktop Local Signing' \
  -inkey "$cert_dir/signing.key" -in "$cert_dir/signing.pem" \
  -out "$cert_dir/signing.p12"
security import "$cert_dir/signing.p12" \
  -k "$HOME/Library/Keychains/login.keychain-db" -T /usr/bin/codesign
security add-trusted-cert -r trustRoot -p codeSign \
  -k "$HOME/Library/Keychains/login.keychain-db" "$cert_dir/signing.pem"
security find-identity -v -p codesigning
```

After verifying the identity was imported, remove the temporary private-key
exports:

```sh
rm "$cert_dir/signing.key" "$cert_dir/signing.p12"
```

Build/sign with Forge, then install at the same path every time. Quit the old
app before replacing it:

```sh
CONSOLE_DESKTOP_SIGN_IDENTITY='Console Desktop Local Signing' make build
mkdir -p "$HOME/Applications"
ditto 'out/Console Desktop-darwin-arm64/Console Desktop.app' \
  "$HOME/Applications/Console Desktop.app"
codesign --verify --deep --strict --verbose=2 "$HOME/Applications/Console Desktop.app"
codesign -d --entitlements :- "$HOME/Applications/Console Desktop.app"
codesign -dvv "$HOME/Applications/Console Desktop.app/Contents/Helpers/ptt-helper"
open "$HOME/Applications/Console Desktop.app"
```

Without the identity variable, Forge produces an unsigned development artifact.
Use the signed app at this fixed installation path for microphone/TCC checks;
`make dev` can attribute permission to the parent terminal. Reusing the identity
and path is intended to preserve TCC grants; verify that on the laptop. This
local build has no Apple notarization or auto-start installer.

Forge enables asar, the seven security fuses, hardened runtime and the supplied
`entitlements.plist` (audio input, JIT and unsigned executable memory). Local
signing disables Apple timestamping. Read installed fuse values without
launching the app:

```sh
npx --no-install @electron/fuses read --app "$HOME/Applications/Console Desktop.app"
```

## Laptop manual checklist

- [ ] Launch the signed app from `~/Applications/Console Desktop.app`. Missing
  or malformed config shows a clear startup error. The configured dashboard
  loads, and a second launch focuses the existing app.
- [ ] With DevTools closed, verify the single continuous translucent surface
  from behind the inset traffic lights through the content over light and dark
  desktop backgrounds, both focused and unfocused. Check dragging via the top
  strip, clickable header buttons, traffic-light controls, resizing and
  Show/Hide. Stop the server and check that the offline page matches the same
  surface and keeps its text and Retry dashboard link readable. Electron
  documents transparency limitations while DevTools is open; validate the actual
  appearance on the laptop with DevTools closed.
- [ ] Click Connect. The macOS microphone prompt identifies the app and its
  usage description. Audio works after approval. Denial remains denied until
  changed in System Settings. A video or combined audio/video capture request
  is denied, along with subframes and unrelated permissions.
- [ ] Enable Input Monitoring for the signed app and reopen it. With another
  app focused, hold either Option longer than 180 ms: the track unmutes and
  `session.input_audio.unmute` is sent. Release: both the track and provider
  mute, with no release tail. Repeat with the window hidden and each Option key.
- [ ] Two quick clean taps latch on; another double-tap latches off. The tray
  must show Latched while the mic is latched, and Muted after unlatching.
  Long/activated holds must never accidentally latch. Change the modifier side
  and timing settings in local config, restart and verify each choice.
- [ ] Type Option+letter, Option+other-modifier, and Option+click/drag chords:
  pending PTT cancels, no latch is created, and no keys, text, or pointer
  coordinates appear in helper output. Also test the documented late-letter case
  after activation: it must immediately mute/cancel.
- [ ] Test with Caps Lock on (keycode 57 may read as held in physical key state
  and cancel every Option hold; verify whether Caps Lock blocks PTT on the laptop).
- [ ] Hold through Secure Keyboard Entry and release: polling must remute within
  about 100 ms. Also test a chord cancel inside a Secure Input field. Hold past
  `maxHoldMs`: automatic release must stay muted until the physical key releases
  and a new clean hold starts. Repeat after sleep.
- [ ] Revoke Input Monitoring or terminate the helper while held/latched: the
  mic must mute and a warning appear. The fallback Cmd+Alt+Shift+M then toggles
  mute globally. Reserve that combo in another app to verify its warning.
  Re-enable Input Monitoring and reopen: the fallback is unregistered and
  Option PTT returns. Muting does not end session usage.
- [ ] Check the four tray icons/labels: Off, Live Mic, Muted and Latched. Window close
  hides the page without ending the call; tray Show restores it. Disconnect
  ends the call; the dashboard can then start a new one.
- [ ] Open Settings via tray **Settings…** and via **Cmd+,**. Drag the
  translucency slider across `0..1` and confirm both endpoints stay readable,
  native vibrancy turns off at `0`, and changes apply live to the dashboard
  without dropping an active voice call. Change Option key side, activation
  delay, double-tap window and fallback shortcut, save, and verify they apply
  live, persist to `~/.config/console-desktop/config.json` with mode `0600`,
  and preserve `allowedOrigin` and `ptt.maxHoldMs`.
- [ ] In a laptop development session, use DevTools (View → Toggle Developer Tools) to try an off-origin link, redirect, frame navigation and popup,
  including a different port or scheme. They must be blocked; no external
  browser opens. Verify `window.require` is absent and the frozen
  `window.consoleVoiceDesktop` has only `onCommand`, `reportState`,
  `getCapabilities`, `getAppearance` and `onAppearance`. Verify remote, foreign,
  and offline frames cannot open or write Settings. A same-origin non-dashboard
  navigation resets the tray; Open dashboard restores the dashboard.
- [ ] Quit mid-call via the tray and via Cmd+Q. The renderer sends
  `session.close` and confirms `session.closed` before exit. Also quit while
  connecting and while a disconnect is already pending. On provider/network
  failure, exit is bounded to 25 seconds and closure is logged as unconfirmed.
- [ ] Start with the server/forward unavailable: the bundled offline page
  appears. Restore the server, click Retry dashboard, then Connect. During an
  existing call, stop the server long enough for two failed health checks
  (5-second interval, 3-second check timeout). The app attempts graceful close
  before showing offline, with at most another 25 seconds of waiting. Restart
  the server and retry; no call starts automatically and no origin changes.
- [ ] Rebuild with the same identity and replace at the fixed path. Verify
  microphone permission remains usable and the installed entitlements/fuses
  have the expected values.

### Isolated canvas Electron acceptance test

Run `npm ci` in `desktop/`, then `npm run test:canvas-e2e`. Playwright 1.65.2
launches the pinned Electron 45.6.0 against the actual canvas manager, host,
preload and security guards. The fixture uses only port 4799, temporary voice
state and a temporary Electron profile, with a static dashboard and no voice
or microphone hooks. It fails if port 4799 is already occupied.

The test asserts that a preseeded canvas opens no iframe, a live render opens
exactly one sandboxed iframe, and local dismissal survives reconnect snapshots
and data events. A display is required; on Linux use
`xvfb-run -a npm run test:canvas-e2e`. This command is separate from the mocked
unit suites and does not use the signed-in dashboard.

### Canvas window layout

The canvas overlays the full window height without resizing the native window
or changing the dashboard's bounds. Drag the 12 px grip at the left edge (or
focus it and use Left/Right) from 360 px to the window width; within 40 px it
snaps to full width. The single full-screen button and a double-click on the
grip toggle back to the last non-full width. A light scrim dims the dashboard
above 900 px, except at full width. Collapse leaves a 32 px tab at the right.

The default width is 531 px. The chosen non-full width and explicit full-screen
mode are saved under `canvas` in the existing desktop config for the app's
single window.
Window resizes clamp only the displayed width; growing restores the chosen width.
Resizing never changes or saves the preference or full-screen mode. Drag-end and
toggle actions save settings. The visual scrim passes clicks through to the dashboard.
Drag capture also clears on blur, renderer failure or unresponsiveness, and
10 seconds without movement.
The tab strip is one 38 px row with reload, full-screen and collapse controls;
pin and close appear on the active tab. The sandbox and CSP are unchanged.

### Sandboxed Canvas (M3a)

- [ ] Render a "Top 5 Todos" view via `voice/bin/canvas.mjs render` and update
  its bound fields via `voice/bin/canvas.mjs set-data`; verify `[data-bind]`
  nodes update via `textContent` without reloading the iframe and the trusted
  host chrome displays the single tab strip with active-tab Pin/Close, reload,
  full-screen and collapse controls.
- [ ] Render hostile HTML testing `fetch()`, `new RTCPeerConnection()`,
  `top.location`, `window.parent`, `eval()`, `require()`, `getUserMedia()`,
  `<meta http-equiv="refresh">` self-navigation (both external URLs and
  `app://canvas-frame/*`), loopback proxy bypass (`http://127.0.0.1:4791/` /
  `http://localhost:4791/`), and DNS prefetch (`<link rel="dns-prefetch">`):
  every hostile call fails inside the sandboxed `app://canvas-frame/<id>`
  iframe while a live Voice call stays up.
- [ ] Kill both the canvas host renderer process and the canvas iframe (OOPIF)
  renderer process while a Voice call is active: the canvas recovers
  automatically without waiting for the next render and the Voice call stays up
  without dropping audio.
- [ ] Verify opening the canvas overlays the dashboard without reflow. Drag
  across the generated iframe, snap within 40 px of full width, toggle full
  screen twice (also double-click the grip), and collapse/expand the edge tab.
  Resize the window, check the scrim above 900 px, and relaunch to confirm the
  chosen width is restored.
  Verify the panel keeps the user's selected tab across snapshots,
  does not auto-open previously stored canvases on load or reconnect, and opens
  canvases only when rendered while connected (keeping already-open tabs synced
  across reconnects). If the server does not yet expose `/api/canvas` (404),
  the canvas panel remains hidden (0 px) and quiet.

## Security and API details

The Voice session is dedicated to the dashboard. All three renderer navigation
hooks allow only its exact origin; popups, webviews, downloads and screen capture
are denied. The offline protocol serves exactly `app://offline/` and has no
permission or IPC privileges. The local Settings window runs in a separate
nonpersistent session serving only `app://settings/` with a strict CSP (no
inline scripts or styles), denies all permissions/popups/downloads, and requires
exact Settings webContents, main frame, `app://settings` origin and exact URL
for its IPC channels. The renderer is sandboxed with Node integration disabled,
context isolation enabled, and an enforced CSP.

Both media permission handlers validate the main frame, the Voice webContents
identity and the exact configured origin. Electron's check callback uses
`details.mediaType === 'audio'`; its request callback uses exactly
`details.mediaTypes === ['audio']`. The OS prompt runs only after that guard.
Every incoming IPC message also validates sender identity, main-frame identity
and effective origin. The preload discards IPC event objects and exposes no
raw IPC or filesystem API.

The renderer remains the source of mic state. Quit commands receive a private
internal acknowledgement through the same three-method bridge; they only claim
closure when the existing disconnect path confirms it. Generated canvases render
in a separate `WebContentsView` backed by the ephemeral `canvas-sandbox`
partition (dead proxy `127.0.0.1:0`, `disable_non_proxied_udp`, deny-all
permissions, `onBeforeRequest` external-URL block), serving trusted chrome from
`app://canvas-host/` (`script-src 'self'`) and each canvas from
`app://canvas-frame/<id>` (`sandbox allow-scripts`, `webrtc 'block'`). The shell
does not implement auto-updates or login items.

Primary API references: [Electron security](https://www.electronjs.org/docs/latest/tutorial/security),
[permissions](https://www.electronjs.org/docs/latest/api/session),
[navigation](https://www.electronjs.org/docs/latest/api/web-contents),
[Forge fuses](https://www.electronforge.io/config/plugins/fuses),
[signing options](https://github.com/electron/osx-sign/blob/v2.2.0/src/types.ts),
[tar 8 migration](https://github.com/isaacs/node-tar/blob/main/CHANGELOG.md),
[Electron 45 window options](https://github.com/electron/electron/blob/v45.6.0/docs/api/structures/base-window-options.md),
[macOS transparent window controls](https://github.com/electron/electron/blob/v45.6.0/shell/browser/native_window_mac.mm#L226-L252),
[transparency limitations](https://www.electronjs.org/docs/latest/tutorial/custom-window-styles#limitations),
[Apple Input Monitoring](https://developer.apple.com/videos/play/wwdc2019/701/).
