# axui

`axui` drives any Android app's UI from Termux. It is a small Bun CLI (`ax`) plus a
self-contained Android app (`axbridge`, Java, zero third-party dependencies). The CLI
talks to the app **directly over loopback HTTP**; there is no root, no adb, and no
second automation app.

- CLI: `ax` — inspect the current screen, select nodes, click, type, swipe, run scripts and flows.
- Bridge: `axbridge` — an `AccessibilityService` that exposes the UI over `http://127.0.0.1:9318`.

## Architecture

```
ax (Bun, Termux) ──HTTP 127.0.0.1:9318──▶ axbridge (AccessibilityService)
  fetch tree, match selectors                perform clicks / gestures / text
  send key or x,y (or a resolved node)       on the live UI
```

The CLI dumps the accessibility tree, evaluates selectors **locally** in Termux
(`shared/selector.js`, ES5), and sends the resulting key or coordinates to the bridge.
The bridge resolves the key against the live tree, verifies an optional `expect` guard,
and performs the action. Selector logic is therefore testable and never runs inside the
Android app; the wire contract is in [docs/PROTOCOL.md](docs/PROTOCOL.md).

## Requirements

- Android 8.0+ (API 26). Screenshots require Android 11+ (API 30) and service capability.
- Termux with Bun 1.2+.
- The `axbridge` APK installed and its accessibility service enabled.

## Install / build

### Prebuilt APK (GitHub Actions)

Every push builds a debug APK. Download the `axbridge-debug-apk` artifact from the
latest run of the **ci** workflow and install it on the device (see
[docs/SETUP.md](docs/SETUP.md#installing-the-apk)).

The `emulator` job then installs that same artifact on an Android 11 (API 30) image,
enables the accessibility service, and drives it end to end with the real `ax` CLI:
tree, setText, node click, launch, swipe, screenshot, watch, apps, `ax run`, `ax flow`
and token rejection (`scripts/emulator-e2e.sh`).

### Build locally

Requires JDK 17, Android SDK 34, Gradle 8.9 and Android Gradle Plugin 8.5.2:

```sh
cd android
gradle assembleDebug
# → app/build/outputs/apk/debug/app-debug.apk
```

The same versions are pinned in `.github/workflows/ci.yml`.

## Quickstart (2 minutes)

```sh
# 1. Install the APK, then enable "axbridge" in Settings → Accessibility.
# 2. Open the app and copy the 16-hex-character token it shows.
ax pair 0123456789abcdef
ax status                 # bridge + accessibility service are live
ax tree                   # dump the current screen
ax click "OK"             # click the first matching node
ax watch                  # stream UI/app events
```

Other ways to set the endpoint and token: `AX_URL` and `AX_TOKEN` environment
variables override the config file. Set `AX_TRACE=/path/calls.jsonl` to append one
JSON line per device call (`{ts, op, ms, ok, code?, bytes}`); trace I/O failures only
warn on stderr and never fail the command.

## Commands

| Command | Purpose |
|---|---|
| `ax pair <token>` | Store the token in `~/.config/axui/config.json` (mode 0600). |
| `ax init` | Create an empty config file. |
| `ax doctor [--json]` | Check the bridge server, token, service state and Termux prerequisites. |
| `ax status [--json]` | Print a `/health` summary. |
| `ax off [--json]` | Stop the bridge and turn the accessibility service off; exits 0 once `/health` fails (already off is also 0) and 1 if still reachable after 3 s. |
| `ax lock [on\|off] [--message S] [--timeout 60000] [--json]` | Block user touches with a full-screen overlay (auto-expires, Unlock button + notification action); no argument reports the state. |
| `ax apps` | List launchable packages. |
| `ax launch <pkg\|label> [--timeout 10000]` | Start an app and wait until its window is active. |
| `ax tree [--json\|--flat\|--brief] [--depth N] [--all] [--interactive] [--since HASH]` | Dump the accessibility tree; `--interactive` prunes to actionable nodes, `--since` adds a sid delta or `unchanged:true`. |
| `ax find [selector flags] [--all] [--brief] [--json]` | Find nodes without acting. |
| `ax screen [--json] [--all] [--max N]` | Compact map of interactive nodes. |
| `ax analyze [--query WORD] [--depth N] [--all] [--json]` | Search the visible nested tree by word (`--all` adds invisible nodes); reports ancestor hits, selector candidates with uniqueness, and the recommended action target. |
| `ax do "<goal>" [--dry-run] [--lock [--lock-message S]] [--timeout 30000] [--max-scroll 5] [--max-actions 25] [--keep] [--shot-on-fail] [--json]` | Deterministic executor: `open`, `click`/`tap`, `long`, `type … into …`, `wait`, `swipe`, `scroll`; analyzes, scrolls within bounds, verifies every action. `--lock` blocks user input until the run ends; `--shot-on-fail` writes a temp PNG on failure. |
| `ax wait [selector flags] [--gone] [--timeout 10000] [--interval 250] [--json]` | Wait for a selector to appear or disappear. |
| `ax click [selector flags \| --key K \| --xy X,Y] [--long] [--timeout 5000] [--json]` | Click a node, a key, or a screen point. |
| `ax type [selector flags] --text S [--clear] [--json]` | Set text on an editable node. |
| `ax swipe X1 Y1 X2 Y2 [--ms 300] [--json]` | Swipe. |
| `ax key <name> [--json]` | Press a key (`back`, `home`, `recents`, …). |
| `ax idle [--timeout 2000] [--quiet 300] [--json]` | Wait until the screen hash and event stream are quiet. |
| `ax act [selector flags \| --key K \| --sid S] <action> [verify flags] [--json]` | One verified action (`click`, `scroll`, `check`, …) with built-in post-verification. |
| `ax windows [--json]` | List accessibility windows and the active window id. |
| `ax current [--json]` | Print the foreground package and activity. |
| `ax clipboard [get \| set <text>] [--json]` | Read or replace the primary clipboard text. |
| `ax gesture --path "x,y;x,y;..." [--ms 400] [--json]` | Trace one continuous gesture through screen points. |
| `ax record [-o flow.json] [--duration 15000] [--json]` | Record clicks, long-clicks and typing into a flow. |
| `ax batch <json\|-> [--json]` | Run ordered device-side steps (`act`, `idle`, `swipe`, `key`, `tree`, plus `click`/`setText`/`scroll`… aliases) in one round trip. |
| `ax shot [-o file.png] [--scale 1] [--json]` | Screenshot (best effort); `--json` includes width/height/scale. |
| `ax watch [--interval 400] [--json] [--count N]` | Stream `ui`/`app` events. |
| `ax run <file.js> [-- args...]` | Run a Bun script with the UI API injected. |
| `ax flow run <flow.json> [--lock] [--json] [--var k=v ...]` | Run a JSON flow (guards, retry, verified clicks); `--lock` blocks input until the run ends. |
| `ax scaffold [-o flow.json] [--force] [--json]` | Write a starter flow skeleton from the current screen. |
| `ax shell` | Interactive shell. |
| `ax schema` | Print the machine-readable command catalog (JSON on stdout). |
| `ax mcp` | Run the MCP stdio server (JSON-RPC 2.0, one object per line). |

Selector flags build one AND-group; `--or` starts another. Shorthand when no flags are
given: `#id`, `~desc`, `.cls`, `*substring`, `==exact`, otherwise exact text. Full flag
list and exit codes: [docs/PROTOCOL.md §5](docs/PROTOCOL.md#5-cli).

`ax launch` is more reliable when axbridge holds the **Display over other apps** grant
(`SYSTEM_ALERT_WINDOW`, an explicit background-activity-launch exemption). MainActivity has an
“Allow launching apps” button (status line shows `Overlay: granted|not granted`); in CI:
`adb shell appops set dev.axui.bridge SYSTEM_ALERT_WINDOW allow`. Without it, `launch` retries
(re-issue at ~2.5 s, HOME + re-issue at ~5 s) and may time out on some system screens.

## Output streams and exit codes

Human-readable output goes to **stderr**; machine output (`--json`, `--flat`) goes to
**stdout**. `ax status` is human output and writes to stderr. This makes piping safe:

```sh
ax tree --json | jq '.pkg'
ax find --text Login --all --json | jq 'length'
```

- `ax find` prints only the first match unless `--all` is given; `--json` always prints a
  JSON array of node objects.
- `ax tree` prints an indented tree by default; `--json` prints the whole `TreeInfo`
  (`pkg`, `activity`, `screen`, `rotation`, `ts`, `root`).
- `ax shot` writes the file and prints its path to stdout.
- `ax run` scripts send `log(...)` to stdout.
- Flow screenshot paths resolve relative to the current working directory.

| Exit code | Meaning |
|---|---|
| 0 | ok |
| 1 | device/op error |
| 2 | usage / invalid flow |
| 3 | bridge unreachable / service off / unauthorized |
| 4 | timeout |
| 5 | assertion failed (flows) |

## Agents and tools

`ax` is designed to be driven by an agent or another program:

- `ax analyze --query WORD --json` — full nested-tree search with ancestor hits, selector
  candidates checked for uniqueness, and the recommended action target.
- `ax do "<goal>" --json` — deterministic execution (`open`, `click`, `type … into …`,
  `wait`, `swipe`, `scroll`) with bounded scrolling, one alternate retry, and per-action
  verification.
- `ax screen --json` — compact screen map: package/activity plus a capped list of
  interactive nodes. Each node has a stable `key`, a single `label` (first non-empty
  text/desc among the node and its children), bounds, and state flags. `--all` includes
  non-interactive nodes, `--max N` changes the cap (default 80).
- `ax wait --json --text Login --timeout 10000` — poll until a selector appears
  (`--gone` waits for it to disappear). Timeout exits 4 and prints `{"found":false,"ms"}`.
- `ax schema` — one JSON document describing every command, its flags, whether it
  mutates the device, and where its output goes.
- `ax mcp` — an MCP stdio server (`initialize`, `tools/list`, `tools/call`) with exactly
  seven tools: `ax_inspect` (screen map, optional query and capture), `ax_act` (one
  verified action), `ax_auto` (structured `steps`), `ax_screenshot`, `ax_app`, `ax_service`
  (status/lock/unlock/disable), and `ax_flow`.

Mutating commands `click`, `type`, `swipe`, `key`, `launch`, `lock`, and `shot` accept
`--json` and print exactly one JSON object to stdout (`{"ok":true,"action":…,…}`);
human output stays on stderr. The recommended workflow — map the screen, pick a
`key`, act on it — is described in [AGENTS.md](AGENTS.md).

## Documentation

- [docs/DEVICE.md](docs/DEVICE.md) — install, enable, and the on-device functional checklist + limits.
- [docs/SETUP.md](docs/SETUP.md) — device setup, MIUI, service lifecycle, security, build/install.
- [docs/SCRIPTING.md](docs/SCRIPTING.md) — `ax run` scripts and the async UI API.
- [docs/FLOW.md](docs/FLOW.md) — JSON flow files.
- [examples/](examples/) — runnable flow examples: `bridge-selftest.json`, `login-template.json`.
- [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) — common failures and checks.
- [docs/PROTOCOL.md](docs/PROTOCOL.md) — HTTP wire contract and CLI reference.
