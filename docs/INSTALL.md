# Install

`axui` has two pieces:

| Piece | What it is | Where it runs |
|---|---|---|
| `ax`, `ax-mcp` | Bun CLI + MCP server (npm package `axui`) | Termux on the phone, or a PC |
| `axbridge` | release-built APK, signed with the committed debug key, with the accessibility service | the Android device |

One command installs the CLI, downloads the matching APK, and verifies both
against `SHA256SUMS`. Connecting afterwards is `ax connect`.

## Prerequisites

| Requirement | Check | Notes |
|---|---|---|
| Bun >= 1.2 | `bun --version` | Linux/macOS/Termux; install with `curl -fsSL https://bun.sh/install \| bash` or `pkg install bun` |
| Android 8+ (API 26) | `getprop ro.build.version.sdk` | screenshots need Android 11+ |
| `curl` + a SHA-256 tool | `curl --version`; `command -v sha256sum shasum` | used by the installer |
| adb (PC only) | `adb version` | install + `adb forward`; not needed on Termux |
| Accessibility permission | Settings → Accessibility → **axbridge** | must be enabled by hand or with `ax connect --enable-service` on a PC |

No root. The installer never uses `sudo` and never writes the axui token/config.

## One-command install

```sh
curl -fsSL https://raw.githubusercontent.com/SklUpp/axui/main/scripts/install.sh | bash
```

From a checkout:

```sh
bash scripts/install.sh
```

The script:

1. verifies Bun is present and >= 1.2;
2. resolves the latest GitHub release tag (or `AXUI_VERSION`);
3. downloads `axui-<version>.tgz`, `axbridge-release.apk`, and
   `SHA256SUMS` into `${XDG_CACHE_HOME:-$HOME/.cache}/axui`;
4. refuses to install on a checksum mismatch and removes the bad file;
5. runs `bun install -g <tarball>`;
6. prints the `ax`/`ax-mcp` paths, the APK path, and the connect instructions.

Only the package, without the APK download (after npm publication; until then
use the release tarball or a checkout):

```sh
bun install -g axui
# or, from a checkout:
bun install -g .
```

Environment variables:

| Variable | Meaning |
|---|---|
| `AXUI_VERSION=v0.1.9` | install this tag instead of the latest release (also skips the GitHub API) |
| `AXUI_TARBALL=/path/axui-0.1.9.tgz` | offline/local install; no network and no APK unless `AXUI_APK` is set |
| `AXUI_SHA256=<hex>` | expected SHA-256 for `AXUI_TARBALL` (local installs are otherwise unverified) |
| `AXUI_APK=/path/axbridge-release.apk` | use a local APK in local mode |
| `AXUI_SKIP_APK=1` | download the CLI only |
| `AXUI_OPEN_APK=1` | on Termux, run `termux-open` on the downloaded APK |
| `AXUI_REPO=owner/repo` | release repository (forks) |
| `AXUI_BASE_URL=url` | release download base (mirror; default is the GitHub release URL) |

If Bun's global bin directory is not on `PATH`, the script prints the exact line:

```sh
export PATH="$HOME/.bun/bin:$PATH"        # or ${BUN_INSTALL}/bin
```

Add it to `~/.bashrc` (Termux) or `~/.zshrc`/`~/.profile` to persist it.

### Manual download and checksum

```sh
TAG=v0.1.9
VER=${TAG#v}
BASE="https://github.com/SklUpp/axui/releases/download/$TAG"
mkdir -p ~/.cache/axui && cd ~/.cache/axui
curl -fLO "$BASE/axui-$VER.tgz"
curl -fLO "$BASE/axbridge-release.apk"
curl -fLO "$BASE/SHA256SUMS"
# verify what you downloaded (SHA256SUMS also covers axbridge-debug.apk)
grep -E 'axui-.*tgz|axbridge-release\.apk' SHA256SUMS | sha256sum -c
# macOS: the same pipe into: shasum -a 256 -c
bun install -g "axui-$VER.tgz"
```

Release assets are the same for every OS/architecture: the CLI is Bun source
and the APK contains a universal release build. There is no per-arch artifact.

## PC (adb) flow

1. Enable **Developer options → USB debugging**, connect USB, authorize the
   computer (`adb devices` shows `device`, not `unauthorized`).
2. Install the CLI with the script above.
3. One command installs the APK, forwards the loopback port, and connects:

```sh
ax connect --install ~/.cache/axui/axbridge-release.apk --enable-service
```

`--enable-service` writes the accessibility setting, prints no token, and opens
the app. If you prefer the UI, install and enable manually:

```sh
adb install -r ~/.cache/axui/axbridge-release.apk
# open axbridge, enable Settings → Accessibility → axbridge
ax connect
```

`ax connect` on a PC:

- picks the single authorized adb device (`--adb SERIAL` selects one);
- forwards `tcp:9318` from the PC to the phone;
- imports the token with `adb shell run-as dev.axui.bridge cat shared_prefs/axbridge.xml`
  when the saved token is missing or rejected (debug APK only);
- saves `{url, token}` to `~/.config/axui/config.json` (mode `0600`);
- never prints the token.

If `run-as` is refused, the error tells you to copy the token from the app and
run `ax pair <token>`. `axbridge-release.apk` is not debuggable, so on the
release APK this one-time `ax pair` is required; `axbridge-debug.apk` keeps the
automatic import for emulator and debug workflows. The port must be loopback:
`ax connect --url http://127.0.0.1:9318` (a non-loopback `--url`/`AX_URL` is
rejected unless `AX_ALLOW_REMOTE=1`).

Exit codes: `0` connected, `2` usage/multiple devices/bad `--install` path,
`3` unreachable/service off/no adb device/unauthorized, `1` adb install or
settings write failed.

## Termux (local) flow

1. Install the CLI with the script above.
2. Install the downloaded APK by tapping it in a file manager, or:

```sh
termux-open ~/.cache/axui/axbridge-release.apk
```

3. Open **axbridge** and enable Settings → Accessibility → axbridge.
4. Copy the 16-hex token shown in the app, then pair once:

```sh
ax pair 0123456789abcdef
ax connect
ax doctor
```

Termux cannot read another app's private storage (no root, and `run-as` is
adb-only), so the first pairing on a phone needs the token typed once. After
that `ax connect` re-probes the local bridge and leaves the config alone. Use
`AX_TOKEN=...` for a one-off shell instead of storing it.

`ax connect` without adb starts `dev.axui.bridge/.MainActivity` with `am start`
when the bridge is unreachable and `am` exists, then re-probes. It never changes
secure settings from Termux; enable accessibility by hand.

## Enabling the accessibility service manually

1. Open axbridge.
2. Copy the token if you need manual pairing.
3. Settings → Accessibility → **axbridge** → On.
4. Verify:

```sh
ax status          # agent.connected and agent.ready must both be true
ax doctor
```

`ax connect --enable-service` (PC only) appends the service component to
`enabled_accessibility_services` and sets `accessibility_enabled 1`. It never
removes other services. If you run the `settings put` command by hand, keep the
existing comma-separated list and append
`dev.axui.bridge/dev.axui.bridge.AxService`; a bare `settings put` replaces the
whole list.

## MCP client

```json
{
  "mcpServers": {
    "ax": { "command": "ax-mcp" }
  }
}
```

`ax-mcp` and `ax mcp` are equivalent. They read the token saved by
`ax connect`/`ax pair` or `AX_TOKEN`/`AX_URL`; the client config holds no secret.
After changing the config, restart the MCP client.

## Upgrade

Re-run the install script (or `ax connect --install <new-apk> --enable-service`).
The script replaces the global package in place; the APK install uses the same
stable debug key, so `adb install -r` updates over the previous build. Your
`~/.config/axui/config.json` and its token are not touched by the CLI install.

Check what you have:

```sh
bun pm ls -g | grep axui
ax doctor                  # bridge/service version, not the CLI package version
```

## Uninstall

```sh
bun remove -g axui
rm -rf "${XDG_CACHE_HOME:-$HOME/.cache}/axui"
rm -f ~/.config/axui/config.json          # removes the saved token
rmdir ~/.config/axui 2>/dev/null || true
adb uninstall dev.axui.bridge            # PC; on Termux use Android app settings
```

Uninstalling the APK removes its app data, including the bridge token. Removing
the CLI config does not stop the service; use `ax disable` first if it is running.

## Security

- **Loopback only.** The bridge binds `127.0.0.1:9318`. `ax` refuses to send a
  token to a non-loopback `AX_URL` unless `AX_ALLOW_REMOTE=1`.
- **Token file.** `~/.config/axui/config.json` is created with mode `0600`.
  Verify with `stat -c '%a %n' ~/.config/axui/config.json` (macOS:
  `stat -f '%Lp %N' ...`). Anyone who can read it and reach loopback can drive
  the UI.
- **No token output.** `ax connect`, `ax pair`, `ax doctor`, and the installer do
  not print the token; `ax connect --json` returns one object on stdout without
  it. Do not paste tokens into shell history, CI logs, or tickets.
- **adb is powerful.** `adb shell run-as` reads the debug app's data. Keep USB
  debugging off on untrusted machines and use `adb kill-server` when done.
- **Debug signing.** Release APKs are signed with the committed, public debug
  key (see [RELEASE.md](RELEASE.md)). It provides upgrade continuity, not
  authorship; do not treat it as a production distribution identity.
- **Installer safety.** Downloads go to a temp file and are renamed only after
  `curl` succeeds; checksums are verified before install and a mismatch deletes
  the download and exits nonzero.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `bun is not installed` | Bun missing from `PATH` | install Bun 1.2+ (`curl -fsSL https://bun.sh/install \| bash`; Termux: `pkg install bun`) |
| `bun 1.1.x is too old` | old Bun | `bun upgrade` or reinstall Bun |
| `cannot reach the GitHub releases API` | offline, 403 rate limit, or private repo | set `AXUI_VERSION=vX.Y.Z`, or use `AXUI_TARBALL=/path/axui-X.Y.Z.tgz` |
| `download failed: ...` | 404 (tag has no release assets), proxy, DNS | check the tag/asset names on the Releases page; retry; use a local tarball |
| `checksum mismatch ... removed the download` | corrupt/partial or tampered file | retry; if it persists, do not install that artifact |
| `SHA256SUMS has no entry` | release is incomplete | use a complete release or local tarball |
| `ax: command not found` after install | Bun global bin not on `PATH` | `export PATH="$HOME/.bun/bin:$PATH"` (or `${BUN_INSTALL}/bin`) |
| `bun install -g failed` | permissions/disk/network | the message shows the underlying error; do not use `sudo`—fix ownership of `${BUN_INSTALL}/bin` instead |
| spaces in paths fail | unquoted variable | the scripts quote paths; if calling manually, quote `"$AXUI_TARBALL"` |
| `ax connect` exits `3` on Termux | bridge not running, service off, or token not paired | open axbridge, enable accessibility, `ax pair <token>`, retry |
| `ax connect` exits `3` on PC | no device / `unauthorized` / no forward | `adb devices`; authorize USB debugging; `adb forward tcp:9318 tcp:9318`; retry |
| `run-as` refused | APK not debuggable (non-debug build) | `ax pair <token>` manually |
| `ax connect --enable-service` fails | settings write blocked | enable accessibility by hand; check `adb shell` works |
| `INSTALL_FAILED_UPDATE_INCOMPATIBLE` | APK signed with a different key | uninstall once, reinstall (removes app data) |
| service off after reboot | OEM battery/autostart policy | allow autostart, set battery to unrestricted, re-enable; see [SETUP.md](SETUP.md) |

More device detail: [SETUP.md](SETUP.md), [TROUBLESHOOTING.md](TROUBLESHOOTING.md).
