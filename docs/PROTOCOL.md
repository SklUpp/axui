# axbridge ⇄ ax protocol (v3, direct)

Termux talks **directly** to the `axbridge` APK over loopback HTTP. No adb, no root, no third-party
automation app, no relay daemon.

```
ax CLI (Bun, Termux) ──HTTP 127.0.0.1:9318──▶ axbridge APK
   selects nodes locally, sends key/x,y        AccessibilityService does the acting
```

Type source of truth: `src/types.ts`. The Java side builds the same JSON shapes; keep them in sync.

- Base URL: `http://127.0.0.1:9318` (configurable `AX_URL`; loopback only — non-loopback
  hosts are rejected with a usage error unless `AX_ALLOW_REMOTE=1`).
- Auth: every request carries `x-ax-token: <token>`. 16 hex chars, generated on first app start,
  shown in the app. `ax pair <token>` stores it in `~/.config/axui/config.json` (mode 0600)
  and preserves the existing URL, even a remote one; run `ax init --force` (or set a
  loopback `AX_URL`) to recover from that state. `ax init` keeps a saved token unless
  `--force` is given. `ax connect` stores a token only after `/health` accepts it and can
  import it from a debug APK (see section 5).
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
| GET | `/events/stream?since=<id>` | — | `text/event-stream` (chunked JSON lines) |
| GET | `/tree?depth=&visibleOnly=&includeActions=` | — | `TreeInfo` (runs on the serialized op executor, like `/cmd` `tree`) |

`*/health`:

```json
{"ok":true,"version":"0.3.0","overlay":true,"foreground":true,
 "notifications":{"enabled":true,"channel":true,"importance":2,"importanceName":"low"},
 "uptimeMs":12345,
 "clients":1,"lastClientAt":1700000000000,"agent":{
  "connected":true,"ready":true,"pkg":"com.example.app","sdk":31,"model":"2109119DG",
  "manufacturer":"Xiaomi","brand":"Redmi","lastSeen":1700000000000}}
```

`clients` is the number of open HTTP connections (keep-alive connections count once) and
`lastClientAt` is the wall-clock ms of the most recent request. `overlay` is
`Settings.canDrawOverlays` (the background-activity-launch exemption) and
`foreground` is true while the service holds its foreground notification; both are false when
the service is not connected. `connected`/`ready` are true when the AccessibilityService is
bound. `pkg` is the active package.

`notifications` reports why the ongoing notification may be invisible. `enabled` is
`NotificationManager.areNotificationsEnabled()` (the Android 13+ `POST_NOTIFICATIONS` grant);
`channel` is true when the `axbridge` channel exists; `importance` is its
`NotificationManager` int and `importanceName` is `none`/`min`/`low`/`default`/`high`/`unknown`. A missing manager or a
security exception reports `enabled:false`, `channel:false`, `importance:-1` instead of
failing `/health`. The channel is created with `IMPORTANCE_LOW`, which some OEMs may
silently collapse or hide; a hidden notification does not stop the service. `ax status`
prints one `notify` line when the bridge sends this object.

The server runs only while the service is enabled: it is started in `onServiceConnected` and stopped in
`onUnbind`/`onDestroy`, so a listening port implies a live accessibility bridge.

`/cmd` executes on a dedicated single-thread executor (so ops are serialized); `idle` runs on its own
executor so a settling wait cannot block mutating ops. `disable`, `lock`, `hud` and `abort` are answered
before the queue (so a wedged long op cannot block shutdown, a lock cannot land after the actions it was
meant to cover, and abort polling answers during a long step). `disable` answers immediately; ~100 ms
later the server socket closes, the
foreground notification is removed, and the accessibility service turns itself off
(`disableSelf()`); the port is gone afterwards, so a repeated call fails as unreachable. `ms` is
server-side duration. `timeoutMs` (default 10000, max 60000) bounds the wait; on expiry
`504 {"ok":false,"code":"timeout"}`; a command still queued behind another is discarded and
will not run later, while an op that is already running may still finish. Versions below
0.2.0 do not know the `idle`/`act`/`windows` ops and answer `bad_request` `unknown op`.

HTTP/1.1 is persistent: after a response the same connection serves the next request
(sequential, no pipelining) until it has been idle for 15 s or has served 100 requests.
Malformed or oversized requests answer `400` and close. `/events/stream` responses are
chunked and always close. `/cmd`, `/tree`, `/health` and `/events` keep the connection alive
when the request allows it (`connection: close` is honoured).

`/events`: ring buffer of the last 200 events. While a client request/stream, the HUD or
the input lock is active, `ui`/`app`/input/`notification` events are recorded; `configuration`
events are always recorded. While idle (no active client/HUD/lock), window events are skipped
and do not consume event ids, so the ring stays contiguous and no gap is reported. `since` is
exclusive (default 0 = everything retained).
If nothing new, hold up to `wait` ms (cap 25000) then return `{"events":[],"next":<last id>}`.
Event: `{"id":1,"kind":"ui|app|hello|click|longClick|text|notification|configuration","ts":1700000000000,"data":{...}}`.
The bridge emits at most one `ui` event per 250 ms (coalesced) with
`{"pkg":"...","cls":"...","hash":"<fnv of visible text>"}`, plus `hello` on service connect,
`app` when the foreground package changes, and `configuration` when the display geometry or
activity configuration changes:
`{"width":1080,"height":2400,"rotation":0,"density":2.75,"fold":"unknown|foldable"}`.
`fold` is best effort (API 30+ hinge-sensor feature check) and `unknown` otherwise.

`notification` events are a best-effort capture of accessibility
`TYPE_NOTIFICATION_STATE_CHANGED` (toasts and posted notifications):
`{"pkg":"com.example.app","text":"Saved"}`. `text` joins the event text with spaces; for a
toast (`class` `android.widget.Toast`) this is the toast text. These events may contain
sensitive content (message bodies, one-time codes), may be duplicated or missing depending on
the app and ROM, and are not used as a `waitIdle` source. The bridge does not request
`NotificationListenerService`; capture only happens while the full event mask is active
(the idle mask remains `TYPE_WINDOW_STATE_CHANGED`).

`/events/stream?since=N` is the push form of `/events`:
- `200 text/event-stream`, chunked. Every event is one SSE frame: `data: {"id":...}\n\n`.
  A comment `: heartbeat\n\n` is written when the ring has been quiet for 30 s.
- If `since` predates the retained ring (or comes from a previous service life, where ids reset
  to 1 and the cursor is ahead of the ring), the next frame is
  `data: {"gap":true,"oldest":<id>,"next":<id>}`; `next` is the cursor to resume from
  (`oldest - 1`, or `0` for an empty new ring). The check is repeated after each wait, so a ring
  that wraps while the stream is parked still reports the loss. `since=0` means "everything
  retained" and is not a gap.
- Same `x-ax-token` auth. Streams and long-polls have independent caps (8 each); overflow answers
  `503 {"ok":false,"code":"busy"}` without affecting commands. The long-poll endpoint stays for
  old clients and embedding; new clients (including `ax watch`) prefer the stream, coalesce bursts
  for at most 50 ms, and fall back on `404`/network failure. `--interval` is the long-poll fallback
  cadence. A dropped stream logs a reconnect notice to stderr (stdout stays JSONL) and a
  `configuration` event re-dumps the tree and resets the watcher baseline.

## 2. Tree node (`tree` value)

```json
{"pkg":"com.example.app","activity":"com.example.app/.Main","screen":{"width":1080,"height":2400},
 "rotation":0,"density":2.75,"ts":1700000000000,"hash":"a1b2c3d4e5f60718",
 "root":{"key":"0","idx":0,"depth":0,"sid":"a1b2c3d4e5f6","gid":"0f1e2d3c4b5a","cls":"android.widget.FrameLayout","id":"","text":"","desc":"",
         "pkg":"com.example.app","bounds":[0,0,1080,2400],"clickable":false,"longClickable":false,
         "scrollable":false,"editable":false,"checkable":false,"checked":false,"selected":false,
         "enabled":true,"visible":true,"focused":false,"children":[]}}
```

- `key` = dot-joined `idx` path from the root ("0.2.1"). Re-resolved on the device before acting.
- `sid` = first 12 hex chars of SHA-1 over `pkg|cls|id|text|desc|left|top|right|bottom`. Stable
  across dumps while those fields match, so an agent can act on the same node after the tree shifts.
- `gid` = structural id: first 12 hex chars of SHA-1 over the path of level signatures.
  Each level encodes `(cls,id,role)` as length-prefixed `len:value` components, and the
  whole signature is length-prefixed before concatenation, so separator characters in
  class/id cannot collide. A level is suffixed `[n]` only when several siblings share the
  same signature. Bounds, text, desc, checked/selected and other state are excluded, so
  `gid` is stable across scroll, keyboard, bounds and text changes and moves when an
  ancestor path or a same-signature sibling order changes. Role uses the class name, with
  an id-word fallback only for `android.view.view`; desc is never consulted. `sid`, `key`
  and `hash` are unchanged by this field.
- `screen` comes from `WindowManager.getCurrentWindowMetrics()` on API 30+ and `DisplayMetrics`
  before that (or when the window manager cannot answer). `density` is the display density scale.
- `hash` (tree root) = first 16 hex chars of SHA-1 over the display key plus a canonical pre-order
  traversal of the **full** tree (invisible subtrees included, so a hidden change still moves the hash).
  The display key is `widthxheight@rotation:density` and is followed by one `\u0001`. Each node
  contributes `key|cls|id|text|desc|left,top,right,bottom|clickable|editable|checked|selected|enabled|visible|focused`;
  consecutive node records are joined by exactly one `\u0001` (no leading/trailing separator). Booleans
  are `true`/`false`; absent strings are empty. Equal hash ⇒ the same display geometry, structure, text,
  enabled and focus state, so a rotation/resize/fold can never answer `since` with `unchanged`.
- `focused` = `AccessibilityNodeInfo.isFocused()`.
- `interactiveOnly:true` keeps only nodes with `clickable || longClickable || editable || scrollable`
  plus the ancestor chain needed to reach them (the root is always kept). `hash` is still computed on
  the full canonical tree, before filtering/pruning.
- `since:<hash>` uses an in-memory ring of the last 4 full-tree snapshots (`hash → sid→label`, plus the
  serialized full tree). Same hash → `{unchanged:true, hash}` with no tree. Known older hash → the full
  tree plus `delta:{prevHash, added:[{sid,label}], removed:[sid]}` comparing sid maps. Unknown hash → the
  tree with no `delta`. Labels are the node's first non-empty text/desc, else its first descendant label.
- With `tree {includeActions:true}` every node also carries `actions: string[]` mapped from
  `getActionList()` (`click, longClick, scrollForward, scrollBackward, scrollLeft, scrollRight,
  setText, select, copy, cut, paste, focus, imeEnter, expand, collapse`); unknown actions are omitted.
  Not sent by default.
- `text`, `desc`, `id` are never null; absent → `""`.
- `visible` = `isVisibleToUser()`; with `visibleOnly=true` (default) pruned subtrees are removed from the
  payload entirely.
- `activity` is the latest window/class hint (`pkg/.Class` when known, else `pkg`).
- Traversal: active window first, then other windows of the same package if reachable.
  `windowId` dumps exactly that window's root (from `getWindows()`); an absent or unknown id
  falls back to the active root. Windows are never merged.
- `depth` (default unlimited) truncates the dump.
- A `/cmd` `tree` op reads the platform tree once: `hash` and the display view (depth/visibleOnly/
  interactiveOnly) come from the same full dump; only `includeActions:true`, or a dump truncated at
  the node cap, needs a second platform read. The `/tree` endpoint always reads once.

## 3. Selectors — evaluated in Termux, never on the device

`shared/selector.js` (ES5, shared with tests) matches nodes from a dumped `TreeInfo`.
`Selector = Condition[]`; match = **any** group where **every** present field matches (AND); empty selector
matches everything. DFS pre-order, matches returned in document order.

Fields: `text, textContains, textStartsWith, textMatches` (regex on `text`);
`desc, descContains, descMatches`; `id, idContains`; `cls, clsContains`; `pkg`;
booleans `clickable, longClickable, scrollable, editable, checkable, checked, selected, enabled, visible`;
`depth`, `idx`; `boundsInside:[l,t,r,b]`, `boundsContains:[l,t,r,b]`; `areaMin`, `areaMax`; `point:[x,y]`;
`hasChild: Condition`; `not: Condition`.
`text`, `textContains`, `textStartsWith`, `desc`, and `descContains` collapse runs of
whitespace (and trim) on both sides, so UI text with double spaces still matches the compact label.

Structural fields:

- `role`: normalized role from the class name, with an id/desc word fallback for Compose nodes that
  report `android.view.View`: `button, edit, check, radio, switch, tab, list, listitem, text, image,
  dialog, toolbar, webview, unknown`. Only deterministic patterns are mapped; `unknown` is a real
  value and can be selected with `role:"unknown"`.
- `rightOf`, `leftOf`, `above`, `below`: a neighbor condition (`{text:"Email"}`), a selector
  (`[{text:"Email"},{desc:"Email"}]`, groups ORed), or `{anchor: <condition|selector>, margin: <px>}`.
  A candidate matches when its bounds centre is strictly on that side of an anchor's centre and the
  other axis overlaps, allowing `margin` px of tolerance. **Any** matching anchor qualifies; anchors
  are searched over the whole dumped tree, not just the candidate's subtree. Relations are anchors for
  ranking, not a guarantee: rotation, display scaling, overlapping or zero-area bounds can make the
  geometry misleading, so keep a label fallback when the screen can change. A bare
  `matches(node, selector)` call has no tree/ancestry context, so relational fields (and `within`)
  only resolve through `find`/traversal; this is why the CLI uses the traversal matcher.
- `within`: at least one ancestor matches this condition/selector (nearest-first). It uses the
  ancestry captured by the current traversal, so it is available through `find`/`matches` traversal
  and not as a free-standing test of a detached node.

Action resolution (Termux side, then one `/cmd`):

- `click`: first match → nearest self-or-ancestor with `clickable` → `POST click {key, expect}`.
  If nothing is clickable, tap the centre: `click {x, y}`.
- `setText`: nearest self-or-ancestor with `editable` → `setText {key, expect?, text, clear}`. If none, click the
  match, then `setText {text}` without a key (applies to the focused input).
- Retry policy lives client-side: `--timeout` re-dumps and re-matches every 120 ms.

`expect` guard: `{text?, id?, cls?, bounds?, pkg?}`. The bridge verifies the node at `key` still matches before
acting; mismatch → `409 {"ok":false,"code":"stale_key"}` and the client re-dumps and retries.

## 4. Ops (`POST /cmd`)

| op | args | value |
|---|---|---|
| `ping` | `{}` | `{ready, sdk, model, manufacturer, brand, version, appVersion?, appVersionCode?}` |
| `tree` | `{depth?, visibleOnly?, includeActions?, interactiveOnly?, since?, windowId?}` | `TreeInfo` (§2) or `{unchanged:true, hash}` |
| `click` | `{key? | x?, y?, long?, expect?}` | `{clicked:{key,text,bounds,byCoord}, ms}` |
| `setText` | `{key?, expect?, text, clear?}` | `{key, text}` |
| `swipe` | `{x1,y1,x2,y2,ms?}` | `{ms}` |
| `gesture` | `{points:[[x,y],...], ms?}` | `{ms}` |
| `key` | `{name}` | `{name}` |
| `launch` | `{pkg?, uri?, timeoutMs?}` | `{pkg, ms}` |
| `currentApp` | `{}` | `{pkg, activity}` |
| `screenshot` | `{scale?, crop?:{x,y,width,height}}` | `{png, width, height, screen:{width,height}, crop?}` (best effort, needs API 30+ and service capability) |
| `clipboard` | `{get?, set?}` | `{text}` |
| `apps` | `{}` | `{apps:[{pkg, label, versionName?, versionCode?}]}` |
| `idle` | `{timeoutMs?, quietMs?}` | `{stable, hash, waitedMs}` |
| `act` | see §4.1 | `{acted, verified, deduped?, observed, ms}` |
| `scrollUntil` | `{key?, sid?, direction?, maxScrolls?, text?, textContains?, desc?, descContains?, id?, windowId?}` | `{found, scrolls, node?, observed}` |
| `windows` | `{}` | `{activeId, windows:[WindowInfo]}` |
| `batch` | `{steps:[{op,args?}], continueOnError?, timeoutMs?}` | `{results:[{op,ok,result?,code?,error?,ms}], ok, ms, timedOut?}` |
| `disable` | `{}` | `{ok:true, action:"disable", disabling:true, ms}` — then the port closes |
| `lock` | `{on?, message?, timeoutMs?}` | `{locked, overlay, expiresAt?}` — `on` omitted reports the state; see §4.3 |
| `hud` | `{on, text?, timeoutMs?}` | `{shown, expiresAt?}` — see §4.4 |
| `abort` | `{clear?}` | `{aborted}` — `clear:true` resets the flag; see §4.4 |

`key` names: `back home recents notifications quickSettings powerDialog splitScreen volumeUp volumeDown`.

`screenshot` crop is in raw display bitmap pixels (the same space as `screen`) and is applied
before `scale`: the bridge crops the display bitmap, then scales the crop. `screen` always
reports the full display, `width`/`height` describe the encoded PNG after crop and scale, and
`crop` is echoed only when requested. All four values must be integers, `x,y >= 0`,
`width,height > 0`, and the rectangle must fit inside the captured bitmap; anything else is
`bad_request`, never silently clamped. The bridge also rejects a present `crop` that is not an
object (array, string, null) with `bad_request`; only an absent `crop` means the full frame.
CLI `--crop` takes one comma-separated argument, `x,y,w,h`; spaces after the commas are allowed
(`--crop "1, 2, 3, 4"`), but whitespace-separated tokens are not accepted.

`click` with `key` requires the node to exist and match `expect`; it performs `ACTION_CLICK` on the node,
falling back to a centre-point gesture when the action reports failure unless `expect.pkg` is set (package-bound clicks fail with `stale_key` rather than falling back to coordinates). `click` with `x,y` is a raw tap.
`long:true` uses long-press (action or 600 ms gesture). Bounds are [left, top, right, bottom] in pixels.

`launch` starts `getLaunchIntentForPackage(pkg)` with `FLAG_ACTIVITY_NEW_TASK`, then waits until `pkg` is
active. Success also accepts any active or focused window owned by `pkg` (not only the root package).
`timeoutMs` is capped at 58000. A `startActivity` exception is surfaced in the error instead of being
swallowed. If the package is not active after ~2.5 s the intent is issued once more; after ~5 s it
presses `GLOBAL_ACTION_HOME` and re-issues once more, then waits out the remaining timeout. Unknown or
not-launchable package → `code:"not_found"`; timeout → `504` with the active-package/window diagnostic.

`launch` also accepts an optional `uri`. When it is a non-empty string the op starts
`ACTION_VIEW` with `FLAG_ACTIVITY_NEW_TASK` instead of the package launch intent; `pkg` is
optional and, when present, is set as the explicit package. The scheme must have URI syntax
(`[A-Za-z][A-Za-z0-9+.-]*`), be `http`/`https` case-insensitively, and have a non-empty host
without whitespace or control characters. Malformed syntax or an unsafe host is
`400 bad_request` with a fixed `invalid uri` message; the input is not echoed. The scheme is normalized to lowercase before `ACTION_VIEW`, so `HTTPS://…`
works like `https://…`. A syntactically valid but non-http(s) scheme — `file`, `content`,
`intent`, `javascript`, `data`, or any other — is
`400 {"ok":false,"code":"bad_request","error":"unsupported uri scheme: <scheme>"}`, naming
only the scheme.

Without `pkg` the intent is issued once and the op waits for the foreground package to change
(chooser and permission-dialog packages count; the axbridge package is ignored), returning
that package. If no foreground package was known before the launch, the first non-axbridge
foreground package counts as the change. There is no re-issue or `GLOBAL_ACTION_HOME` fallback
in this mode, so the launcher cannot be mistaken for the target; a timeout says
`uri did not open`. With `pkg` the op waits for that package and uses the same
re-issue/HOME retries as a package launch.

```json
{"op":"launch","args":{"uri":"https://example.com/path?q=1"}}
{"ok":true,"value":{"pkg":"com.android.chrome","ms":412},"ms":413}

{"op":"launch","args":{"uri":"HTTPS://EXAMPLE.COM/path?q=1"}}
{"ok":true,"value":{"pkg":"com.android.chrome","ms":380},"ms":381}

{"op":"launch","args":{"uri":"file:///sdcard/x"}}
{"ok":false,"code":"bad_request","error":"unsupported uri scheme: file"}
```

Client-side label resolution happens before `launch`: `ax open`, the API `launch`, and MCP
`ax_app op=launch` read `apps` and match the label case-insensitively, exact label before substring.
More than one match fails with `code:"ambiguous"` (exit `1`) listing the candidate packages; no
match is `not_found` with up to three closest-label suggestions. A dotted target skips the lookup,
and `ax auto open` keeps its strict `PACKAGE_RE` fast path (a duplicate label there is a usage
error, exit `2`).

Background activity launch (API 29+) can silently block `launch` while a system screen such as
Settings' Accessibility page is foreground. `SYSTEM_ALERT_WINDOW` is an explicit BAL exemption: grant
`Display over other apps` to axbridge (MainActivity button, or
`adb shell appops set dev.axui.bridge SYSTEM_ALERT_WINDOW allow`) for reliable launches. Without it the
re-issue/HOME fallbacks may still time out, and the timeout error includes a grant hint.

`setText` uses `ACTION_SET_TEXT` on the target (or focused) editable; `clear:true` sends an empty value first.
With `key`, `expect` verifies the node still matches before typing (`409 stale_key` on mismatch);
`expect` without `key` is `400 bad_request`.
Non-editable target → `code:"not_found"`.

### 4.1 `idle`, `act`, `windows` (v3)

`idle {timeoutMs?, quietMs?}` (defaults 2000/300) waits for the active-root `hash` to be unchanged
across two samples separated by `max(quietMs, 80)` ms **and** for no accessibility event to arrive for
`quietMs`; it retries until the deadline and then returns `{stable:true, hash, waitedMs}` or, on timeout,
`{stable:false, hash, waitedMs}` (not an error). The caller's HTTP deadline must exceed
`timeoutMs + 2000`.

`act`:
```json
{"key?":"0.3","sid?":"a1b2c3d4e5f6","expect?":{...},
 "action":"click|longClick|setText|scroll|check|imeEnter|paste|copy|cut|focus",
 "direction?":"forward|backward|left|right","checked?":true,
 "windowId?":2,
 "verify?":{"goneKey?":"0.3","goneGid?":"0f1e2d3c4b5a","appearText?":"Welcome","pkg?":"com.example.app","changedFromHash?":"a1b2c3d4e5f60718","timeoutMs?":3000},
 "settle?":{"quietMs?":120,"timeoutMs?":700},
 "idempotencyKey?":"op-1"}
```
- Exactly one of `key`/`sid`. `key` uses the normal `expect` guard (`stale_key`); `sid` is looked up in the
  active root, first match in pre-order (`not_found` when absent). `expect` with `sid` → `bad_request`.
- `windowId` resolves `key`/`sid` against that accessibility window's root instead of the active
  root; an absent or unknown id falls back to the active root. `verify` and `observed` keep using
  the active root.
- `verify.timeoutMs` is capped at 55000 (`verify.timeoutMs + settle.timeoutMs <= 55000`) and `idle.timeoutMs` at 58000 so the result still fits the
  server's 60 s command cap; a long verify yields `verified:false`, not a `504`.
- `click`/`longClick` follow the existing click semantics (action, coordinate fallback).
- `scroll` uses the target, its nearest scrollable ancestor, or the first scrollable node; `forward` /
  `backward` are API 21, `left`/`right` need API 23 (`device_error` `unsupported_action` otherwise).
- `check` needs a checkable node; a no-op when already at `checked` (default true), otherwise clicks and
  polls `isChecked()` for up to 1 s (`device_error` `check_failed`).
- `imeEnter` needs API 30 and `ACTION_IME_ENTER` in the node's action list; otherwise `unsupported_action`.
  `paste/copy/cut/focus` perform the matching action; an unsupported action → `device_error`
  `unsupported_action`.
- `idempotencyKey` is an in-memory LRU (128): a repeat returns the stored value with `deduped:true` and
  performs no action.
- `verify` polls every 120 ms until `timeoutMs` (default 3000): `goneKey` must not resolve in the tree,
  `goneGid` must not appear in either visible-budget or unpruned structural traversal,
  `appearText` must match a node's text/desc exactly or else as a substring, `pkg` must be the active
  package, and `changedFromHash` must differ from the active-root hash — all provided conditions ANDed.
  `verified:false` on timeout; the action itself still succeeded.
  A keyed `goneKey` resolves against the **unpruned** tree, while client tree dumps default to
  `visibleOnly`; a node that is merely hidden still counts as present for `goneKey`.
- `settle` (optional `{quietMs?, timeoutMs?}`, defaults 120/700, axbridge 0.3.4+) waits in-process after
  action/verification using `idle` on the target window and attaches `settled:{stable, hash, waitedMs}`;
  `observed` is sampled after settling.
- Result: `{acted:{key,sid,action,text,bounds,byCoord}, verified, deduped?, settled?, observed:{pkg,activity,hash}, ms}`.
  `observed` is the tree after action/verification/settle.
- `scrollUntil` (axbridge 0.3.4+) scrolls in-process (`maxScrolls` 1..25, default 5) until a visible
  node matches all supplied non-empty predicates (`text`, `textContains`, `desc`, `descContains`, `id`)
  and settles (`350ms/80ms`) between scrolls; explicit unresolved `key`/`sid` returns `409 stale_key`.

`windows {}` → `{activeId, windows:[{id,type,typeName,active,focused,pkg,title,bounds}]}` from
`getWindows()`; null windows are skipped, unknown bounds are `[0,0,0,0]`, `activeId` is `-1` when none.

### 4.2 `batch` (v3)

`batch {steps, continueOnError?, timeoutMs?}` executes 1..50 steps strictly in order on the service in one
round trip. Allowed step ops: `act`, `idle`, `swipe`, `key`, `tree`, plus the aliases
`click`, `longClick`, `setText`, `focus`, `scroll`, `check`, `uncheck`, `imeEnter`, `paste`,
`copy`, `cut`. `wait` (`{ms}` or `{timeoutMs}`, 0..60000, default 1000) runs locally between
device groups; it is not sent to the bridge. Aliases run through `act` and accept only their documented args:
`click`/`longClick` `{key|sid,expect?,verify?,idempotencyKey?}`; `setText` adds `text`,
`clear`; `scroll` adds `direction`; `check`/`uncheck`/`focus`/`imeEnter`/`paste`/`copy`/`cut`
`{key|sid,expect?,verify?,idempotencyKey?}` (`uncheck` implies `checked:false`). Any other arg is a
per-step `bad_request`. Nested `batch` is rejected
(`bad_request`). `timeoutMs` (default 15000, capped 55000) is an overall budget checked between steps; when
it expires execution stops and the value carries `timedOut:true`. Each result uses the step's normal value
shape: `{results:[{op, ok, result?, code?, error?, ms}], ok, ms}` where `ok` is true only when every
executed step succeeded. A failing step stops the sequence unless `continueOnError:true`.

`ax act --steps <json|@file|-> [--json]` takes a JSON array of steps (or `{steps, continueOnError, timeoutMs}`), `@file`, or `-`
for stdin. Exit is 0 when all steps are ok, 4 when the batch timed out, else 1. JSON mode prints exactly
the result object; human mode prints one line per step on stderr.

Errors: `bad_request, unauthorized, not_found, stale_key, unsupported, permission, device_error, timeout, locked`.
Protocol v3 additionally uses the `device_error` detail `unsupported_action` (API/action missing) and
`check_failed` (desired checked state not reached).

### 4.3 `lock` (v3.2, axbridge 0.3.0+)

`lock {on?, message?, timeoutMs?}` controls the full-screen input overlay:

- `on:true` creates the overlay (or refreshes its expiry) and returns
  `{locked:true, overlay:"accessibility"|"application", expiresAt}`. `overlay` names the
  window type actually used: `TYPE_ACCESSIBILITY_OVERLAY` first, then
  `TYPE_APPLICATION_OVERLAY` when `Display over other apps` is granted. Neither available →
  `code:"unsupported"`.
- `lock` never queues behind the op executor: it runs on the request thread. All overlay
  mutations (create, refresh, remove) serialize on the main thread, and the response is
  written after the window manager accepted the overlay, so `locked:true` means the
  overlay is installed (a queued `launch`/`batch` cannot delay it). Repeating `on:true`
  while locked does no window work: it re-checks the overlay on main, bumps
  `expiresAt`/`message`, and returns synchronously. The request-level `timeoutMs` does
  not bound this path; it is bounded by a 5 s main-thread wait, whose expiry answers
  `code:"device_error"` with "overlay window manager did not respond within 5000 ms".
  While the service is tearing down, a new lock answers `code:"device_error"` with
  "accessibility service is stopping" instead of installing an orphan overlay.
- `on:false` removes the overlay; removal is idempotent and returns
  `{locked:false, overlay:null}`.
- Omitting `on` reports the current state without changing it.
- `message` is shown under the fixed "Automation running" title. `timeoutMs` is 1..600000,
  default 300000; repeated `lock on` refreshes `expiresAt`. The overlay is also removed when
  the accessibility service stops or unbinds.
- The window is not focusable, so the app keeps focus and accessibility node actions
  (`click`, `setText`, node `scroll`, `act`) keep working. It consumes touches, so
  coordinate input fails with `code:"locked"`: `swipe`/`gesture` answer "gestures are
  unavailable while input is locked", and raw `x,y` clicks (or a node click that has to
  fall back to coordinates) answer "coordinate clicks are unavailable while input is
  locked". A locked node click first retries `ACTION_CLICK` on the nearest clickable
  ancestor before giving up.
- The ongoing notification reads "Input locked — automation running" and carries an
  **Unlock** action (`ACTION_UNLOCK`) next to the existing **Stop** action; while unlocked
  the same slot is **Lock 1 min** (`ACTION_LOCK`, 60000 ms). Unlock restores the normal
  text. The overlay also has an **Unlock** button. Hardware Back/Home are not intercepted.
- The axbridge app screen exposes **Block input (1 min)** and **Unlock input** plus an
  "Input: locked/not locked" line. They send the app-scoped broadcasts
  `dev.axui.bridge.LOCK_INPUT` / `dev.axui.bridge.UNLOCK_INPUT` (`setPackage`) guarded by
  the signature-level `dev.axui.bridge.permission.CONTROL`; the receiver is registered
  `RECEIVER_NOT_EXPORTED` on API 33+. With the service off the buttons only toast
  "service not running"; a refused lock is only logged and the status line returns to
  "Input: not locked".

`ax lock` exits 0 with one JSON document (`--json`) or a stderr note; a device refusal is
exit 1 and an unreachable bridge exit 3. `ax auto --lock` and `ax flow run --lock` lock before the first action and unlock in a
`finally`, including errors and SIGINT/SIGTERM (exit 130/143 after unlocking); `--dry-run`
never locks. A refused lock fails the run.

### 4.4 `hud` and `abort` (v3.3, axbridge 0.3.0+)

`hud {on, text?, timeoutMs?}` controls the small floating status bar:

- `on:true` creates or refreshes a `WRAP_CONTENT` window at top-centre with
  `TYPE_ACCESSIBILITY_OVERLAY` (falling back to `TYPE_APPLICATION_OVERLAY` when
  `Display over other apps` is granted), `FLAG_NOT_FOCUSABLE | FLAG_LAYOUT_IN_SCREEN`.
  It shows one line, `ax: <text>`, plus an **Abort** button and is touchable only inside
  its own bounds. Returns `{shown:true, expiresAt, persistent}`.
- `timeoutMs` defaults to and is capped at 600000; every refresh re-arms the timer. On
  expiry the active HUD ends (removing the window, or collapsing back to the compact
  draggable `ax ●` badge when **Floating badge** is enabled). The HUD is also removed on
  service unbind/destroy, `disable`, and collapsed/removed when the input lock is turned
  off. It is not focusable and never becomes the active accessibility root (`UiTree` ignores
  accessibility-overlay windows and `screenshot` hides the overlay temporarily).
- `on:false` clears the active HUD (removing the window or collapsing to the compact badge
  when `persistent:true`) and returns `{shown:false, persistent}`. Refreshes are idempotent
  and cheap: a visible HUD only updates its text and timer.
- Window mutations serialize on the main thread like `lock`; the response is written after
  the window manager accepted the change (5 s main-thread bound, `device_error` on expiry).
  While the service is tearing down, a new `on:true` answers `device_error`
  "accessibility service is stopping" instead of creating an orphan window.

`abort {clear?}` reports `{aborted}`. `clear:true` resets the flag; omitting it only reads,
so a poller can call it every 300 ms without stopping the run. The HUD **Abort** button sets
the flag, replaces the status with `ax: aborting…`, and removes the input lock (the HUD stays
until the client turns it off). Turning the input lock off through the `lock` op, the overlay
**Unlock** button, or the notification **Unlock** action while the HUD is showing also sets
`aborted` and removes the HUD. `disable` clears both the HUD and the flag.

## 5. CLI

```
ax pair <token>                          store token (also: AX_TOKEN / AX_URL env)
ax init [--force]                        create empty config (refuses to erase a saved token)
ax connect [--url URL] [--adb SERIAL] [--install PATH] [--enable-service] [--json]
                                         probe, forward/install/enable over adb, import the token, save config
ax doctor [--fix-commands] [--json]      check app server, token, service state, termux deps
ax status [--json]                       /health summary
ax inspect [--query W] [--all] [--full] [--brief] [--windows] [--wait-idle] [--max N] [--depth N] [--interactive] [--since HASH] [--json]
ax act <action> [target flags] [--json]  one verified action; actions: click long type swipe key scroll check uncheck imeEnter paste copy cut focus wait gesture
ax act --steps <json|@file|-> [--json]   ordered steps (wait pauses locally)
ax auto "<goal>" [--dry-run] [--keep] [--no-lock] [--hud|--no-hud] [--timeout 30000] [--max-scroll 5] [--max-actions 25]
          [--app <pkg|label>] [--within <selector>] [--strict|--first] [--max-recover 2] [--max-back 2]
          [--no-back] [--no-dismiss] [--allow-permissions] [--explore] [--visual|--no-visual] [--emit-flow] [--flow-out PATH] [--journal PATH] [--sid <sid>|--node <key>] [--shot-on-fail] [--json]
ax flow run <flow.json> [--app <pkg|label>] [--no-lock] [--hud|--no-hud] [--var k=v ...] [--within <selector>] [--timeout 300000] [--allow-permissions] [--journal PATH] [--shot-on-fail] [--json]
ax flow record [-o flow.json] [--duration 15000] [--json]
ax flow scaffold [-o flow.json] [--force] [--json]
ax script <file.js> [args...] [--json]
ax screenshot [-o file.png] [--scale 1] [--crop x,y,w,h] [--json]
ax open <pkg|label|http(s)-uri> [--uri URL] [--timeout 20000]  start app/URI and wait until its window is active
ax apps [--json]                         launchable packages
ax apk index <pkg> [--apk PATH] [--adb SERIAL] [--refresh] [--json]
                                         static APK index in ~/.cache/axui/apk/<pkg>/
ax apk translate <pkg> <text> [--apk PATH] [--adb SERIAL] [--refresh] [--json]
                                         locale values sharing <text>'s resource id
ax lock on|off [--message S] [--timeout 60000] [--json]  block/report/unlock user input
ax disable [--json]                      shut the bridge down (stop switch)
ax watch [--interval 400] [--count N] [--json]   stream events (falls back to long-poll)
ax clipboard [get | set <text>] [--json]

On Android 10+ a background accessibility service may read an empty clip; `get`
returns `""` and `set` still writes (best effort, no error).
ax shell                                 REPL: tree find click type tap swipe key launch open app status apps inspect act exec watch
ax schema
ax mcp
ax help
```

`ax connect` resolves the URL as `--url` > `AX_URL` > config > `http://127.0.0.1:9318` and probes
`/health` with the saved or `AX_TOKEN` token. With `adb` and one attached device (or `--adb SERIAL`)
it forwards `tcp:<url-port>` and, only with `--install PATH` / `--enable-service`, installs the APK
(`adb install -r`) and enables the service. Enabling preserves existing
`enabled_accessibility_services` entries by appending `dev.axui.bridge/dev.axui.bridge.AxService`,
sets `accessibility_enabled=1`, then opens MainActivity. A missing/wrong token is imported from
`shared_prefs/axbridge.xml` via `run-as` on debug APKs; a non-debug APK prints the manual
`ax pair <token>` instruction. Without adb it probes locally, starts MainActivity through `am` when
unreachable, and never writes secure settings. On success it saves `{url, token}` (0600); the token
is never printed. `--json` writes one object to stdout, progress goes to stderr. Exit `0` connected,
`2` usage/multiple devices/bad APK path, `3` unreachable/service not enabled/no usable device/bad
token, `1` adb install or settings write failed.

`ax inspect` prints the compact map by default, the raw tree with `--full`, and a word query with
`--query`. `--depth`, `--interactive`, and `--since` require `--full`; `--max` applies only to the
compact map.

`ax disable` exits 0 once `/health` stops answering; a bridge that was already off also exits 0 (it prints
`bridge already off`). It exits 1 if `/health` still answers after 3 s, 3 when the token is rejected,
and 1 on a pre-v3 bridge that answers `unknown op` (the error says which APK version is needed).

`ax act` takes one action positional: `click`, `long`, `type`, `swipe`, `key`, `scroll`, `check`,
`uncheck`, `imeEnter`, `paste`, `copy`, `cut`, `focus`, `wait`, or `gesture`. Targets: `--node K`
(tree key), `--sid S`, `--gid G` (12-hex structural id), `--text S`/`--desc S`/`--id S`/`--cls S`, or `--at x,y` for clicks. Action
values: `--value S` (type, with optional `--clear`), `--name K` or a positional name (key), `--direction up|down|left|right`
(scroll/swipe), `--from x,y --to x,y` (swipe), `--path "x,y;..."` (gesture), `--ms N` (swipe/gesture).
A selector target with one match resolves to its `key` plus an `expect` guard; more than one match
exits `1` with `code:"ambiguous"` and the candidate payload unless `--first` takes the first match.
`scroll` without a target uses the first visible scrollable node. `ax act key back` and
`ax act key --name back` are equivalent.
`--steps` accepts `action`/`params` as aliases for `op`/`args`.
`--gid` resolves against a fresh tree; repeated structural ids are ambiguous unless `--first`, and a
stale `act` re-resolves the gid within `--timeout`.

Verification flags: `--gone K` (that tree key must disappear), `--gone-gid G` (no node with that
structural id may remain), `--appear S` (text must appear),
`--verify-pkg P`, `--timeout 5000`, and `--idem K` for device actions.
JSON output is `{ok, action, key, sid, text, verified, deduped, observed, ms, acted}`. Exit is `0`
when no verify flag was supplied (the action itself succeeded) and `5` when verify flags were supplied
and the verdict is `verified:false`; that JSON then carries `ok:false`, `code:"assertion"`, and
`error:"verification failed"` while keeping the observed data.

### 5.1 `inspect --query` and `auto`

`ax inspect --query` dumps the visible tree by default and searches it
case-insensitively in `text`, `desc`, `id`, and `cls`; `--all` also includes nodes marked invisible.
Every self-match is reported with its ancestor path and descendants of a matching
container are reported as `matchedBy:"ancestor"`. Selector candidates (`id`, `desc`, `text`,
`cls+text`, `boundsInside`) are checked with the real matcher; `unique` means exactly one node in the
tree matches. `recommended` follows `id > desc > text > cls+text > boundsInside` and `actionHint`
is `type` for editable nodes, `scroll` for scroll-only nodes, otherwise `click` on the nearest
clickable ancestor. Every match and node ref carries a normalized `role`; when the action target has
no `id`/`desc`, `relativeHints` contains up to two unique `role`+`rightOf/leftOf/above/below` selectors
built from the nearest labelled nodes (use them as anchors, not as guarantees). The compact map also
emits `role` per node. Without `--query`, `ax inspect` prints the compact interactive map. No matches
is still exit 0 with an empty list.

The compact map (and its `--json` form) carries an advisory `screenId`: first 12 hex chars of
SHA-1 over `pkg|activity|g1,g2,...`, where the `g` values are the sorted `gid`s of interactive
nodes with no interactive ancestor. Bounds, text, state and `ts` are excluded, and nested
interactive gids do not affect it. It is recomputed on every dump (no cache or replay) and is
only a hint that two dumps show the same package/activity/structural surface; it is not the
graph `screenId` (see STRUCTURAL.md) and changes only when one of those inputs changes. Human
compact map starts with a `screenId=<id>` line; JSON exposes the same value as `screenId`.

Preloaded nodes are marked, never dropped: a node whose bounds do not intersect the screen
rectangle or the viewport of its scrollable ancestors is returned with `offscreen:true`.
Nested scrollables intersect their clips, and a partially visible node is `offscreen:false`.
Agents still see nearby preloaded items (for example a list row just below the viewport);
`total`, `--max` and `truncated` count every node exactly as before.

An ambiguous `ax auto` target exits `1` with `code:"ambiguous"` and a `candidates` array (at most
three). Each candidate keeps `key`, `sid`, `text`, `desc`, `cls`, `role`, `bounds`, and `score`.
`text`, `desc`, `sid`, `cls`, `bounds`, `role`, `path`, and the hint fields describe the matched
label node; `key` is the node the action targets. When those differ, `target:{key,role,bounds}`
names the action target explicitly. Hints are `path` (ancestor labels/roles from the root, empty
entries omitted), `id` and `unique:{id?,desc?,text?}` when those fields exist, `anchor` (nearest
labelled sibling, else ancestor, with `relation:"sibling"|"ancestor"`), `relative` (nearest labelled
`rightOf|leftOf|above|below` anchor and its `label`), and `suggested`, a selector that the resolver
verified to return this exact candidate `key`. `suggested` is omitted when no unique selector
exists; duplicate labels are separated by `text`+`role` or by a `text`/`role` condition plus a
relation anchor. Device text in these fields is untrusted: the document marks them with
`untrusted:{provenance:"device-ui",fields:["candidates",…]}`.

The CLI may act on `suggested` directly. MCP never emits `suggested` because text sanitization can
change what its strings match; use `key` or `sid` as the MCP pass-back handle (`ax_act` `key`/`sid`).
`ax act` with a selector that matches more than one node fails `1` with `code:"ambiguous"` and the
same candidate payload unless `--first` (MCP: `first:true`) picks the first match.

```json
{
  "ok": false,
  "code": "ambiguous",
  "exitCode": 1,
  "errors": ["ambiguous target: 2 candidates"],
  "candidates": [
    {
      "key": "0.0.1", "sid": "a1b2c3d4e5f6", "text": "OK", "desc": "",
      "cls": "android.widget.Button", "role": "button", "bounds": [100, 200, 300, 280],
      "score": 135, "path": ["Account A"], "unique": { "text": false },
      "anchor": { "label": "Account A", "role": "unknown", "relation": "ancestor" },
      "relative": { "relation": "leftOf", "label": "Account A" },
      "suggested": [{ "text": "OK", "role": "button", "leftOf": { "text": "Account A" } }]
    },
    {
      "key": "0.1.1", "sid": "f6e5d4c3b2a1", "text": "OK", "desc": "",
      "cls": "android.widget.Button", "role": "button", "bounds": [100, 700, 300, 780],
      "score": 135, "path": ["Account B"], "unique": { "text": false },
      "anchor": { "label": "Account B", "role": "unknown", "relation": "ancestor" },
      "relative": { "relation": "leftOf", "label": "Account B" },
      "suggested": [{ "text": "OK", "role": "button", "leftOf": { "text": "Account B" } }]
    }
  ],
  "observed": { "pkg": "com.example.app", "activity": ".Main", "hash": "0000000000000001" },
  "untrusted": { "provenance": "device-ui", "fields": ["candidates", "observed"] }
}
```

`ax auto` executes a deterministic goal. `--app` launches first; `--within` scopes
resolution and scrolling; `--strict` (default) fails ambiguous targets, `--first`
acts on the top candidate; `--max-recover`, `--no-back` and `--no-dismiss` tune the
recovery ladder; `--journal` writes JSONL attempts. `--allow-permissions` is off by
default. With the flag off, a recognized permission dialog stops the run (recovery
exhausts) with a diagnostic naming `--allow-permissions`; it is never clicked or
dismissed. When set, recovery checks the permission dialog before settle/BACK and taps
only an allow-type control (`Allow`, `While using the app`, `Only this time`,
`При использовании приложения`, or the other Russian equivalents) on recognized
`com.android.permissioncontroller`, `com.google.android.permissioncontroller`,
`com.miui.securitycenter`, `com.android.packageinstaller`, or
`com.google.android.packageinstaller` dialogs, for the whole run with no grant limit.
It never taps
Deny, and never confirms accessibility, device-admin, install-unknown, overlay, IME, or
default-app screens. `--max-actions` still caps total actions, so it can stop a run
before every grant. Every grant is reported as a `permission:` warning. This grants
real OS permissions to the foreground app; do not enable it without a deliberate
decision. Segments are separated by `;` or `->`:

```
open <pkg|app label>            resolve labels via apps (exact, then contains; ambiguous = exit 2)
click <word> | tap <word>       Russian: открой <word>, нажми <word>
long <word>
type <text> into <word>         Russian: введи <text> в <word>
wait <word>                     wait up to 10 s (or the global --timeout)
wait <ms>                       pause for that many milliseconds
swipe up|down|left|right
scroll up|down                  scroll down = finger up
```

Each segment observes the visible tree (the same domain `click` uses) and analyzes it by word. `ax inspect --query W --all` still includes invisible nodes for inspection. If the target is absent and a
scrollable container exists, `ax auto` scrolls it by node action up to `--max-scroll` times and
re-analyzes; it falls back to a swipe only when input is unlocked. While input is locked, explicit
`swipe`/`scroll`-goal handling uses node scroll for `scroll up|down` and fails `swipe` immediately
with "gestures are unavailable while input is locked". It chooses
the nearest clickable ancestor for clicks and an editable node for typing, prefers a selector unique
in the current tree, and falls back to `boundsInside` with a warning. Every action is verified:
click/long need a screen change (hash, or package plus target presence/absence when the bridge has no
hash); type needs the exact field text, with masked-length or empty-to-non-empty fallbacks recorded
as warnings; swipe needs a screen change (hash, or package/sid/text/checked comparison when the hash
is empty). Click/swipe/scroll verification polls the settled tree every ~175 ms for up to 1.5 s, so
fragment transitions are not mistaken for failures. A unique alternate selector is retried once;
without one, only the primary selector is attempted. Limits are `--max-actions` (default 25),
`--max-scroll` (5), and `--timeout` (30000 ms). It never invents click coordinates, never types
unless the goal says so, and never presses back/home. It will change device settings when the goal
explicitly asks.

`--dry-run` prints the planned flow without acting; `--lock` locks
input before the first action and unlocks in a `finally`, including errors and SIGINT/SIGTERM.
`--hud` shows the persistent status bar; plain runs do not show the HUD and
`--no-hud` disables it. With `--app` the app is launched first; when the HUD is enabled it appears after
the launch, and its text follows each step (`step i/n: action target`). Before every step and every ~300 ms
while waiting, the client polls `abort`; local wait loops (selector waits, sleep, retries) stop within one poll, while a bridge call already in flight (launch, `act` verification) finishes before the abort is observed. An abort stops the run, prints `aborted by user`
to stderr, exits `1` with `code:"aborted"`, and still removes the HUD, clears the abort
flag, and unlocks input. SIGINT/SIGTERM perform the same cleanup before exiting 130/143.
A temp flow is written under the OS temp dir only with `--keep` (for audit); otherwise nothing is
written. JSON output is one document with `ok`, `steps`, `warnings`,
`errors`, `exitCode`, and `flow`; human notes go to stderr. Exit: `0` all segments verified, `1`
unverified/not found, `2` usage/unsupported, `3` bridge unreachable, `4` timeout, and
`1` with `code:"ambiguous"`, `code:"exhausted"`, or `code:"scope_not_found"` for an
ambiguous target, a spent recovery budget, or a `--within` scope that matched nothing.
`--sid`/`--node` always win over scored matches. MCP
`ax_auto` accepts the same intent as a schema-validated `steps` array instead of a string; MCP
`ax_inspect` is its read-only screen-map counterpart.

Exit codes: `0` ok, `1` device/op error, `2` usage, `3` bridge unreachable/service off, `4` timeout,
`5` assertion failed (flows and `act` with verify flags).

## 6. Script runner (`ax script`)

Bun script with globals injected. The whole API is **async** (every device interaction is an HTTP round
trip), so scripts use `await`. With `--json`, stdout is captured and the CLI prints one envelope
`{ok, exitCode, output}` instead of the script's raw output.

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
  "guards": [{"sel": [{"text": "Allow"}], "action": "click", "cooldownMs": 1000}],
  "steps": [
    {"launch": {"app": "com.example.app", "timeoutMs": 15000}},
    {"waitFor": {"sel": [{"text": "Sign in"}], "timeoutMs": 10000}},
    {"type": {"sel": [{"id": "username"}], "text": "${user}"}},
    {"click": {"sel": [{"text": "Login"}], "verifyGone": [{"text": "Sign in"}], "timeoutMs": 5000}},
    {"assert": {"sel": [{"textContains": "Welcome"}], "exists": true, "timeoutMs": 5000}},
    {"retry": {"attempts": 2, "delayMs": 500, "steps": [
      {"assert": {"sel": [{"textContains": "Welcome"}]}}
    ]}},
    {"setVar": {"name": "greeting", "sel": [{"id": "title"}], "field": "text"}},
    {"screenshot": {"var": "shot"}},
    {"log": "saved ${shot}"}
  ]
}
```

Steps: `launch, waitFor, waitGone, click, type, swipe, key, assert, assertApp, retry, setVar,
screenshot, sleep, toast, log` — exactly one key per step plus optional `"id"` label and
`"onFail":"abort|continue"` (default abort). `${var}` substitution is applied when a step runs, so values
written by `setVar`/`screenshot.var` reach later steps; `--var k=v` overrides `vars`.

- `waitGone {sel, timeoutMs}` succeeds when the selector is absent; timeout exits `4`.
- `assert {sel?, exists?, gone?, pkg?}` and `assertApp {pkg}` exit `5` on failure; `gone:true` means absent.
- `retry {steps, attempts 1..5, delayMs >= 0}` re-runs the nested group (no nested `retry`).
- `setVar {name, value?}` or `{name, sel, field: text|desc|id|cls}` stores a literal or the first match.
- `screenshot {path?, var?}` needs at least one; `var` stores the saved path for `${var}`.
- `click` accepts `verifyGone` (selector), `verifyPkg`, `verifyText`, `timeoutMs` (clamped to 55000);
  a false verification exits `5`.
- `guards` (max 8) are checked before every step: `{sel, action: click|back|home, cooldownMs}` performs
  the action once, logs `guard: ...` to stderr, and never fails the flow.

`--json` prints one line per step: `{index, step, ok, ms, value?, error?}`. `ax flow scaffold [-o file]
[--force]` turns the current screen into a `{app, steps:[launch, waitFor...]}` skeleton; it refuses to
overwrite an existing file without `--force`.

## 8. Recording input (`ax flow record`)

The recorder first fetches the retained `/events` ring once (`since=0&wait=0`) and takes
`cutoff` = the newest event `ts` in that page (0 when empty). It then collects for
`--duration` ms (default 15000, clamped 500..120000), keeping only events with
`ts >= cutoff`. The cutoff comes from the device clock, so client/device clock skew cannot
drop events and one emitted immediately after subscription is not lost. It writes
`recording for <N>ms...` to stderr when collection starts; `recorded <N> steps ...` follows on
stderr, or is replaced by the stdout JSON object when `-o` is combined with `--json`.
Three event kinds carry a source-node payload:

```json
{"kind":"click","data":{"text":"Login","desc":"","id":"com.example.app:id/login",
 "bounds":[100,760,980,880],"cls":"android.widget.Button","clickable":true,"editable":false}}
{"kind":"longClick","data":{...same fields...}}
{"kind":"text","data":{"text":"bob","desc":"","id":"com.example.app:id/user",
 "bounds":[100,400,980,520],"cls":"android.widget.EditText","clickable":false,"editable":true}}
```

All fields are plain values copied from `AccessibilityNodeInfo` (no child tree); `bounds` is
`[left,top,right,bottom]`. Identical `(kind,text,id,bounds)` events within 150 ms are dropped.
`app` events (active package change) and `ui` events continue as before. `editable` is
`isEditable()`; text events from non-editable nodes are ignored by the recorder, and a missing
`editable` is treated as unknown (kept).

Flow mapping:

- When a foreground package is known, step 0 is `{"launch":{"app":"<foreground package at
  start>"}}`; with no active package the launch step is omitted. An `app` event for a different
  package appends another `launch` step.
- `click` becomes `{"click":{"sel":[...]}}`; `longClick` adds `"long":true`. The selector uses
  text, then desc, then id, then `boundsInside`; when the click source reports
  `editable:true` the text step is skipped (desc → id → `boundsInside`), because the field's
  value is not stable identity. Clicks with no usable identity are skipped.
- Consecutive `text` events for the same node (id + bounds) merge into one pending edit; the
  pending `{"type":{"text":..., "sel"?:[...]}}` is flushed before the next click/app event or
  at the end. The text selector is built from desc, then id, then `boundsInside` — never from
  the edited value, so the step stays replayable. If none is available the step has no `sel`,
  i.e. it types into the focused input.
- Consecutive identical steps are collapsed.

Without `-o`, the flow JSON goes to stdout and the start/finish notes go to stderr; with `-o FILE`,
the file is written and `--json` prints `{"ok":true,"path":FILE,"steps":N}` while the start note
stays on stderr. An empty recording is valid and yields a launch-only flow (or `steps:[]` without an active package);
an unreachable bridge still exits 3.

## 9. Exit codes and error codes

Every command, including `ax script`, `ax flow run`, and `ax auto`, uses one failure mapping.
With `--json`, a fatal CLI error prints `{"ok":false,"code":"<code>","error":"..."}`; `ax schema`
exposes the same catalog as `schema.errors`.

| Exit | Meaning |
|---|---|
| `0` | ok |
| `1` | device/operation error, or user abort (`aborted`) |
| `2` | usage error |
| `3` | bridge unreachable or unauthorized |
| `4` | timeout |
| `5` | failed explicit verification (`act` verify flags, flow `assert`) |

`aborted` is a user abort via the HUD or a cancelled request. It is not retried and never maps to
`4`. A process `SIGINT`/`SIGTERM` still exits `130`/`143` after the same cleanup (§4.3).
Exception: `unreachable`/`no_bridge` carrying a transport-timeout message (for example
`The operation was aborted`) exits `4`, not `3`.

| Code | Exit | Meaning |
|---|---|---|
| `aborted` | 1 | user abort via the HUD or a cancelled request; not retryable |
| `ambiguous` | 1 | target matched more than one node |
| `not_found` | 1 | no node or app matched |
| `stale_key` | 1 | node key predates a screen change |
| `assertion` | 5 | explicit verification or flow assert failed |
| `timeout` | 4 | operation or wait exceeded its deadline |
| `unreachable` | 3 | bridge cannot be reached |
| `unauthorized` | 3 | bridge rejected the token |
| `no_bridge` | 3 | axbridge API is not served at `AX_URL` |
| `bad_request` | 1 | bridge rejected the op or its arguments |
| `bad_response` | 1 | bridge returned a malformed response |
| `device_error` | 1 | device-side op failed |
| `locked` | 1 | input is blocked by the lock overlay |
| `scope_not_found` | 1 | `--within` matched no scope node |
| `usage` | 2 | invalid command line |
| `unsupported` | 1 | bridge or CLI does not support the op |
| `busy` | 1 | bridge is busy; retry later |
| `internal` | 1 | unexpected client-side error |
