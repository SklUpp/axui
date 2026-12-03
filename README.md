# axui

Drive any Android app from Termux or a PC. A Bun CLI (`ax`) talks to a self-contained accessibility app (`axbridge`) over loopback HTTP — no root, no second automation app. On a PC, adb is used only to install the APK and forward the loopback port.

```
Termux: ax ──HTTP 127.0.0.1:9318──▶ axbridge (AccessibilityService)
```

`ax` dumps the accessibility tree, matches selectors locally, and sends node keys or coordinates. The bridge verifies the expected node before acting, tracks the current app from application windows only, and runs a foreground service so `open` works on Android 10+.

## Quickstart

1. Install the CLI (verifies Bun 1.2+, downloads the latest release tarball and APK to `~/.cache/axui`, checks `SHA256SUMS`, never uses sudo):

```sh
curl -fsSL https://raw.githubusercontent.com/SklUpp/axui/main/scripts/install.sh | bash
# offline / from a checkout:
bash scripts/install.sh                       # uses the latest GitHub release
AXUI_TARBALL=/path/axui-0.1.8.tgz bash scripts/install.sh
# or just the package (after npm publication; no APK download):
bun install -g axui
```

Both `ax` and `ax-mcp` land on PATH. If Bun's global bin is missing from PATH the script prints the exact `export PATH=...` line.

2. Install the APK and enable the accessibility service, then pair once with the token shown in `axbridge` (on a PC with an authorized adb device `ax connect` installs and forwards the port):

```sh
ax connect --install ~/.cache/axui/axbridge-release.apk --enable-service
ax pair <token>
```

`axbridge-debug.apk` can import the token automatically via `run-as` instead.

Or install manually (`adb install -r <apk>`, or `termux-open <apk>` / tap the file on Termux), open **axbridge**, and enable it in Settings → Accessibility.

3. Connect and verify:

```sh
ax connect                   # PC: adb forward + token import; Termux: loopback probe
ax doctor                    # bridge, token and service checks
```

`ax connect` resolves the URL (`--url` / `AX_URL` / config / `http://127.0.0.1:9318`), probes `/health`, and stores `{url, token}` in `~/.config/axui/config.json` (mode `0600`). With adb it forwards the port, can install with `--install`, can grant the accessibility toggle with `--enable-service`, and imports the token via `adb shell run-as dev.axui.bridge` (debug APK only; the release APK needs one `ax pair <token>`). Termux cannot read another app's private data: copy the 16-hex token from the app and run `ax pair <token>` once; `ax connect` works afterwards. The token is never printed. Exit codes: `0` connected, `2` usage, `3` unreachable/unauthorized/adb unavailable, `1` adb install/settings failure.

4. Drive the UI:

```sh
ax inspect                   # compact map: pkg, activity, interactive nodes with sid
ax inspect --query "Wi-Fi"   # matches with selector advice
ax act click --text "Wi-Fi" --appear "Wi-Fi" --json
ax auto "open com.android.settings; click Wi-Fi" --json
ax screenshot --scale 0.5 -o shot.png
```

`ax auto` is deterministic: it locates targets in the tree; structured `--steps` is language-neutral, while goal verbs are English and target labels are used verbatim., scrolls within limits when needed, and verifies every action. `--dry-run` prints the planned flow without acting; `--lock` blocks user input for the run; `--shot-on-fail` saves a PNG on failure. `--app` launches first; `--hud` adds a small floating `ax: …` HUD with **Abort**; plain runs show no HUD. Abort stops the run with exit 1 and `code:"aborted"`, removes the HUD, and releases the lock. `--explore` opens one drawer or overflow menu when a target is not visible. `--allow-permissions` is off by default; with it off, a recognized system permission dialog stops the run. When set, recovery grants permission dialogs before any BACK/settle for the whole run; this grants real OS permissions, and `--max-actions` still applies.

## Agents (MCP)

`ax mcp` is a JSON-RPC 2.0 stdio server with eight tools: `ax_inspect`, `ax_act`, `ax_auto`, `ax_screenshot`, `ax_app`, `ax_service`, `ax_flow`, `ax_graph_path`.

```json
{
  "mcpServers": {
    "ax": { "command": "ax-mcp" }
  }
}
```

`ax-mcp` is the dedicated stdio entry; `ax mcp` is equivalent. Both read the
token saved by `ax connect`/`ax pair` (or `AX_TOKEN`/`AX_URL`), so the client config holds no
path or secret. Restart the client after changing its MCP config.

Preferred loop: `ax_inspect` once → `ax_graph_path` (when a cached screen graph applies) → `ax_auto` (or `ax_act` for a single verified action) → `ax_screenshot` only when an image is needed. Failures are `isError: true` with partial steps, warnings and `observed`.

## Commands

Run `ax help`; the machine-readable catalog is `ax schema`.

| Command | Purpose |
|---|---|
| `ax connect` | Auto-connect: adb forward/install/token import on a PC, loopback probe on Termux; `--json` |
| `ax inspect` | Screen map; `--full` tree, `--query` search, `--all`, `--windows`, `--wait-idle` |
| `ax act` | One verified action: click, long, type, swipe, key, scroll, check, focus, wait, gesture; `--steps` for batches (local `wait {ms}` pauses) |
| `ax auto` | Deterministic goal executor (open/click/type/wait/scroll); `--app` launches first, `--explore` opens one drawer/menu, `--hud` adds Abort, `--no-graph` disables edge recording, `--allow-permissions` grants OS permissions |
| `ax flow run\|record\|scaffold` | JSON flows, recording, skeleton generation; `run --app` launches first, `--no-graph` disables edge recording, `--allow-permissions` grants OS permissions |
| `ax graph screens\|show\|find\|path\|build\|prune` | Structural screen graph cache: list/inspect/search screens, BFS paths, bounded safe crawl, prune stale entries (`--persist-labels` opts into static labels) |
| `ax script` | Run a Bun script with the UI API |
| `ax screenshot` | PNG with `--scale` / `--crop x,y,w,h`, JSON geometry |
| `ax open` / `ax apps` | Launch by package, label, or http(s) URI (`--uri`); list launchable apps |
| `ax apk index / translate` | Static APK index: default cached base APK, version, locale strings, resource-id translations. ADB only pulls the APK; UI truth stays in axui. |
| `ax lock on\|off`, `ax disable` | Block input; stop the bridge remotely |
| `ax status`, `ax doctor` | Health and diagnostics (`--json`) |

Output: human text on stderr, `--json` on stdout. Exit codes: `0` ok, `1` device/operation, `2` usage, `3` unreachable/unauthorized, `4` timeout, `5` failed verification. Set `AX_URL` / `AX_TOKEN` to override the config; `AX_URL` must be loopback (127.0.0.0/8, `::1`, `localhost`) unless `AX_ALLOW_REMOTE=1`; `AX_TRACE=/path.jsonl` logs every device call.

## Requirements

- Android 8+ (API 26); screenshots Android 11+.
- Bun 1.2+ on Termux or a PC (a PC also needs adb for the one-time APK install and port forward).
- APK installed with accessibility enabled; "Display over other apps" improves `open` reliability.

## Docs

- [docs/INSTALL.md](docs/INSTALL.md) — install/upgrade/uninstall, PC and Termux flows, security.
- [docs/PROTOCOL.md](docs/PROTOCOL.md) — HTTP protocol, ops, CLI contract.
- [docs/SETUP.md](docs/SETUP.md) — device setup and troubleshooting.
- [docs/DEVICE.md](docs/DEVICE.md) — bridge behavior, foreground service, input lock.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — process model, task runtime, state/cache/language contracts.
- [docs/MCP.md](docs/MCP.md) — tools and schemas.
- [docs/FLOW.md](docs/FLOW.md) — flow format, guards, retries.
- [docs/BENCH.md](docs/BENCH.md) — emulator benchmark.
- [docs/STRUCTURAL.md](docs/STRUCTURAL.md) — structural navigation plan.
- [docs/TESTAPP.md](docs/TESTAPP.md) — test-only Compose/WebView fixture app.

## Development

```sh
bun test                     # unit + fake-bridge tests
bun scripts/e2e.ts           # CLI e2e against the fake bridge
cd android && gradle assembleDebug   # bridge + test-only testapp fixtures
```

CI builds the bridge APK plus the test-only testapp fixture APK, then runs the
emulator e2e plus benchmark on every push. Release builds only `:app`.
