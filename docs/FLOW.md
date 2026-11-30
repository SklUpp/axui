# Flows

A flow is a JSON file of declarative steps, run without writing code:

```sh
ax flow run login.json
ax flow run login.json --json
ax flow run login.json --var user=alice --var pass=secret
```

The schema and step set are defined in [PROTOCOL.md §7](PROTOCOL.md#7-flow-file-json);
the TypeScript shape is `Flow`/`FlowStep` in `src/types.ts`.

## Schema

```json
{
  "name": "login",
  "app": "com.example.app",
  "vars": { "user": "bob" },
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
| `steps` | Ordered list of steps. |

## Steps

Exactly **one** action key per step, plus optional `"id"` and `"onFail"`.

| Step | Fields |
|---|---|
| `launch` | `{ app, timeoutMs? }` — start app, wait until its window is active. |
| `waitFor` | `{ sel, timeoutMs? }` — poll until a selector matches, else fail. |
| `click` | `{ sel, long? }` — click the first match (node action, coordinate fallback). |
| `type` | `{ sel?, key?, text, clear? }` — set text; omit `sel` to target the focused input. |
| `swipe` | `{ x1, y1, x2, y2, ms? }` |
| `key` | `{ name }` — `back`, `home`, `recents`, … |
| `assert` | `{ sel, exists?, timeoutMs? }` — assert presence (`exists` defaults to `true`) or absence (`false`). |
| `screenshot` | `{ path }` — write a PNG (best effort; needs API 30+). |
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

## Screenshot paths

`{"screenshot": {"path": "artifacts/login.png"}}` writes the PNG to that path.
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
