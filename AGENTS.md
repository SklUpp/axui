# AGENTS.md — driving Android apps with `ax`

Playbook for an agent or tool controlling an Android app through the `ax` CLI
(`axbridge` accessibility service). Prerequisites: Termux with Bun 1.2+, the
`axbridge` APK installed, and its accessibility service enabled.

## 1. Check the link first

```sh
ax doctor        # server, token, and accessibility service checks
ax status        # health summary; exits 3 when the service is not ready
```

A token comes from the app or `ax pair <token>`; `AX_URL`/`AX_TOKEN` override config.
`AX_URL` must be loopback (127.0.0.0/8, `::1`, `localhost`); the CLI refuses to send the
token to any other host unless `AX_ALLOW_REMOTE=1` is set.
`AX_TRACE=/path/calls.jsonl` appends one JSON line per device call (`ts, op, ms, ok,
code, bytes`); trace I/O errors are stderr warnings only.

Use `ax inspect --full --interactive --json` for a pruned action map, `ax inspect --full --json --since <hash>`
for `unchanged:true` or a sid delta, and `ax act --json --steps '<steps>'` to run ordered
`act`/`idle`/`swipe`/`key`/`tree` steps (or `click`/`longClick`/`setText`/`scroll`/`check`/
`uncheck`/`focus`/`imeEnter`/`paste`/`copy`/`cut` aliases) in one round trip. `ax inspect`
reports the foreground pkg/activity, `ax clipboard [get|set <text>]` moves clipboard text (`get` is best effort on Android 10+; it can return an empty clip),
`ax act gesture --path "x,y;x,y;..."` draws one stroke, and `ax flow record [-o flow.json]` turns
live clicks and typing into a runnable flow.

## 2. Map first, then act

```sh
ax inspect --json                       # compact map of interactive nodes
ax inspect --query Login --json         # word lookup with selector advice
ax act click --node 0.3                     # act on the exact node you just saw
```

`ax inspect --json` returns `{pkg, activity, screen, rotation, ts, nodes, truncated}`.
Each node has `key`, `cls`, `text`, `desc`, `label`, `bounds`, and state flags. The
`label` is the first non-empty text/desc among the node and its descendants, so a
container reports the most useful child label. `truncated` means the map hit the
`--max` cap (default 80); raise `--max` or narrow with `ax inspect --query`.

Nodes also carry a stable `sid` (identity hash) and `focused`; `ax inspect --full --json` exposes a root `hash`
over the full tree (including invisible subtrees and focus/geometry), so it can change without a new
screen. `ax act --sid S` survives tree shifts that invalidate `key`.

Prefer `ax act click --node 0.3 --verify-pkg com.example.app`: it performs the action and waits for
the expected package/text to appear, so a single call proves the transition. Add `--appear S` or
`--gone <key>` when the package stays the same. `ax act` also takes `--sid`, `--direction` for
scroll/swipe, `check`/`uncheck`/`imeEnter`/`paste`/`copy`/`cut`/`focus` actions, and `--idem K`
for safe retries on device actions. When the screen
may still be animating, call `ax inspect --wait-idle --json` first and wait for `stable:true`.

Prefer `--node` for keyed actions. A key is only valid for the tree it came from, so when the
screen changes, dump a fresh map. For multi-step work, one `ax script` script or one
`ax flow` file is more reliable than several process invocations.

Flow files can declare `guards` (dialog dismissers evaluated before every step, with a
per-guard cooldown) and `retry` groups, and clicks accept `verifyGone`/`verifyPkg`/
`verifyText` so a step fails when the transition did not happen. Start a new flow with
`ax flow scaffold --json` (or `ax flow scaffold -o flow.json`) to get a launch + `waitFor`
skeleton from the live screen, then replace the placeholder labels with stable ids.
Guards are flow-only; `ax script` scripts have no equivalent hook.

## 3. Analysis-first workflow

Let the program analyze the whole interface and execute deterministic steps before reaching for
explicit act targets:

```sh
ax inspect --query "Login" --json                      # full nested tree search + selector advice
ax auto "open com.example.app; type bob into username; click Login" --json
ax auto "click Hidden item" --max-scroll 5 --json        # scrolls when the target is absent
ax auto "open Settings; click Wi-Fi" --dry-run --json    # print the flow without acting
```

`ax inspect --query` dumps the full tree including invisible nodes and reports every matching node (and descendants of a matching container), the ancestor
path, `id > desc > text > cls+text > boundsInside` candidates checked for uniqueness, and the
nearest action target. Without `--query`, `ax inspect` prints the compact interactive map.

`ax auto` accepts `open`, `click`/`tap`, `long`, `type … into …`, `wait`, `swipe`, and
`scroll up|down`, separated by `;` or `->` (Russian `открой`, `нажми`, `введи … в …` also work).
Each segment re-analyzes the full tree, uses the nearest clickable ancestor (or an editable node for
typing), prefers a selector unique in the current tree, and falls back to `boundsInside` with a
warning. If a target is absent and a scrollable container exists, it swipes up to `--max-scroll`
times. Every action is verified (click/long: screen change, with package/target-presence fallback;
type: exact field text, then masked-length or empty-to-non-empty fallbacks with warnings; swipe:
hash or package/sid/text/checked change), polling every ~175 ms for up to 1.5 s so fragment
transitions are not mistaken for failures. One unique alternate selector is retried; without one,
only the primary is attempted.

Autonomy is bounded: `--max-actions 25` (default), `--max-scroll 5`, `--max-recover 2`,
`--timeout 30000`. A failed segment now walks the recovery ladder (settle, scroll, BACK,
allowlisted dialog dismiss, and relaunch via `auto --app` once per run) and verifies the
postcondition again. Two exact targets are ambiguous: the run fails with `code:"ambiguous"`
and the top candidates unless `--first` is given; `--within <selector>` scopes both matching
and scrolling, and a scope that matches nothing fails with `code:"scope_not_found"`.
`--sid`/`--node` always win over scored matches, and the chosen candidate is acted on by
key rather than a fresh first-match lookup. `--journal PATH` appends one JSON line per attempt. It never invents click
coordinates, never types unless the goal says so, and presses BACK only for recovery (disable
with `--no-back`). Exit 0 means every segment verified; 1 unverified/not found/ambiguous/
exhausted/scope_not_found; 2 usage/unsupported; 3 bridge unreachable; 4 timeout. The audit flow is written
under the OS temp dir and removed unless `--keep`.

When a run needs a human escape hatch, use the HUD: `ax auto --hud` / `ax flow run --hud`
shows a small `ax: <status>` bar with **Abort**. It occupies only
its own bounds and never blocks the app. Abort stops the loop, prints `aborted by user`, exits
1 with `code:"aborted"`, removes the HUD, clears the flag, and unlocks input if the run held
the lock. The client polls the abort flag before every step and about every 300 ms while the
run is active, including waits; local waits stop within one poll, while a bridge call already
in flight (launch, `act` verification) finishes first. `--no-hud` disables the bar. This is the standard interrupt for an unattended run —
prefer it to killing Termux.

```
## 4. Why blind selector chains fail

Selectors are evaluated against the **live** tree. If the foreground app or activity
changes — a system dialog, a permission prompt, a splash screen — the same text or id
may now match a different node or nothing at all. The bridge rejects stale keyed
actions with `stale_key`, and the CLI retries only briefly. Waits should target the
new screen explicitly:

```sh
ax act wait --json --text "Welcome" --timeout 10000     # appears
ax act wait --json --gone 0.7 --timeout 5000            # this tree key disappears
```

A timeout exits 4; with `--json` stdout is `{"found":false,"ms":…}`.

## 5. Output and exit codes

Human output goes to stderr. `--json`, `--brief`, and `ax schema` write exactly one
JSON document to stdout; `ax watch --json` streams one JSON
object per line (JSONL). Never parse stderr, and never expect extra stdout lines in
JSON modes.

| Exit | Meaning |
|---|---|
| 0 | ok |
| 1 | device/op error |
| 2 | usage error |
| 3 | bridge unreachable, service off, or unauthorized |
| 4 | timeout |
| 5 | assertion failed (flows) |

Mutating commands emit `{"ok":true,"action":…,…}` on stdout:
`act`, `auto`, `flow`, `open`, `screenshot`, `lock`.

`ax open` needs the **Display over other apps** grant (`SYSTEM_ALERT_WINDOW`) for reliable
background starts on API 29+; without it the op retries/HOMEs and can time out on system
screens. Grant it via MainActivity’s “Allow launching apps” button or
`adb shell appops set dev.axui.bridge SYSTEM_ALERT_WINDOW allow`.

One human-mode exception writes to stdout: `ax screenshot` prints the PNG filename there
(`--json` switches it to the screenshot document).

On failure, JSON modes still write exactly one document to stdout —
`{"ok":false,"code":…,"error":…}` — and keep the usual exit code; the human
diagnostic goes to stderr.

## 6. Machine-readable catalog

```sh
ax schema | jq '.commands[] | {name, usage, mutates, output}'
```

Use it instead of scraping `ax help`; it lists flags, defaults, and whether a command
changes device state.

## 7. MCP

`ax mcp` speaks MCP over stdio: JSON-RPC 2.0, one JSON object per line, responses on
stdout, diagnostics on stderr, EOF exits 0. It reads `AX_URL`/`AX_TOKEN` like the CLI.

1. `initialize` → protocol version, `tools` capability, server name `axui`.
2. `notifications/initialized` → no response.
3. `tools/list` → exactly seven tools: `ax_inspect`, `ax_act`, `ax_auto`, `ax_screenshot`,
   `ax_app`, `ax_service`, `ax_flow`.
4. `tools/call` with `{name, arguments}`. `ax_inspect` returns a text summary plus
   structured `{pkg, nodes, total, ...}`; `ax_act`/`ax_auto` failures set `isError: true`
   with the partial structured document and a failure screenshot. `ax_screenshot` returns
   image content plus geometry.

Call `ax_inspect` once (optionally with a `query`), then `ax_auto` with a schema-validated
`steps` array (`open`, `click`/`long`, `type`, `wait`, `swipe`) — or a `goal` string. Use
`ax_act` for a single verified action, `ax_screenshot` only when an image is needed, and
`ax_service` for status/lock/unlock/disable. `ax_auto` and `ax_flow` lock input by
default too; pass `lock:false` for runs that need gestures.

## 8. Safety

- Do not tap destructive controls (uninstall, factory reset, payment, delete) unless the
  task explicitly requires it.
- Do not dismiss system dialogs, grant permissions, or change device settings without
  explicit permission; those are outside the app under test.
- Screenshots may contain secrets (tokens, messages, personal data). Keep them out of
  logs and reports unless asked.
- Don't retry a failed tap blindly: re-map the screen and decide again.
- Stop automation with `ax disable` (or the `ax_service {op:"disable"}` MCP tool), the **Stop** action on the
  `axbridge` notification, or Accessibility settings. `ax disable` exits 0 once the bridge
  stops answering, including when it was already off.
- `auto`/`flow run` lock input by default (`--no-lock` opts out); `ax lock on` locks
  outside a run only when the user asks for it. Always unlock afterwards: the CLI
  wrappers do it in a `finally`, MCP callers must use `ax_service {op:"unlock"}`. The overlay
  auto-expires, and its Unlock button, the notification Unlock action, and hardware
  Back/Home all remain available. Node actions and node `scroll` keep working; `swipe`,
  `gesture`, `act click --at`, and click coordinate fallbacks fail with a `locked` error, and
  `auto`/flow swipe goals fail fast with "gestures are unavailable while input is locked".
  `lock` is answered off the op queue, so it is installed before the next action; the
  notification's **Lock 1 min**/**Unlock** action and the same buttons on the app screen
  are manual equivalents.
- For a long unattended run, let the HUD be the interrupt: `ax auto --hud` / `ax flow run --hud`
  shows it by default. Tapping **Abort** stops the client loop, exits `1` with
  `code:"aborted"`, removes the HUD, and releases any input lock. Unlocking through
  `ax lock off`, the overlay, or the notification while the HUD is visible also aborts the run.

## 9. Verify your work

```sh
bun test              # unit + fake-bridge integration tests
bun scripts/e2e.ts    # closed-loop CLI/runner/flow/MCP checks; prints E2E PASS
```
