# On-device checklist

Everything below runs on the phone itself: Termux sends HTTP to `127.0.0.1:9318`, the
`axbridge` accessibility service acts on the UI. No root, no adb, no PC.

## 1. Install

```sh
# built by CI, already copied here after `gh run download`
ls -l /sdcard/Download/axbridge/app-debug.apk

termux-open /sdcard/Download/axbridge/app-debug.apk
```

Confirm the install in the system dialog (allow "install unknown apps" for Termux if
asked). Verify:

```sh
pm list packages | grep dev.axui.bridge
# package:dev.axui.bridge
```

## 2. Enable the service

1. Open **axbridge** once.
2. Copy the 16-hex token shown on the screen.
3. Settings → Accessibility (MIUI: Settings → Additional settings → Accessibility →
   Downloaded apps) → **axbridge** → On.
4. The screen should now say *Accessibility service: connected*.

While the service is enabled the bridge listens on `127.0.0.1:9318`. Disabling the
service (or force-stopping the app) closes the port.

### Stopping automation

There are three equivalent off switches:

1. `ax disable` from Termux (or the `ax_service {op:"disable"}` MCP tool) — the remote switch. It answers
   immediately, then closes the port and disables the service. It exits 0 once
   `/health` stops answering (already off is also 0), 1 if still reachable after 3 s,
   and 3 if the token is rejected.
2. **Stop** on the ongoing `axbridge` notification.
3. Settings → Accessibility → axbridge → Off.

All three remove the foreground notification and close the port; re-enable from
Settings (or set `enabled_accessibility_services` again over adb) to start the bridge.
While a HUD run is active, its **Abort** button stops only the client loop; it does not
disable the bridge.

### Foreground service and overlay

The accessibility service enters the foreground on connect and keeps a low-importance
notification (`axbridge`, "Accessibility bridge connected") alive. The foreground
notification is what keeps background activity launches permitted on modern Android;
without it, `launch` from a system screen can be blocked. On Android 13+ the notification
itself needs `POST_NOTIFICATIONS`; a denial hides it but does not stop the service.

Separately, axbridge asks for **Display over other apps** (`SYSTEM_ALERT_WINDOW`) as an
explicit background-activity-launch exemption. Tap **Allow launching apps** in the app,
then enable axbridge in the system list. Without the grant, `launch` still retries,
presses HOME and re-issues the intent, but may time out on some system screens. Without
the foreground notification (service disabled or killed), the HTTP port is closed as
well.

`GET /health` reports both states as `overlay` and `foreground`; `ax status` prints them
on one line and `ax doctor` warns when either is off. Neither is a hard failure — tapping
and typing work without them — but `launch` reliability depends on both.

`/health` also carries `notifications` with `enabled`, `channel`, `importance` and
`importanceName`; `ax status` adds a `notify … channel=…` line when the bridge sends it.
Use it to tell a denied `POST_NOTIFICATIONS` grant (`enabled:false`) from a removed or
OEM-suppressed channel. The channel is created at `IMPORTANCE_LOW`; some OEMs collapse or
hide low-importance ongoing notifications even when the grant is present, which is not a
service failure. `ax doctor` does not require the notification.

### Input lock (blocking user touches)

`ax lock on` paints a full-screen, dark overlay over the current app and switches the
ongoing notification to "Input locked — automation running" with an **Unlock** action.
The overlay prefers the accessibility-overlay window type (no extra permission) and falls
back to the `SYSTEM_ALERT_WINDOW` application overlay; if neither is accepted the op fails
with `unsupported`. `ax auto --lock` and `ax flow run --lock` wrap a run the same way and
unlock in a `finally` (including errors and SIGINT/SIGTERM). `--no-lock` wins over
`--lock`; a refused lock fails the run.

- **Immediate.** `lock` is answered off the device-op queue, like `disable`: the response
  is written only after the window manager has accepted the overlay, so `locked:true` in
  that one response means the overlay is already installed. A queued `open` or `act --steps`
  can never make the lock land after the first actions. Repeating `lock on` while locked
  serializes on the main thread only to re-check the overlay, does no window work, and
  just bumps `expiresAt` (and the message).
- **Manual triggers:** the ongoing notification's action reads **Lock 1 min** while
  unlocked and **Unlock** while locked (next to **Stop**); the axbridge app screen has
  **Block input (1 min)** and **Unlock input** buttons with an "Input: locked/not locked"
  line. The app buttons send an app-scoped broadcast to the service and show "service not
  running" instead of crashing when the service is off.
- **Emergency unlock paths:** the overlay's **Unlock** button, the notification's
  **Unlock** action, `ax lock off` from Termux, or hardware Back/Home (the overlay is not
  focusable and does not grab the system keys). The overlay also auto-expires after
  `--timeout` (default 5 minutes, max 10 minutes); repeating `lock on` refreshes it. The
  overlay disappears when the service stops or unbinds.
- **What still works while locked:** accessibility node actions — `ax act click`,
  `setText`, node `scroll` (including `ax auto`'s scroll-to-find, which now uses node
  scroll and only falls back to a swipe when unlocked), and flows that click/type nodes.
  A locked node click whose `ACTION_CLICK` fails retries the nearest clickable ancestor.
- **What fails while locked:** `ax act swipe`, `ax act gesture`, `ax act click --at`, and any click
  that would fall back to coordinates — the bridge returns `code:"locked"` with
  "gestures are unavailable while input is locked" or "coordinate clicks are unavailable
  while input is locked". `ax auto`'s explicit `swipe`/`swipe up|down` goal fails fast with
  the same message; `scroll up|down` goals use node scroll instead. Flow `swipe` steps
  fail with the same clear error.
- Locking is a convenience against accidental taps, not a security boundary: a user can
  always disable the accessibility service from system settings.

### HUD and Abort (stopping a run without disabling the bridge)

`ax auto --app` and `ax flow run --app` show a small floating bar at the top of the
screen: `ax: <status>` plus an **Abort** button. It appears after the app launch, follows
each step (`step i/n: action target`), and is removed when the run ends, fails, is
aborted, or the service stops. `--hud` enables it for a run; plain runs do not show the HUD. `--no-hud` turns it off.

The HUD is separate from the input lock: it occupies only its own wrapped bounds, so taps
outside it reach the app normally, and it can coexist with the full-screen lock. It is
never focusable and never becomes the tree root, so selector lookups still target the app.

Tapping **Abort** sets the device abort flag, changes the bar to `ax: aborting…`, and
removes the input lock so the user is not trapped. The client polls `abort` before every
step and roughly every 300 ms while the run is active (including waits); on an abort it stops, prints `aborted by user`,
exits 1 (`code:"aborted"`), removes the HUD, and clears the flag. Unlocking through
`ax lock off`, the overlay **Unlock** button, or the notification **Unlock** action while
the HUD is showing also aborts the run and removes the HUD. The bar auto-hides after
10 minutes (refreshed per step), so a crashed client leaves at most a 10-minute orphan overlay.

### Idle event mode (CPU and memory)

The accessibility service only needs continuous UI events while someone is watching.
It runs with the configured `typeAllMask` event mask while any HTTP request is in flight,
an `/events/stream` is open, the HUD is shown, or the input lock is active. After the last
client activity it keeps that mask for 5 s (so a polling recorder that just finished one
request still sees the next event), then switches to `TYPE_WINDOW_STATE_CHANGED` only.

In idle mode a window-state change still updates the foreground package/activity used by
`/health` and `ax status`, but the bridge does not inspect the node tree, compute the UI
hash, or append `ui`/`app`/input events to the ring; `configuration` events still append.
That removes the per-event tree walk and the continuous 250 ms coalescing work while
Termux is not talking to the phone. A new request, stream, HUD or lock restores the full
mask immediately.

Toast and posted-notification text is captured as best-effort `notification` events
(`{"pkg":"...","text":"..."}`) only while that full mask is active; the idle mask stays
`TYPE_WINDOW_STATE_CHANGED`, so nothing is recorded while idle. This uses the ordinary
accessibility event, not a `NotificationListenerService`. The text may contain sensitive
content (message bodies, one-time codes), and notification events are not a source for
`waitIdle`.

Foreground tracking in idle therefore depends on `TYPE_WINDOW_STATE_CHANGED`. Apps that
render through a `SurfaceView` or game loop without window-state changes keep the last
observed package/activity in `/health` until the next state change.

The HTTP worker pool also starts with two workers, grows on demand up to 32, and lets
idle workers time out after 60 s, so an idle bridge keeps fewer live threads and stacks.
SSE heartbeats are sent every 30 s while the event ring is quiet.

## 3. Pair and verify

```sh
ax connect         # probe, start/open axbridge, import the token, save config
ax status          # server/service/package/sdk/model
ax doctor          # config, /health, service, ping
bun scripts/smoke.ts --click   # health -> ping -> tree -> click first clickable
```

`ax connect` is the one-command path. On the phone it probes `127.0.0.1:9318`, starts
MainActivity through `am` when the port is closed, and saves a working URL+token. It never
changes secure settings locally; if the accessibility service is off it explains the
one-time Settings > Accessibility step and exits 3.

From a PC with `adb`:

```sh
ax connect --adb <serial>                       # forward, probe, import (debug APK)
ax connect --adb <serial> --install app-debug.apk
ax connect --adb <serial> --install app-debug.apk --enable-service
```

One attached device is selected automatically; pass `--adb SERIAL` when several are
attached. `--install` runs `adb install -r`. `--enable-service` appends the axbridge
component to the existing `enabled_accessibility_services` value (never replaces other
services), sets `accessibility_enabled=1`, and opens MainActivity. The token is imported
from `shared_prefs/axbridge.xml` through `run-as`; a non-debug APK cannot be read, so
`ax connect` prints the manual `ax pair <token>` instruction. The token is never printed
by the CLI. `--json` emits one object; progress goes to stderr.

For parallel pipelines, give each device its own host port and config directory; the
bridge still listens on device port 9318 and `adb forward` maps it:

```sh
AX_CONFIG_DIR=$HOME/.config/axui-dev1 ax connect --adb SERIAL1 --url http://127.0.0.1:9401
AX_CONFIG_DIR=$HOME/.config/axui-dev2 ax connect --adb SERIAL2 --url http://127.0.0.1:9402
AX_CONFIG_DIR=$HOME/.config/axui-dev1 ax inspect --json
```

`AX_URL`/`AX_TOKEN` override the saved profile, so a wrapper can keep one profile per
worker. This is transport, not a second backend: actions still require the accessibility
APK. A direct adb-only tree/tap fallback would be a separate, lossy implementation.

### Static APK index

`ax apk index <pkg>` takes the package name only. Over adb it runs
`pm path <pkg>`, gets the installed source path such as
`/data/app/.../base.apk`, and pulls that base APK to the local cache for the
host-side `aapt2`. The cache path is `~/.cache/axui/apk/<pkg>/base.apk`; `--apk`
is only an override for a manually supplied file, never required for adb. `ax apk translate
<pkg> <text>` returns values for the same resource id in other locales, which
lets a model map the user's language to the label actually rendered without
hardcoding a language pair. The cache stores package version, APK size, and
mtime; it is rebuilt when the installed version or APK bytes change, or with
`--refresh`. Runtime UI truth remains the accessibility tree.

If automatic import is not possible, pair manually:

```sh
ax pair <token>
```

Expected: `smoke PASS`, `ax status` exits 0, `/health` shows `ready: true`.

## 4. Functional checklist

Run each row from Termux and confirm the UI reaction. `ax inspect --full --json` gives the node
keys/text used below.

| # | Command | Expected |
|---|---|---|
| 1 | `ax inspect --full --depth 4` | indented tree of the current screen, non-zero nodes |
| 2 | `ax inspect --full --all --interactive` | list of actionable nodes with keys |
| 3 | `ax act click --text "OK"` | node pressed; `acted.byCoord:false` when the node is clickable |
| 4 | `ax act click --at 540,1200` | tap at that point; `acted.byCoord:true` |
| 5 | `ax act long --text "…"` | long-press opens the context menu |
| 6 | `ax act type --desc selftest-input --value hello` | the app's "Test input" field shows `hello` (`ax inspect --full --json` + jq by desc) |
| 7 | `ax act swipe --from 540,1800 --to 540,600 --ms 300` | list scrolls |
| 8 | `ax act key back` / `ax act key home` | navigation works |
| 9 | `ax open com.android.settings` | settings window becomes active, `ax inspect --full --json` pkg matches |
| 10 | `ax screenshot -o /sdcard/Download/shot.png` | PNG file, correct screen (API 30+ only) |
| 11 | `ax watch --json --count 3` (interact/rotate/toast meanwhile) | JSONL `ui`/`app`/`click`/`longClick`/`text`/`notification`/`configuration` events |
| 12 | `ax apps` | launchable packages with labels |
| 13 | `ax script script.js` | script's `await text(...).click()` acts on the device |
| 14 | `ax flow run flow.json --json` | one JSON line per step, all `ok:true` |
| 15 | `ax lock on --timeout 30000` | full-screen overlay, `lock` status reports `locked:true`; `lock off` removes it |
| 16 | `ax shell` → `tree`, `find`, `click <n>`, `status`, `apps` | REPL drives the device |

A ready-made script/flow pair:

```sh
cat > login.js <<'EOF'
await launch("com.example.app");
await text("Sign in").waitFor(10000);
await id("username").setText("bob");
await text("Login").click();
await textContains("Welcome").waitFor(5000);
log("ok");
EOF
ax script login.js
```

## 5. Known limits

- **No root, no adb, no third-party automation app.** All control flows through the
  accessibility service; without it enabled the port is closed.
- **Loopback only.** The server binds `127.0.0.1`; nothing is reachable from the LAN.
  The token is a local secret — keep `~/.config/axui/config.json` at `0600`.
- **Screenshot needs Android 11+ (API 30)** and the `canTakeScreenshot` capability; some
  OEM builds still refuse. `ax screenshot` returns `unsupported`/`permission` otherwise.
- **Clipboard**: reading on API 29+ without window focus may return an empty string.
- **One command in flight.** Device ops run on a single executor; a long `launch` blocks
  other commands until it finishes or times out. On timeout a command still queued behind
  it is discarded and will not run, but an op already running may finish after the caller
  gets `504`. `lock` (like `disable`) is answered off that queue, and `idle` has its own
  executor.
- **`expect` guard is strict.** A keyed click re-checks `text`/`id`/`cls`/`bounds`; if the
  layout moved, the CLI re-dumps and retries (exit 1 after `--timeout`).
- **Bounded HTTP pools.** Up to 32 connections are served. Workers start at two, grow on
  demand, and idle workers time out after 60 s; when all 32 are busy the new connection
  gets `503 {"ok":false,"code":"busy","error":"too many connections"}` and is closed.
  `/events` long-polls and `/events/stream` streams have independent caps of 8 each;
  overflow answers `503 {"code":"busy"}` and never takes the port down. One watcher is
  fine. Connections are keep-alive (idle 15 s, at most 100 requests each), so a normal
  CLI run reuses one socket.
- **Screenshot crop.** `ax screenshot --crop x,y,w,h` crops the raw display bitmap before
  `--scale`; the output is a real PNG of that crop, `screen` keeps the full display size, and
  `--json` adds the applied `crop`. Bounds are device pixels and must fit the capture; an
  out-of-range rectangle fails with `bad_request` instead of being clamped. Pass one
  comma-separated value; spaces after commas are allowed (`--crop "1, 2, 3, 4"`), separate
  tokens are not.
- **Rotation and screenshot geometry.** `tree.screen`/`density` come from
  `WindowManager.getCurrentWindowMetrics()` (API 30+) or `DisplayMetrics`; the display key is
  part of the tree hash, so a rotation/fold invalidates `--since`. `ax screenshot` reports its
  own bitmap `width`/`height` plus `screen` with the unscaled display size — it is not the tree
  geometry.
- **MIUI/HyperOS**: battery saver and "autostart" restrictions can kill the service or
  revoke accessibility after a reboot; re-check with `ax status`.
- **Debug-signed APK.** Fine for personal use; rebuild/keystore it for distribution.
- **Node text is whatever the app exposes.** Custom-drawn surfaces (games, some Compose
  canvas UIs) may expose no nodes; coordinate taps still work.

## 6. If something fails

`ax doctor` reports the exact layer (config → port → token → service → ping). See
[TROUBLESHOOTING.md](TROUBLESHOOTING.md) for each error and the matching check.
