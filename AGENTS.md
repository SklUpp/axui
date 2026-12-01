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
`AX_TRACE=/path/calls.jsonl` appends one JSON line per device call (`ts, op, ms, ok,
code, bytes`); trace I/O errors are stderr warnings only.

Use `ax tree --interactive --json` for a pruned action map, `ax tree --json --since <hash>`
for `unchanged:true` or a sid delta, and `ax batch --json '<steps>'` to run ordered
`act`/`idle`/`swipe`/`key`/`tree` steps (or `click`/`longClick`/`setText`/`scroll`/`check`/
`uncheck`/`focus`/`imeEnter`/`paste`/`copy`/`cut` aliases) in one round trip. `ax current`
reports the foreground pkg/activity, `ax clipboard [get|set <text>]` moves clipboard text,
`ax gesture --path "x,y;x,y;..."` draws one stroke, and `ax record [-o flow.json]` turns
live clicks and typing into a runnable flow.

## 2. Map first, then act

```sh
ax screen --json                       # compact map of interactive nodes
ax find --text Login --json            # targeted lookup when you know the text
ax click --key 0.3                     # act on the exact node you just saw
```

`ax screen --json` returns `{pkg, activity, screen, rotation, ts, nodes, truncated}`.
Each node has `key`, `cls`, `text`, `desc`, `label`, `bounds`, and state flags. The
`label` is the first non-empty text/desc among the node and its descendants, so a
container reports the most useful child label. `truncated` means the map hit the
`--max` cap (default 80); raise `--max` or narrow with `ax find`.

Nodes also carry a stable `sid` (identity hash) and `focused`; `ax tree --json` exposes a root `hash`
over the full tree (including invisible subtrees and focus/geometry), so it can change without a new
screen. `ax act --sid S` survives tree shifts that invalidate `key`.

Prefer `ax act --click --key 0.3 --verify-pkg com.example.app`: it performs the action and waits for
the expected package/text to appear, so a single call proves the transition. Add `--verify-text S` or
`--verify-gone` when the package stays the same. `ax act` also takes `--sid`, `--scroll`, `--check`,
`--ime-enter`, `--paste`, `--copy`, `--cut`, `--focus`, and `--idem K` for safe retries. When the screen
may still be animating, call `ax idle --json` first and wait for `stable:true`.

Prefer `--key` for actions. A key is only valid for the tree it came from, so when the
screen changes, dump a fresh map. For multi-step work, one `ax run` script or one
`ax flow` file is more reliable than several process invocations.

Flow files can declare `guards` (dialog dismissers evaluated before every step, with a
per-guard cooldown) and `retry` groups, and clicks accept `verifyGone`/`verifyPkg`/
`verifyText` so a step fails when the transition did not happen. Start a new flow with
`ax scaffold --json` (or `ax scaffold -o flow.json`) to get a launch + `waitFor`
skeleton from the live screen, then replace the placeholder labels with stable ids.
Guards are flow-only; `ax run` scripts have no equivalent hook.

## 3. Analysis-first workflow

Let the program analyze the whole interface and execute deterministic steps before reaching for
selector flags:

```sh
ax analyze --query "Login" --json                      # full nested tree search + selector advice
ax do "open com.example.app; type bob into username; click Login" --json
ax do "click Hidden item" --max-scroll 5 --json        # scrolls when the target is absent
ax do "open Settings; click Wi-Fi" --dry-run --json    # print the flow without acting
```

`ax analyze` dumps the full tree including invisible nodes and reports every matching node (and descendants of a matching container), the ancestor
path, `id > desc > text > cls+text > boundsInside` candidates checked for uniqueness, and the
nearest action target. Without `--query` it prints a summary of classes, depths, interactive and
editable nodes, and duplicate labels.

`ax do` accepts `open`, `click`/`tap`, `long`, `type … into …`, `wait`, `swipe`, and
`scroll up|down`, separated by `;` or `->` (Russian `открой`, `нажми`, `введи … в …` also work).
Each segment re-analyzes the full tree, uses the nearest clickable ancestor (or an editable node for
typing), prefers a selector unique in the current tree, and falls back to `boundsInside` with a
warning. If a target is absent and a scrollable container exists, it swipes up to `--max-scroll`
times. Every action is verified (click/long: screen change, with package/target-presence fallback;
type: exact field text, then masked-length or empty-to-non-empty fallbacks with warnings; swipe:
hash or package/sid/text/checked change), polling every ~175 ms for up to 1.5 s so fragment
transitions are not mistaken for failures. One unique alternate selector is retried; without one,
only the primary is attempted.

Autonomy is bounded: `--max-actions 25` (default), `--max-scroll 5`, `--timeout 30000`. It never
invents click coordinates, never types unless the goal says so, and never presses back/home. It will
change device settings when the goal explicitly asks. Exit 0 means every segment verified; 1
unverified/not found; 2 usage/ambiguous/unsupported; 3 bridge unreachable; 4 timeout. The audit flow
is written under the OS temp dir and removed unless `--keep`.

```
## 4. Why blind selector chains fail

Selectors are evaluated against the **live** tree. If the foreground app or activity
changes — a system dialog, a permission prompt, a splash screen — the same text or id
may now match a different node or nothing at all. The bridge rejects stale keyed
actions with `stale_key`, and the CLI retries only briefly. Waits should target the
new screen explicitly:

```sh
ax wait --json --text "Welcome" --timeout 10000     # appears
ax wait --json --text "Sign in" --gone --timeout 5000
```

A timeout exits 4; with `--json` stdout is `{"found":false,"ms":…}`.

## 5. Output and exit codes

Human output goes to stderr. `--json`, `--brief`, and `ax schema` write exactly one
JSON document to stdout; `--flat` writes TSV; `ax watch --json` streams one JSON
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
`click`, `type`, `swipe`, `key`, `launch`, `screenshot`.

`ax launch` needs the **Display over other apps** grant (`SYSTEM_ALERT_WINDOW`) for reliable
background starts on API 29+; without it the op retries/HOMEs and can time out on system
screens. Grant it via MainActivity’s “Allow launching apps” button or
`adb shell appops set dev.axui.bridge SYSTEM_ALERT_WINDOW allow`.

One human-mode exception writes to stdout: `ax shot` prints the PNG filename there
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
3. `tools/list` → the main tools are `ax_analyze` and `ax_do`; escape hatches include
   `ax_screen`, `ax_tree`, `ax_find`, `ax_click`, `ax_type`, `ax_swipe`, `ax_key`, `ax_launch`,
   `ax_wait`, `ax_screenshot`, `ax_apps`, `ax_status`, `ax_off`, `ax_lock`, `ax_act`,
   `ax_windows`, `ax_idle`.
4. `tools/call` with `{name, arguments}`; the result content text is JSON except `ax_do`, whose
   text is a human summary and whose `structuredContent` carries `{ok, steps, warnings, errors?}`.
   Tool failures set `isError: true` and carry `{ok:false, code, error}`.

Call `ax_analyze` once (optionally with a query), then `ax_do` with a schema-validated
`steps` array (`open`, `click`/`long`, `type`, `wait`, `swipe`) — or a `goal` string. Use the
low-level tools only when `ax_do` cannot express the intent.

## 8. Safety

- Do not tap destructive controls (uninstall, factory reset, payment, delete) unless the
  task explicitly requires it.
- Do not dismiss system dialogs, grant permissions, or change device settings without
  explicit permission; those are outside the app under test.
- Screenshots may contain secrets (tokens, messages, personal data). Keep them out of
  logs and reports unless asked.
- Don't retry a failed tap blindly: re-map the screen and decide again.
- Stop automation with `ax off` (or the `ax_off` MCP tool), the **Stop** action on the
  `axbridge` notification, or Accessibility settings. `ax off` exits 0 once the bridge
  stops answering, including when it was already off.
- Block user input only when the user explicitly asks for it (`ax lock on`, or
  `ax do --lock` / `ax flow run --lock` for one run). Always unlock afterwards: the CLI
  wrappers do it in a `finally`, MCP callers must call `ax_lock {on:false}`. The overlay
  auto-expires, and its Unlock button, the notification Unlock action, and hardware
  Back/Home all remain available. Node actions and node `scroll` keep working; `swipe`,
  `gesture`, `click --xy`, and click coordinate fallbacks fail with a `locked` error, and
  `do`/flow swipe goals fail fast with "gestures are unavailable while input is locked".
  `lock` is answered off the op queue, so it is installed before the next action; the
  notification's **Lock 1 min**/**Unlock** action and the same buttons on the app screen
  are manual equivalents.

## 9. Verify your work

```sh
bun test              # unit + fake-bridge integration tests
bun scripts/e2e.ts    # closed-loop CLI/runner/flow/MCP checks; prints E2E PASS
```
