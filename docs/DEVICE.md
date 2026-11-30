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

## 3. Pair and verify

```sh
ax pair <token>
ax doctor          # config, /health, service, ping
ax status          # server/service/package/sdk/model
bun scripts/smoke.ts --click   # health -> ping -> tree -> click first clickable
```

Expected: `smoke PASS`, `ax status` exits 0, `/health` shows `ready: true`.

## 4. Functional checklist

Run each row from Termux and confirm the UI reaction. `ax tree --json` gives the node
keys/text used below.

| # | Command | Expected |
|---|---|---|
| 1 | `ax tree --depth 4` | indented tree of the current screen, non-zero nodes |
| 2 | `ax find --clickable --all` | list of clickable nodes with keys |
| 3 | `ax click "OK"` | node pressed; `clicked.byCoord:false` when the node is clickable |
| 4 | `ax click --xy 540,1200` | tap at that point; `clicked.byCoord:true` |
| 5 | `ax click "…" --long` | long-press opens the context menu |
| 6 | `ax type --desc selftest-input --text hello` | the app's "Test input" field shows `hello` (`ax find --desc selftest-input --json`) |
| 7 | `ax swipe 540 1800 540 600 --ms 300` | list scrolls |
| 8 | `ax key back` / `ax key home` | navigation works |
| 9 | `ax launch com.android.settings` | settings window becomes active, `ax tree --json` pkg matches |
| 10 | `ax shot -o /sdcard/Download/shot.png` | PNG file, correct screen (API 30+ only) |
| 11 | `ax watch --json --count 3` (interact meanwhile) | JSONL `ui`/`app` events |
| 12 | `ax apps` | launchable packages with labels |
| 13 | `ax run script.js` | script's `await text(...).click()` acts on the device |
| 14 | `ax flow run flow.json --json` | one JSON line per step, all `ok:true` |
| 15 | `ax shell` → `tree`, `find`, `click <n>` | REPL drives the device |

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
ax run login.js
```

## 5. Known limits

- **No root, no adb, no third-party automation app.** All control flows through the
  accessibility service; without it enabled the port is closed.
- **Loopback only.** The server binds `127.0.0.1`; nothing is reachable from the LAN.
  The token is a local secret — keep `~/.config/axui/config.json` at `0600`.
- **Screenshot needs Android 11+ (API 30)** and the `canTakeScreenshot` capability; some
  OEM builds still refuse. `ax shot` returns `unsupported`/`permission` otherwise.
- **Clipboard**: reading on API 29+ without window focus may return an empty string.
- **One command in flight.** Device ops run on a single executor; a long `launch` blocks
  other commands until it finishes or times out.
- **`expect` guard is strict.** A keyed click re-checks `text`/`id`/`cls`/`bounds`; if the
  layout moved, the CLI re-dumps and retries (exit 1 after `--timeout`).
- **Bounded HTTP pool (32 connections).** Many simultaneous `/events` long-polls can
  starve new requests; one watcher is fine.
- **MIUI/HyperOS**: battery saver and "autostart" restrictions can kill the service or
  revoke accessibility after a reboot; re-check with `ax status`.
- **Debug-signed APK.** Fine for personal use; rebuild/keystore it for distribution.
- **Node text is whatever the app exposes.** Custom-drawn surfaces (games, some Compose
  canvas UIs) may expose no nodes; coordinate taps still work.

## 6. If something fails

`ax doctor` reports the exact layer (config → port → token → service → ping). See
[TROUBLESHOOTING.md](TROUBLESHOOTING.md) for each error and the matching check.
