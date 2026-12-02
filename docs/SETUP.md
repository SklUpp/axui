# Setup

Read [../README.md](../README.md) first for the quickstart. This page covers the details
that matter on real devices.

## Device prerequisites

| Requirement | Notes |
|---|---|
| Android 8.0+ (API 26) | The bridge targets a modern accessibility API. |
| Android 11+ (API 30) | Required for `ax screenshot` / `screenshot`; it is best effort and depends on service capability. |
| Accessibility permission | Settings → Accessibility → **axbridge** → On. |
| Loopback only | The server binds `127.0.0.1:9318`; no LAN exposure. |
| Termux + Bun 1.2+ | Runs the `ax` CLI. |

Check the API level from Termux:

```sh
getprop ro.build.version.sdk
```

## How the server lifecycle works

The HTTP server is **owned by the accessibility service**, not by the app's activity:

- started in `onServiceConnected`;
- stopped in `onUnbind` and `onDestroy`.

Consequences:

- A listening port on `9318` means a live accessibility bridge.
- Turning the service off (or the system revoking it) makes every request fail as
  *unreachable*; `ax status` exits `3`.
- Force-stopping the app disables the service until you re-enable it. After a normal
  reboot the enabled service is re-bound at boot; MIUI/HyperOS and battery restrictors
  may still disable it or block the bind. Check `ax status` after every reboot.

## Foreground service and launching apps

Android 10+ blocks background activity starts, so `ax open` can time out (exit `4`) while
the bridge itself is healthy. axbridge prevents this by running a foreground service while
accessibility is enabled:

- a persistent notification on channel `axbridge` ("axbridge is running");
- the service type is `specialUse` (declared for Android 14);
- `/health` reports `foreground: true` and the launch attempt is treated as a foreground start.

`/health` also reports `overlay` (the *Display over other apps* grant). The main screen has a
button **Allow launching apps** that opens that system page; the grant is optional when the
foreground service is running but helps on OEM builds that still throttle background starts.
If `ax open` fails, check in this order: the notification is visible, `ax status` shows
`foreground: true`, the overlay grant, and battery restrictions. CI proves a foreground
service alone is enough on an AOSP API 30 emulator.

## Enabling the service

1. Install and open `axbridge`.
2. Copy the token shown in the app (16 hex characters). It is generated on first start.
3. Settings → Accessibility → **axbridge** → enable.
4. Verify:

```sh
ax doctor
ax status
```

`ax doctor` checks the bridge server, token, service state and Termux-side prerequisites.
`ax status` prints `/health`; `agent.connected` and `agent.ready` must both be `true`.

### Remediation commands

```sh
ax doctor --fix-commands           # human section on stderr
ax doctor --fix-commands --json    # adds "fixCommands" to the JSON document
```

`--fix-commands` prints copy-paste commands for the current state and **never runs them**:

- `ax init` and `ax pair '<token>'` for config/pairing;
- start axbridge and open the accessibility settings intent;
- the adb `appops` overlay grant and `enabled_accessibility_services` enable;
- re-open axbridge for the foreground service, `adb forward tcp:9318 tcp:9318`,
  and a force-stop/relaunch.

`device` commands run where ax runs: Termux on the phone, or a PC after `adb forward`.
`adb` commands need a PC with USB debugging; Termux alone cannot run them.
`<token>` is a placeholder — replace it, keep the quotes (`ax pair '<token>'`, or
`export AX_TOKEN='<token>'` for the current shell). The real token never appears in
the output, including the JSON document.

Use it in CI or on a PC after a failed `ax doctor`:

```sh
ax doctor --fix-commands --json | jq -r '.fixCommands[] | "\(.platform)\t\(.command)\t\(.description)"'
```

Vendor notes (autostart/battery) are **best effort**: `ax doctor` matches
`manufacturer`, `brand` and, as a fallback, `model` from `/health`, so an OEM build
that omits or masks them may show no note.

Warnings: review each command before running it. `settings put secure
enabled_accessibility_services` **replaces the whole enabled list**, so verify the
component name for your build first (it is
`dev.axui.bridge/dev.axui.bridge.AxService`). Do not paste tokens into shell history,
CI logs, or tickets; the generated commands never contain them.

## Pairing and token security

```sh
ax pair 0123456789abcdef
```

- Writes `~/.config/axui/config.json` with mode `0600` (directory created if needed).
- `ax pair` keeps the existing URL, including a remote one; run `ax init [--force]` or set a loopback
  `AX_URL` to recover if a remote URL was saved. `ax init` refuses to erase a saved token
  unless `--force` is given, so a URL repair does not silently unpair the bridge.
- Environment overrides: `AX_TOKEN`, `AX_URL` (default `http://127.0.0.1:9318`).
  `AX_URL` must be loopback (127.0.0.0/8, `::1`, `localhost`); non-loopback hosts are
  rejected with a usage error unless `AX_ALLOW_REMOTE=1`.
- `AX_CONFIG_DIR` relocates the config directory.
- Every request sends `x-ax-token`; a missing/wrong token returns
  `401 {"ok":false,"code":"unauthorized"}` and the CLI reports it.

The token is a local secret: anyone who can read it and reach loopback can drive the UI.
Keep the config file at `0600` and do not put the token in shared scripts.

```sh
stat -c '%a %n' ~/.config/axui/config.json   # expect: 600
```

## Installing the APK

### From CI

1. Open the latest **ci** run for the repository.
2. Download the `axbridge-debug-apk` artifact.
3. Open the `.apk` with the Android package installer (file manager, or
   `termux-open app-debug.apk`). Allow "install unknown apps" for the opening app if
   prompted.

### Locally

```sh
cd android
gradle assembleDebug
# app/build/outputs/apk/debug/app-debug.apk
```

Toolchain: JDK 17, Android SDK platform 34 + build-tools 34.0.0, Gradle 8.9,
Android Gradle Plugin 8.5.2. The CI workflow installs the same set.

Gradle needs `android/local.properties` (or `ANDROID_HOME`) pointing at the SDK:

```properties
sdk.dir=/path/to/android-sdk
```

## MIUI / Android 12 and aggressive OEMs

These systems treat accessibility services and background apps harshly:

- **Accessibility auto-revoke on reboot.** MIUI may disable the service after a reboot.
  Re-enable it after each boot; a listening port implies it is on.
- **Battery saver.** Set the axbridge app to *No restrictions* (MIUI: Battery saver →
  No restrictions) so the service is not frozen.
- **Autostart.** Enable autostart for axbridge in MIUI's security app if the service
  disappears after the app is swiped away.
- **Android 12+** may show a system warning when an accessibility service is enabled;
  accept it.

After changing any of these, confirm with:

```sh
ax status
```

## Verifying the install

```sh
ax doctor          # full check
ax status          # /health summary
ax inspect --full --depth 3  # a dump proves tree access works
ax apps            # package visibility check (see TROUBLESHOOTING)
```

If `ax doctor` reports the service off while the toggle looks on, see
[TROUBLESHOOTING.md](TROUBLESHOOTING.md#service-turned-off-or-revoked).
