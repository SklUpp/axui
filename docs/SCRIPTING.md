# Scripting with `ax script`

`ax script <file.js> [-- args...]` runs a Bun script with the UI API injected as globals. Add `--json` to capture its stdout into `{ok, exitCode, output}`.
Every device interaction is one HTTP round trip, so **the whole API is async**: use
`await` everywhere. The contract is [PROTOCOL.md §6](PROTOCOL.md#6-script-runner-ax-run).

```sh
ax script login.js
ax script scrape.js -- --user bob --out list.json
```

Arguments after `--` are available in the injected `argv` array. `log(...)` writes to
stdout, `toast(message)` writes to stderr, and `exit(code)` ends the script.

## Core API

| Call | Result |
|---|---|
| `await text("OK").findOne()` | `NodeHandle \| null` |
| `await text("OK").find()` | `NodeHandle[]` |
| `await text("Sign in").waitFor(10000)` | `NodeHandle`; throws on timeout |
| `await exists(text("Welcome"))` | `boolean` |
| `await id("username").setText("bob")` | find + type in one call |
| `await click(540, 1200)` / `await longClick(540, 1200)` / `await press(540, 1200, 800)` | raw coordinate gesture |
| `await swipe(500, 1800, 500, 600, 300)` | `x1,y1,x2,y2,ms` |
| `await key("back")` | key event |
| `await launch("com.example.app")` | start app, wait for its window |
| `await currentPackage()` | foreground package |
| `await tree()` | `TreeInfo` |
| `await screenshot()` | `{png, width, height}` — PNG bytes as base64 in `png` |
| `await sleep(300)` | pause |
| `log(...)` / `toast(msg)` / `exit(code)` | local: stdout / stderr / exit status |

## Selector builders

Builders are chainable and immutable. Every terminal call (`find`, `findOne`,
`waitFor`, `exists`, `setText`) fetches a fresh tree; `find`/`findOne` accept
`{tree}` to reuse one you already dumped.

```js
const t = await tree();
const buttons = await text("OK").clickable().find({ tree: t });
await textContains("Item").find();
await id("username").setText("bob");
await text("Login").waitFor(10000);
```

Available builders (PROTOCOL §6): `text`, `textContains`, `textMatches`, `desc`,
`descContains`, `id`, `idContains`, `cls`, `clsContains`, `pkg`, `boundsSel`,
`clickable`, `scrollable`, `editable`, `checked`, `enabled`.

Rules from [PROTOCOL §3](PROTOCOL.md#3-selectors--evaluated-in-termux-never-on-the-device):

- Conditions in one selector are ANDed; an empty selector matches everything.
- Matching is DFS pre-order; results are in document order.
- `click()` uses the nearest self-or-ancestor that is clickable; if none is, it taps the
  centre of the matched bounds.
- `setText()` uses the nearest self-or-ancestor that is editable; if none is, it clicks
  the match and types into the focused input.

## NodeHandle

```
click() longClick() setText(s) bounds() id() text() desc() cls() pkg()
parent() children() index() key() clickable() exists()
```

Handles carry an `expect` guard. On `stale_key` (the UI changed between dump and
action) a handle re-dumps, re-locates the node by `id`/`text`/`bounds`, and retries
once. This is the client-side retry policy; it is not the same as `waitFor`, which
polls until a match appears.

## Examples

### Login flow

```js
await launch("com.example.app");
await id("username").setText("bob");
await id("password").setText("secret");
await text("Login").click();
await textContains("Welcome").waitFor(10000);
log("logged in");
```

### Scroll until found

```js
const target = text("Item 42");
let node = await target.findOne();
for (let i = 0; i < 20 && !node; i++) {
  await swipe(540, 1800, 540, 600, 300);
  await sleep(150);
  node = await target.findOne();
}
if (!node) throw new Error("item not found after scrolling");
await node.click();
```

### Screenshot to a file

```js
const shot = await screenshot();
await Bun.write("artifacts/screen.png", Buffer.from(shot.png, "base64"));
```

### Batch over cached tree

```js
const t = await tree();
const rows = await cls("android.widget.TextView").find({ tree: t });
for (const row of rows) log(row.text());
```

## Errors and exit codes

Device failures surface as thrown errors with a `code` (`not_found`, `stale_key`,
`unsupported`, `permission`, `device_error`, `timeout`, `unauthorized`, `unreachable`).
Wrap steps you can recover from:

```js
try {
  await text("Skip").click();
} catch (err) {
  log("no skip button:", err.message);
}
```

Script exit codes match the CLI ([PROTOCOL §5](PROTOCOL.md#5-cli)):

| Code | Meaning |
|---|---|
| 0 | ok |
| 1 | device/op error |
| 2 | usage |
| 3 | bridge unreachable / service off / unauthorized |
| 4 | timeout |
| 5 | assertion failed |

Use `exit(0)` for success and let an uncaught error fail the script. For declarative,
no-code flows, see [FLOW.md](FLOW.md). Flow `guards` (dialog dismissers) and `retry`
groups are flow-only features: the script API has no guard hook, so a script that must
survive recurring dialogs checks for them explicitly (for example
`await text("OK").click()` inside a helper) or runs the action through a flow.
