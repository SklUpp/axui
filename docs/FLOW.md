# Flows

A flow is a JSON file of declarative steps, run without writing code:

```sh
ax flow run login.json
ax flow run login.json --json
ax flow run login.json --var user=alice --var pass=secret
```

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
| `vars` | String variables for `${var}` substitution. |
| `guards` | Optional trap list evaluated before every step (max 8), see [Guards](#guards). |
| `steps` | Ordered list of steps. |

## Steps

Exactly **one** action key per step, plus optional `"id"` and `"onFail"`.

| Step | Fields |
|---|---|
| `launch` | `{ app, timeoutMs? }` — start app, wait until its window is active. |
| `waitFor` | `{ sel, timeoutMs? }` — poll until a selector matches, else fail (exit 4). |
| `waitGone` | `{ sel, timeoutMs? }` — poll until a selector matches nothing, else fail (exit 4, `selector still present`). |
| `click` | `{ sel, long?, verifyGone?, verifyPkg?, verifyText?, timeoutMs? }` — click the first match (node action, coordinate fallback). With any `verify*` field the click goes through `act` (verify `timeoutMs` clamped to 0..55000) and `verified:false` fails with exit 5. |
| `type` | `{ sel?, key?, text, clear? }` — set text; omit `sel` to target the focused input. |
| `swipe` | `{ x1, y1, x2, y2, ms? }` |
| `key` | `{ name }` — `back`, `home`, `recents`, … |
| `assert` | `{ sel?, exists?, gone?, pkg?, timeoutMs? }` — assert node presence (`exists` defaults to `true`), absence (`gone: true` or `exists: false`) and/or the foreground package. Failure exits 5. |
| `assertApp` | `{ pkg }` — assert the foreground package. Failure exits 5. |
| `retry` | `{ steps, attempts (1..5), delayMs? }` — run the nested steps; on any failure wait `delayMs` and re-run from the first nested step (nested `retry` is rejected). |
| `setVar` | `{ name, sel?, field?, value? }` — set a variable to a literal (`value`) or to the first match's `text`/`desc`/`id`/`cls` (`sel` + `field`, default `text`). Later steps can use `${name}`. |
| `screenshot` | `{ path?, var? }` — write a PNG (best effort; needs API 30+). At least one of `path` or `var` is required; without `path` a timestamped `axshot-*.png` is used and `var` stores the saved path for later `${var}` use. |
| `sleep` | milliseconds (number). |
| `toast` | string — print the message to stderr. |
| `log` | string — print a log line to stdout. |

`sel` is a `Selector`: an array of conditions, all conditions ANDed. An empty selector
matches everything. Conditions use the same fields as the CLI selectors
(`text`, `textContains`, `textMatches`, `id`, `desc`, `cls`, `pkg`, boolean flags,
`bounds*`, `depth`, `hasChild`, `not`, …) — see
[PROTOCOL §3](PROTOCOL.md#3-selectors--evaluated-in-termux-never-on-the-device).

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
when present), `ok`, `ms`, optional `value` and `error`. Without `--json`,
output is human-readable. A failing flow exits with the matching CLI code
(`1` device error, `4` timeout, `5` assertion failure — see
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
