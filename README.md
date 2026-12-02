# axui

Drive any Android app from Termux. A Bun CLI (`ax`) talks to a self-contained accessibility app (`axbridge`) over loopback HTTP — no root, no adb, no second automation app.

```
Termux: ax ──HTTP 127.0.0.1:9318──▶ axbridge (AccessibilityService)
```

`ax` dumps the accessibility tree, matches selectors locally, and sends node keys or coordinates. The bridge verifies the expected node before acting, tracks the current app from application windows only, and runs a foreground service so `open` works on Android 10+.

## Quickstart

1. Install the APK: download `axbridge-debug-apk` from the latest green CI run (or a release asset), install it, open the app, and enable **axbridge** in Settings → Accessibility.
2. Install the CLI:

```sh
bun install -g axui        # published package
# or from a checkout:
bun install -g .
```

Both `ax` and `ax-mcp` land on PATH.

3. Pair and verify:

```sh
ax pair <16-hex token from the app>
ax doctor                    # bridge, token and service checks
```

4. Drive the UI:

```sh
ax inspect                   # compact map: pkg, activity, interactive nodes with sid
ax inspect --query "Wi-Fi"   # matches with selector advice
ax act click --text "Wi-Fi" --appear "Wi-Fi" --json
ax auto "open com.android.settings; click Wi-Fi" --json
ax screenshot --scale 0.5 -o shot.png
```

`ax auto` is deterministic: it locates targets in the tree, scrolls within limits when needed, and verifies every action. `--dry-run` prints the planned flow without acting; `--lock` blocks user input for the run; `--shot-on-fail` saves a PNG on failure. `--app` launches first; `--hud` adds a small floating `ax: …` HUD with **Abort**; plain runs show no HUD. Abort stops the run with exit 1 and `code:"aborted"`, removes the HUD, and releases the lock. `--allow-permissions` is off by default; with it off, a recognized system permission dialog stops the run. When set, recovery grants permission dialogs before any BACK/settle for the whole run; this grants real OS permissions, and `--max-actions` still applies.

## Agents (MCP)

`ax mcp` is a JSON-RPC 2.0 stdio server with seven tools: `ax_inspect`, `ax_act`, `ax_auto`, `ax_screenshot`, `ax_app`, `ax_service`, `ax_flow`.

```json
{
  "mcpServers": {
    "ax": { "command": "ax-mcp" }
  }
}
```

`ax-mcp` is the dedicated stdio entry; `ax mcp` is equivalent. Both read the
token saved by `ax pair` (or `AX_TOKEN`/`AX_URL`), so the client config holds no
path or secret. Restart the client after changing its MCP config.

Preferred loop: `ax_inspect` once → `ax_auto` (or `ax_act` for a single verified action) → `ax_screenshot` only when an image is needed. Failures are `isError: true` with partial steps, warnings and `observed`.

## Commands

Run `ax help`; the machine-readable catalog is `ax schema`.

| Command | Purpose |
|---|---|
| `ax inspect` | Screen map; `--full` tree, `--query` search, `--all`, `--windows`, `--wait-idle` |
| `ax act` | One verified action: click, long, type, swipe, key, scroll, check, focus, wait, gesture; `--steps` for batches |
| `ax auto` | Deterministic goal executor (open/click/type/wait/scroll); `--app` launches first, `--hud` adds Abort, `--allow-permissions` grants OS permissions |
| `ax flow run\|record\|scaffold` | JSON flows, recording, skeleton generation; `run --app` launches first, `--allow-permissions` grants OS permissions |
| `ax script` | Run a Bun script with the UI API |
| `ax screenshot` | PNG with `--scale` / `--crop x,y,w,h`, JSON geometry |
| `ax open` / `ax apps` | Launch by package, label, or http(s) URI (`--uri`); list launchable apps |
| `ax lock on\|off`, `ax disable` | Block input; stop the bridge remotely |
| `ax status`, `ax doctor` | Health and diagnostics (`--json`) |

Output: human text on stderr, `--json` on stdout. Exit codes: `0` ok, `1` device/operation, `2` usage, `3` unreachable/unauthorized, `4` timeout, `5` failed verification. Set `AX_URL` / `AX_TOKEN` to override the config; `AX_URL` must be loopback (127.0.0.0/8, `::1`, `localhost`) unless `AX_ALLOW_REMOTE=1`; `AX_TRACE=/path.jsonl` logs every device call.

## Requirements

- Android 8+ (API 26); screenshots Android 11+.
- Termux with Bun 1.2+.
- APK installed with accessibility enabled; "Display over other apps" improves `open` reliability.

## Docs

- [docs/PROTOCOL.md](docs/PROTOCOL.md) — HTTP protocol, ops, CLI contract.
- [docs/SETUP.md](docs/SETUP.md) — device setup and troubleshooting.
- [docs/DEVICE.md](docs/DEVICE.md) — bridge behavior, foreground service, input lock.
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
