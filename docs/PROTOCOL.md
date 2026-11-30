# axbridge ⇄ ax protocol (v2, direct)

Termux talks **directly** to the `axbridge` APK over loopback HTTP. No adb, no root, no third-party
automation app, no relay daemon.

```
ax CLI (Bun, Termux) ──HTTP 127.0.0.1:9318──▶ axbridge APK
   selects nodes locally, sends key/x,y        AccessibilityService does the acting
```

Type source of truth: `src/types.ts`. The Java side builds the same JSON shapes; keep them in sync.

- Base URL: `http://127.0.0.1:9318` (configurable `AX_URL`).
- Auth: every request carries `x-ax-token: <token>`. 16 hex chars, generated on first app start,
  shown in the app. `ax pair <token>` stores it in `~/.config/axui/config.json` (mode 0600).
  Missing/wrong token → `401 {"ok":false,"code":"unauthorized"}`.
- JSON UTF-8, `content-type: application/json`. All responses carry `ok`; failures also carry
  `code` and `error`.

## 1. Endpoints

| Method | Path | Body / query | Response |
|---|---|---|---|
| GET | `/` | — | `{name:"axbridge", version, ops:[...]}` |
| GET | `/health` | — | `Health` |
| POST | `/cmd` | `{op, args?, timeoutMs?}` | `{ok, value?, error?, code?, ms}` |
| GET | `/events?since=<id>&wait=25000` | — | `{events:[Event], next}` |
| GET | `/tree?depth=&visibleOnly=` | — | `TreeInfo` (shorthand for `/cmd` `tree`) |

`*/health`:

```json
{"ok":true,"version":"0.1.0","uptimeMs":12345,"agent":{
  "connected":true,"ready":true,"pkg":"com.example.app","sdk":31,"model":"2109119DG","lastSeen":1700000000000}}
```

`connected`/`ready` are true when the AccessibilityService is bound. `pkg` is the active package.
The server runs only while the service is enabled: it is started in `onServiceConnected` and stopped in
`onUnbind`/`onDestroy`, so a listening port implies a live accessibility bridge.

`/cmd` executes synchronously on the service thread; `ms` is server-side duration. `timeoutMs` (default
10000, max 60000) bounds the wait; on expiry `504 {"ok":false,"code":"timeout"}`.

`/events`: ring buffer of the last 200 events. `since` is exclusive (default 0 = everything retained).
If nothing new, hold up to `wait` ms (cap 25000) then return `{"events":[],"next":<last id>}`.
Event: `{"id":1,"kind":"ui|app|log|hello","ts":1700000000000,"data":{...}}`.
The bridge emits at most one `ui` event per 250 ms (coalesced) with
`{"pkg":"...","cls":"...","hash":"<fnv of visible text>"}`, plus `hello` on service connect and
`app` when the foreground package changes.

## 2. Tree node (`tree` value)

```json
{"pkg":"com.example.app","activity":"com.example.app/.Main","screen":{"width":1080,"height":2400},
 "rotation":0,"ts":1700000000000,
 "root":{"key":"0","idx":0,"depth":0,"cls":"android.widget.FrameLayout","id":"","text":"","desc":"",
         "pkg":"com.example.app","bounds":[0,0,1080,2400],"clickable":false,"longClickable":false,
         "scrollable":false,"editable":false,"checkable":false,"checked":false,"selected":false,
         "enabled":true,"visible":true,"children":[]}}
```

- `key` = dot-joined `idx` path from the root ("0.2.1"). Re-resolved on the device before acting.
- `text`, `desc`, `id` are never null; absent → `""`.
- `visible` = `isVisibleToUser()`; with `visibleOnly=true` (default) pruned subtrees are removed from the
  payload entirely.
- `activity` is the latest window/class hint (`pkg/.Class` when known, else `pkg`).
- Traversal: active window first, then other windows of the same package if reachable.
- `depth` (default unlimited) truncates the dump.

## 3. Selectors — evaluated in Termux, never on the device

`shared/selector.js` (ES5, shared with tests) matches nodes from a dumped `TreeInfo`.
`Selector = Condition[]`; match = **any** group where **every** present field matches (AND); empty selector
matches everything. DFS pre-order, matches returned in document order.

Fields: `text, textContains, textStartsWith, textMatches` (regex on `text`);
`desc, descContains, descMatches`; `id, idContains`; `cls, clsContains`; `pkg`;
booleans `clickable, longClickable, scrollable, editable, checkable, checked, selected, enabled, visible`;
`depth`, `idx`; `boundsInside:[l,t,r,b]`, `boundsContains:[l,t,r,b]`; `areaMin`, `areaMax`; `point:[x,y]`;
`hasChild: Condition`; `not: Condition`.

Action resolution (Termux side, then one `/cmd`):

- `click`: first match → nearest self-or-ancestor with `clickable` → `POST click {key, expect}`.
  If nothing is clickable, tap the centre: `click {x, y}`.
- `setText`: nearest self-or-ancestor with `editable` → `setText {key, text, clear}`. If none, click the
  match, then `setText {text}` without a key (applies to the focused input).
- Retry policy lives client-side: `--timeout` re-dumps and re-matches every 120 ms.

`expect` guard: `{text?, id?, cls?, bounds?}`. The bridge verifies the node at `key` still matches before
acting; mismatch → `409 {"ok":false,"code":"stale_key"}` and the client re-dumps and retries.

## 4. Ops (`POST /cmd`)

| op | args | value |
|---|---|---|
| `ping` | `{}` | `{ready, sdk, model}` |
| `tree` | `{depth?, visibleOnly?}` | `TreeInfo` (§2) |
| `click` | `{key? | x?, y?, long?, expect?}` | `{clicked:{key,text,bounds,byCoord}, ms}` |
| `setText` | `{key?, text, clear?}` | `{key, text}` |
| `swipe` | `{x1,y1,x2,y2,ms?}` | `{ms}` |
| `gesture` | `{points:[[x,y],...], ms?}` | `{ms}` |
| `key` | `{name}` | `{name}` |
| `launch` | `{pkg, timeoutMs?}` | `{pkg, ms}` |
| `currentApp` | `{}` | `{pkg, activity}` |
| `screenshot` | `{scale?}` | `{png, width, height}` (best effort, needs API 30+ and service capability) |
| `clipboard` | `{get?, set?}` | `{text}` |
| `apps` | `{}` | `{apps:[{pkg, label}]}` |

`key` names: `back home recents notifications quickSettings powerDialog splitScreen volumeUp volumeDown`.

`click` with `key` requires the node to exist and match `expect`; it performs `ACTION_CLICK` on the node,
falling back to a centre-point gesture when the action reports failure. `click` with `x,y` is a raw tap.
`long:true` uses long-press (action or 600 ms gesture). Bounds are [left, top, right, bottom] in pixels.

`launch` starts `getLaunchIntentForPackage(pkg)` with `FLAG_ACTIVITY_NEW_TASK`, then waits until the active
package equals `pkg`. Unknown/not-launchable package → `code:"not_found"`.

`setText` uses `ACTION_SET_TEXT` on the target (or focused) editable; `clear:true` sends an empty value first.
Non-editable target → `code:"not_found"`.

Errors: `bad_request, unauthorized, not_found, stale_key, unsupported, permission, device_error, timeout`.

## 5. CLI

```
ax pair <token>                          store token (also: AX_TOKEN / AX_URL env)
ax init                                  create empty config
ax doctor                                check app server, token, service state, termux deps
ax status                                /health summary
ax apps                                  launchable packages
ax launch <pkg|label> [--timeout 10000]  start app and wait until its window is active
ax tree [--json|--tree|--flat] [--depth N] [--all]
ax find [selector flags] [--all] [--json]
ax click [selector flags | --key K | --xy X,Y] [--long] [--timeout 5000]
ax type [selector flags] --text S [--clear]
ax swipe X1 Y1 X2 Y2 [--ms 300]
ax key <name>
ax shot [-o file.png]
ax watch [--interval 400] [--json] [--count N]
ax run <file.js> [-- args...]
ax flow run <flow.json> [--json] [--var k=v ...]
ax shell
```

Selector flags build one AND-group: `--text S --text-contains S --text-regex S --id S --id-contains S
--desc S --desc-contains S --cls S --pkg S --clickable --scrollable --editable --checked --enabled
--bounds L,T,R,B --inside L,T,R,B --area-min N --area-max N --depth N [--or]...`; `--or` starts a new
group. Positional shorthand when no flags: `#id` id exact, `~desc` desc exact, `.cls` cls exact,
`*sub` textContains, `==text` text exact, anything else text exact.

Exit codes: `0` ok, `1` device/op error, `2` usage, `3` bridge unreachable/service off, `4` timeout,
`5` assertion failed.

## 6. Script runner (`ax run`)

Bun script with globals injected. The whole API is **async** (every device interaction is an HTTP round
trip), so scripts use `await`:

```js
const node = await text("OK").findOne();        // NodeHandle | null
await node?.click();
await text("Sign in").waitFor(10000);           // NodeHandle, throws on timeout
const items = await textContains("Item").find(); // NodeHandle[]
await exists(text("Welcome"));                   // boolean
await id("username").setText("bob");             // find + type in one call
await launch("com.example.app");                 // waits for the app window
await swipe(500, 1800, 500, 600, 300);           // x1,y1,x2,y2,ms
await click(540, 1200); await longClick(540, 1200); await press(540, 1200, 800);
await key("back"); await sleep(300); await toast("done");
const app = await currentPackage(); const t = await tree(); const png = await screenshot();
log("step", 1); exit(0);
```

Selector builders: `text, textContains, textMatches, desc, descContains, id, idContains, cls, clsContains,
pkg, boundsSel, clickable, scrollable, editable, checked, enabled` — chainable and immutable; each call
dumps a fresh tree unless a tree was pre-fetched with `tree()` and passed to `find({tree})`.

NodeHandle: `click() longClick() setText(s) bounds() id() text() desc() cls() pkg() parent() children()
index() key() clickable() exists()`. Actions re-verify with `expect`; on `stale_key` the handle re-dumps,
re-locates by `id`/`text`/`bounds` and retries once.

## 7. Flow file (JSON)

```json
{
  "name": "login",
  "app": "com.example.app",
  "vars": {"user": "bob"},
  "steps": [
    {"launch": {"app": "com.example.app", "timeoutMs": 15000}},
    {"waitFor": {"sel": [{"text": "Sign in"}], "timeoutMs": 10000}},
    {"type": {"sel": [{"id": "username"}], "text": "${user}"}},
    {"click": {"sel": [{"text": "Login"}]}},
    {"assert": {"sel": [{"textContains": "Welcome"}], "exists": true, "timeoutMs": 5000}},
    {"screenshot": {"path": "artifacts/login.png"}},
    {"sleep": 300}
  ]
}
```

Steps: `launch, waitFor, click, type, swipe, key, assert, screenshot, sleep, toast, log` — exactly one key
per step plus optional `"id"` label and `"onFail":"abort|continue"` (default abort). `${var}` substitution
applies to every string; `--var k=v` overrides `vars`. `--json` prints one line per step:
`{index, step, ok, ms, value?, error?}`.
