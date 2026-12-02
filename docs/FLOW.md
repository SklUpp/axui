# Flows

A flow is a JSON file of declarative steps, run without writing code:

```sh
ax flow run login.json
ax flow run login.json --json
ax flow run login.json --var user=alice --var pass=secret
ax flow run login.json --app com.example.app --hud   # launch first, HUD on
ax flow run login.json --timeout 300000                # whole-run deadline (1..600000 ms)
```

`--timeout <ms>` caps the whole run, including replay and guards (1..600000, default
unbounded); expiry exits `4`. `--app <pkg|label>` launches the app (or resolves a label) before the first step, so the
flow can start from a cold screen without a `launch` step. Plain `--app` does not show an overlay; `--lock` blocks input for the run. `--hud` shows the floating
`ax: <status>` bar with **Abort**; it is opt-in with `--hud` and is disabled
by `--no-hud`. The bar is removed after every run, including failures and SIGINT/SIGTERM.

This page documents the step set and flow-level fields; the TypeScript shape is
`Flow`/`FlowStep`/`FlowGuard` in `src/types.ts`.

## Schema

```json
{
  "name": "login",
  "app": "com.example.app",
  "vars": { "user": "bob" },
  "guards": [
    { "sel": [{ "text": "OK" }], "action": "click", "cooldownMs": 1000 }
  ],
  "steps": [
    { "launch": { "app": "com.example.app", "timeoutMs": 15000 } },
    { "waitFor": { "sel": [{ "text": "Sign in" }], "timeoutMs": 10000 } },
    { "type": { "sel": [{ "id": "username" }], "text": "${user}" } },
    { "click": { "sel": [{ "text": "Login" }] } },
    { "assert": { "sel": [{ "textContains": "Welcome" }], "exists": true, "timeoutMs": 5000 } },
    { "screenshot": { "path": "artifacts/login.png" } },
    { "sleep": 300 }
  ]
}
```

| Field | Meaning |
|---|---|
| `name` | Flow name, reported in output. |
| `app` | Optional default package for the flow. |
| `restart` | `true` allows the `relaunch` recovery rung (launch the app and replay completed steps once). |
| `vars` | String variables for `${var}` substitution. |
| `guards` | Optional trap list evaluated before every step (max 8), see [Guards](#guards). |
| `steps` | Ordered list of steps. |

## Steps

Exactly **one** action key per step, plus optional `"id"`, `"onFail"`,
`"recover"` and `"onAmbiguous"`.

| Step | Fields |
|---|---|
| `launch` | `{ app, timeoutMs? }` — start app, wait until its window is active. |
| `waitFor` | `{ sel, timeoutMs? }` — poll until a selector matches, else fail (exit 4). |
| `waitGone` | `{ sel, timeoutMs? }` — poll until a selector matches nothing, else fail (exit 4, `selector still present`). |
| `click` | `{ sel, long?, verifyGone?, verifyPkg?, verifyText?, timeoutMs? }` — click the resolved match (node action, coordinate fallback). A selector with several actionable matches fails as ambiguous unless the step sets `"onAmbiguous":"first"`. With any `verify*` field the click goes through `act` (verify `timeoutMs` clamped to 0..55000) and `verified:false` fails with exit 5. |
| `type` | `{ sel?, key?, text, clear? }` — set text; `sel` must be non-empty when present; omit `sel` to target the focused input. |
| `swipe` | `{ x1, y1, x2, y2, ms? }` |
| `key` | `{ name }` — `back`, `home`, `recents`, … |
| `assert` | `{ sel?, exists?, gone?, pkg?, timeoutMs? }` — assert node presence (`exists` defaults to `true`), absence (`gone: true` or `exists: false`) and/or the foreground package. Failure exits 5. |
| `assertApp` | `{ pkg }` — assert the foreground package. Failure exits 5. |
| `retry` | `{ steps, attempts (1..5), delayMs? }` — run the nested steps; on any failure wait `delayMs` and re-run from the first nested step (nested `retry` is rejected). |
| `setVar` | `{ name, sel?, field?, value? }` — set a variable to a literal (`value`) or to the resolved match's `text`/`desc`/`id`/`cls` (`sel` + `field`, default `text`). Ambiguous selectors follow the step's `onAmbiguous` rule. Later steps can use `${name}`. |
| `screenshot` | `{ path?, var? }` — write a PNG (best effort; needs API 30+). At least one of `path` or `var` is required; without `path` a timestamped `axshot-*.png` is used and `var` stores the saved path for later `${var}` use. |
| `sleep` | milliseconds (number). |
| `toast` | string — print the message to stderr. |
| `log` | string — print a log line to stdout. |

`sel` is a `Selector`: an array of conditions, all conditions ANDed. An empty selector
matches everything. Conditions use the fields described in
[PROTOCOL §3](PROTOCOL.md#3-selectors--evaluated-in-termux-never-on-the-device): text/id/desc/cls,
boolean flags, `bounds*`, `depth`, `hasChild`, `not`, plus the structural `role`,
`rightOf`/`leftOf`/`above`/`below` and `within`. Relations anchor on bounds geometry; prefer
`id`/`desc` when the screen can rotate or scale, and keep a label fallback.

## Recovery and ambiguity

Every step retries through a bounded ladder after a failure: recognized system
permission dialogs are evaluated first and grant an allow control (only with
`--allow-permissions`) before settle/BACK so BACK cannot cancel them; otherwise settle
(wait idle up to 750 ms), scroll inside the target screen, press BACK, dismiss an
allowlisted safe dialog, then (only with flow `restart:true` or step
`recover:{relaunch:true}`) launch the app again and replay completed steps once.
Budgets: 5 scrolls, 2 BACK presses, 1 relaunch per run; `recover` selects how many
recovery actions may run per step. With `--allow-permissions` off, a recognized permission dialog
stops the run with a `--allow-permissions` diagnostic instead of being dismissed.

`flow run --allow-permissions` is off by default. When set, the whole run may grant
real OS permissions: it taps only `Allow` / `While using the app` / `Only this time` /
`При использовании приложения` (or the other Russian equivalents) on recognized
permissioncontroller, MIUI security, and Android 8/9 package-installer dialogs, with no
grant limit. `--max-actions` still applies and can stop the run first. It never taps
Deny and never confirms
accessibility, device-admin, install-unknown, overlay, IME, or default-app screens.
Each grant is a `permission:` warning in the step record; warnings survive an abort.

```json
{ "click": { "sel": [{ "text": "Continue" }] },
  "recover": { "back": true, "relaunch": true, "max": 3 } }
```

`recover:false` disables the ladder; `recover:true` uses the defaults (back enabled,
relaunch off, max 2). A selector that matches more than one actionable node fails
with `code:"ambiguous"` and the top candidates; `"onAmbiguous":"first"` acts on the
top candidate with a warning. `--first` is the CLI equivalent for `ax auto`.
Assertions keep exit 5; exhausted recovery exits 1 with `code:"exhausted"`.

Ambiguity candidates keep the matched label node's `text`, `desc`, `sid`, `cls`,
`role`, `bounds`, and (when `key` names a different action target) `target:{key,role,
bounds}`. `key` is always the acted-on node. Hints: `path`, `id`, `unique`,
`anchor`, `relative`, and `suggested` — a selector verified to resolve back to that
`key`. Fields containing device text are marked
`untrusted:{provenance:"device-ui",fields:["candidates","observed"]}`. `flow run
--json` emits `suggested` (use it as a step `sel`). MCP `ax_flow` returns only
`{ok, exitCode}`, so run `ax flow run --json` when candidate hints are needed.

`flow run --within <selector>` scopes every target lookup and recovery scroll,
including `waitFor`, `waitGone`, `assert`, click verification and guard selectors. When
the scope selector matches nothing the run fails with `code:"scope_not_found"`
(exit 1) instead of falling back to the whole screen. A nested step inside `retry`
may not set `recover` (rejected with exit 2); nested steps still inherit `--within`.

Ambiguity applies to label/id/desc selectors and duplicate ids. A structural-only
selector (`pkg`, `clickable`, `bounds*`, `depth`, `hasChild`, `not`, …) that matches
several nodes deliberately uses tree order (the first node in the tree) so older
flows keep working. Scoped `verifyText` only accepts matching text inside `--within`.

Use `--journal PATH` to append one JSON line per attempt
(`ts,step,action,attempt,strategy,screenId,ok,ms`) and `--shot-on-fail` to capture
a PNG on failed attempts.

## Variables

`${var}` substitution applies to **every string** in the flow: step fields, selectors,
paths, log messages. Values come from `vars`, overridden by `--var k=v`:

```sh
ax flow run login.json --var user=alice
```

On success `${user}` becomes `alice` in all steps. Define every variable the flow uses
in `vars` or pass it with `--var`.

## Guards

`guards` dismiss recurring, uninteresting UI (permission dialogs, cookie banners,
"app not responding") without failing the flow:

```json
"guards": [
  { "sel": [{ "text": "OK" }], "action": "click" },
  { "sel": [{ "id": "android:id/aerr_wait" }], "action": "back", "cooldownMs": 2000 }
]
```

Before each step the guards are evaluated in order. When a guard selector matches,
its action runs (`click` on the first match, or the `back`/`home` key), the line
`guard: <action> <label>` is written to stderr, and the flow continues (guard
actions never change the exit code).
A guard stays quiet for `cooldownMs` (default 1000) after firing, so a selector that
never disappears cannot loop. Actor timeouts are 5 s. Guard failures (stale nodes,
bridge errors) are logged and never fail the flow. Guards run only in flows; the
`ax script` script API has no guard hook.

Guards are a fallback, not a control-flow tool: write explicit steps whenever the
screen is predictable.

## Retry

`retry` wraps a group of steps that may need more than one attempt (a flaky
navigation, a screen that sometimes lags):

```json
{
  "retry": {
    "attempts": 3,
    "delayMs": 500,
    "steps": [
      { "click": { "sel": [{ "text": "Login" }], "verifyText": "Welcome", "timeoutMs": 2000 } }
    ]
  }
}
```

Any failure inside `steps` re-runs the whole group from its first step; the last
error is reported when all attempts fail. `attempts` is an integer 1..5, and a
`retry` inside `retry` is rejected at load time. `onFail:"continue"` on nested steps
is not consulted: a failed nested step always ends that attempt.

## Variables from the screen

`setVar` captures runtime values, e.g. a confirmation code or the logged-in name:

```json
{ "setVar": { "name": "title", "sel": [{ "id": "headline" }], "field": "text" } },
{ "waitFor": { "sel": [{ "text": "${title}" }] } }
```

`value` and `sel` are mutually exclusive; `field` is only valid with `sel`. `value`
may be an empty string. `setVar` wins over `vars`/`--var`: the substitution happens
when the step runs, not when the flow loads.

## Failure handling

`onFail` controls a failed step:

| Value | Behaviour |
|---|---|
| `abort` (default) | Stop the flow and fail. |
| `continue` | Record the failure and run the next step. |

```json
{ "click": { "sel": [{ "text": "Skip" }] }, "onFail": "continue" }
```

Use `continue` for optional steps (dismiss dialogs, skip onboarding), not for steps
whose result later steps depend on.

## Output contract

`--json` prints **one JSON line per step**:

```json
{"index":1,"step":"launch","ok":true,"ms":812,"value":{"pkg":"com.example.app"}}
{"index":2,"step":"waitFor","ok":true,"ms":145,"value":{"key":"0.1.2","text":"Sign in"}}
{"index":3,"step":"type","ok":false,"ms":300,"error":"stale_key"}
```

`--json` writes these lines to stdout. Fields: `index` (1-based), `step` (the `id` label
when present), `ok`, `ms`, optional `value` and `error`. A recovered step adds
`attempts` and `recovered:true`; ambiguity failures add `code:"ambiguous"`,
`candidates` and `observed`; exhausted recovery adds `code:"exhausted"`, `attempts`
and `observed`. Without `--json`,
output is human-readable. An abort (HUD button or unlocking input mid-run) stops the flow,
prints `aborted by user` to stderr, and with `--json` adds one final
`{"ok":false,"code":"aborted"}` line; the exit code is `1`. A failing flow exits with the matching CLI code
(`1` device error, ambiguity, exhaustion or missing scope, `4` timeout, `5` assertion failure — see
[PROTOCOL §5](PROTOCOL.md#5-cli)).

## Scaffold

`ax flow scaffold` reads the current screen and writes a starter flow with a `launch`,
up to eight `waitFor` placeholders built from distinct interactive labels, and a
final `{ "log": "TODO" }`:

```sh
ax flow scaffold                        # JSON skeleton on stdout, note on stderr
ax flow scaffold -o flow.json           # write the file, note on stderr
ax flow scaffold -o flow.json --force   # overwrite an existing file
ax flow scaffold --json                 # stdout stays pure JSON
```

It never clicks anything. Each `waitFor` uses the strongest field the node itself
exposes (`text`, then `desc`, then `id`, then `cls`), so review the placeholders and
replace weak `cls` matches with stable ids before running. `-o` refuses to overwrite
an existing file without `--force`, and an empty `-o` value is a usage error.

## Screenshot paths

`{"screenshot": {"path": "artifacts/login.png"}}` writes the PNG to that path.
Add `"var": "shot"` to capture the path for later steps; omit `path` to write a
timestamped `axshot-*.png` in the current directory.
Relative paths resolve from the directory `ax` runs in, so create the directory first:

```sh
mkdir -p artifacts
ax flow run login.json
```

Screenshots are best effort: on unsupported devices the step fails with
`code:"unsupported"` (see [TROUBLESHOOTING](TROUBLESHOOTING.md#screenshot-unsupported)).

## Practical tips

- **Wait before acting.** Follow `launch` with `waitFor` on a stable element; a click
  sent too early hits the previous screen.
- **Assert after acting.** A click that succeeds only means the event was delivered.
  Assert the expected next state (`assert` with `exists: true`).
- **Prefer `id` selectors** — text changes with locale and state.
- **Keep one action per step** so `--json` output is easy to consume.
- **Dismiss optional UI with `onFail: "continue"`**, never with a broad selector that
  could match the wrong node.
