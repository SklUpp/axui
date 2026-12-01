# MCP server

`ax mcp` speaks the Model Context Protocol over stdio: JSON-RPC 2.0, one JSON object
per line, responses on stdout, diagnostics on stderr, EOF exits 0. It uses
`AX_URL`/`AX_TOKEN` like the rest of the CLI. Protocol revision: **2025-06-18**
(tools with `structuredContent`, image content, and request cancellation).

## Client configuration

Claude Desktop (`claude_desktop_config.json`) or Claude Code (`.mcp.json`):

```json
{
	"mcpServers": {
		"axui": {
			"command": "bun",
			"args": ["/path/to/axui/src/cli.ts", "mcp"],
			"env": { "AX_URL": "http://127.0.0.1:8765", "AX_TOKEN": "<token>" }
		}
	}
}
```

Set the values printed by the axbridge app (or `ax pair <token>`); with a permanent
install the command can also be `ax mcp`.

## Handshake

`initialize` returns `protocolVersion: "2025-06-18"`,
`capabilities: {tools: {listChanged: false}}`, `serverInfo: {name: "axui",
version: "0.1.0"}`, and `instructions`. `notifications/initialized` is silent and
`ping` returns `{}`. `tools/list` returns all tools in one page (no cursor).

## Tools

| Tool            | Purpose                                              | Hints                                  | Key arguments |
| --------------- | ---------------------------------------------------- | -------------------------------------- | ------------- |
| `ax_analyze`    | Search the whole nested tree by word; selector advice | read-only, idempotent                  | `query`, `depth`, `all` |
| `ax_do`         | Deterministic executor: open/click/type/wait/swipe    | destructive, not idempotent            | `steps` \| `goal`, `dryRun`, `maxScroll`, `timeoutMs`, `keep`, `lock` |
| `ax_screen`     | Compact keyed map of interactive nodes               | read-only, idempotent                  | `all`, `max` |
| `ax_tree`       | Full accessibility tree, or flat brief nodes         | read-only, idempotent                  | `depth`, `all`, `brief` |
| `ax_find`       | Find nodes by selector                               | read-only, idempotent                  | `text`/`desc`/`id`/`cls`, `all`, `brief` |
| `ax_wait`       | Wait for a selector (or `gone`)                      | read-only, idempotent                  | selector, `gone`, `timeoutMs`, `intervalMs` |
| `ax_idle`       | Wait until screen hash and events are quiet          | read-only, idempotent                  | `timeoutMs`, `quietMs` |
| `ax_windows`    | List accessibility windows and the active one        | read-only, idempotent                  | — |
| `ax_apps`       | List launchable packages                             | read-only, idempotent                  | — |
| `ax_status`     | Bridge/service health                               | read-only, idempotent                  | — |
| `ax_off`        | Stop the bridge, close the port, disable the service | destructive, idempotent, not open-world | — |
| `ax_lock`       | Block user input with a full-screen overlay; `on:false` unlocks | destructive, idempotent, not open-world | `on` (required), `message`, `timeoutMs` |
| `ax_screenshot` | PNG as MCP image content; optional file save         | not read-only, destructive (overwrites `path`), idempotent | `path`, `scale` |
| `ax_click`      | Click a key, coordinates, or first selector match    | destructive, not idempotent            | `key` \| `xy` \| selector |
| `ax_type`       | Type into a key, selector match, or focused editor   | destructive, not idempotent            | `text` (payload), `key` \| selector |
| `ax_swipe`      | Swipe between two points                             | destructive, not idempotent            | `x1`, `y1`, `x2`, `y2`, `ms` |
| `ax_key`        | Press a system key                                   | destructive, not idempotent            | `name` |
| `ax_launch`     | Launch an app by package or label                    | state-changing, not destructive, not idempotent | `app`, `timeoutMs` |
| `ax_act`        | One verified action on a key, sid, or selector       | destructive, not idempotent            | `action` + `key` \| `sid` \| selector |

Every tool declares `title`, `annotations` (`readOnlyHint`, `destructiveHint`,
`idempotentHint`, `openWorldHint`) and an `outputSchema`. Every `outputSchema` root is
`type: "object"` with `$defs` merged at that root, so SDK validators accept
`tools/list`; additional root keywords are allowed (`ax_tree` uses a root-level
`anyOf` to require either a full tree or a brief `items` list). `openWorldHint` is `false` for the local-only reads
`ax_status`, `ax_windows`, `ax_idle`, `ax_off`, and `ax_lock`, and `true` for tools that drive or
read the device. Tree nodes are strict (`key`, `sid`, `cls`, `text`, `desc`, `bounds`,
`children` required); `ax_tree` accepts the bridge's `root: {}` through an explicit
empty-object branch, which clients should treat as an empty tree.

Selector `ax_type` calls match with `desc`/`id`/`cls` only: `text` is the string to
type, never a selector filter.

### `ax_act`

`action` is one of `click`, `longClick`, `scroll`, `check`, `imeEnter`, `paste`,
`copy`, `cut`, `focus`. Give **exactly one** target: `key`, `sid`, or a selector
(`text`/`desc`/`id`/`cls`); mixing them is `bad_request`. Selector mode resolves the
node and acts by `key` with a staleness guard; a stale key is re-resolved and retried
for up to 5 seconds, mirroring `ax_click` selector mode.

- `direction` — `forward`/`backward`/`left`/`right` for `scroll`.
- `checked` — desired state for `check`.
- `verifyGone`, `verifyText`, `verifyPkg`, `timeoutMs` — post-action verification,
  surfaced as `verified`.
- `idem` — idempotency key; a repeat returns `deduped: true`. The device stores keys
  verbatim, so namespace them yourself (for example `session:step`) across callers.

`ax_wait` polls every `intervalMs` (default 250 ms) until `timeoutMs` (default
10000 ms). Caps, applied consistently: `timeoutMs`/`intervalMs`/`quietMs`/`ms` are
finite non-negative integers at most 600000, `depth` at most 1000, `max` at most
1000000, and coordinates (and `scale`) must be finite numbers. `ax_type` omits `key`
when the focused-editor path cannot report one.

`ax_lock` blocks user touches with a full-screen overlay and is idempotent (`on:true`
repeats simply refresh the expiry; `on:false` on an unlocked device is a no-op). Use it
only when the user explicitly asked to block input, and always unlock (`on:false`) when the
run ends — `ax_do {lock:true}` does both around one run. While locked, node actions and
`act` node `scroll` still work; `ax_swipe`, coordinate clicks, and `ax_act` clicks that
would need a coordinate fallback fail with a clear `locked` error. `ax_do`'s scroll-to-find
prefers node scroll and only swipes when input is unlocked.

## Result shape

Success sets `isError: false` and returns:

```json
{
	"content": [{ "type": "text", "text": "{\"pkg\":\"com.example.app\",...}" }],
	"structuredContent": { "pkg": "com.example.app" }
}
```

`content[0].text` is JSON for compatibility, except `ax_screenshot` where the image
content comes first and the JSON text item second, and `ax_do` whose text is a human
summary backed by the structured `{ok, steps, warnings, errors?}` payload. When the payload is an object,
`structuredContent` mirrors it; array payloads (`ax_find`, `ax_apps`, brief
`ax_tree`) keep the array in `text` and are wrapped as `{"items": [...]}` in
`structuredContent` because MCP defines structured content as a JSON object.

Tool failures set `isError: true` and return only `content` text of
`{ok: false, code, error}` — no `structuredContent`, which cannot conform to the
success `outputSchema`. Codes: `bad_request`, `not_found`, `stale_key`,
`bad_response`, `unauthorized`, `no_bridge`, `unreachable`, `device_error`,
`internal`. Cancellation does not produce a response, and an unknown tool name is a
JSON-RPC `-32602` error rather than a tool result.

### Screenshots

`ax_screenshot` returns image content first, then a JSON text item:

```json
{
	"content": [
		{ "type": "image", "data": "<base64 PNG>", "mimeType": "image/png" },
		{ "type": "text", "text": "{\"bytes\":12345}" }
	],
	"structuredContent": { "bytes": 12345 }
}
```

With `path`, the PNG is written there and `structuredContent.path` is set — this
overwrites any existing file, which is why the tool is marked destructive. `scale`
(0 < scale <= 1) asks the bridge for a scaled capture; the bridge may ignore it. The
payload is validated as a PNG, capped at 12 MB of base64, and no base64 is ever
printed to stderr.

## Cancellation

Send `notifications/cancelled` with `params.requestId` to abort an in-flight
`tools/call`. The server **suppresses the JSON-RPC response for that id** and
continues the serial queue; unknown request ids are ignored. `ax_apps`, `ax_idle`,
and `ax_screenshot` pass the abort signal through to their device HTTP call, so those
abort early (the screenshot op's device-side capture may still complete). Other
operations (`src/ops.ts` has no signal hook) finish their current device round-trip
before the queue moves on, but their reply is still suppressed. Requests are
processed one at a time.

## Preferred recipe

1. `ax_analyze` once, optionally with a `query`, for the full nested map and selector
   advice.
2. `ax_do` with a structured `steps` array (preferred) or a `goal` string. It analyzes
   each segment, scrolls within `maxScroll`, prefers unique selectors, retries one
   alternate, and verifies every action.
3. Use `ax_screen`/`ax_act`/`ax_click` only when `ax_do` cannot express the intent.

Keys are a traversal path, not an identity — the `sid` is the stable one. Re-map after
anything that changes the screen.

Ask before destructive or irreversible steps (payments, deletion, sending
messages), and keep screenshots out of logs when they may contain secrets. See
[../AGENTS.md](../AGENTS.md) for the full agent playbook.
