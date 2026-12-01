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

The surface is intentionally seven tools: inspect, act, auto, screenshot, app, service, flow.

| Tool         | Purpose                                                        | Hints                            | Key arguments |
| ------------ | -------------------------------------------------------------- | -------------------------------- | ------------- |
| `ax_inspect` | Screen map with keyed nodes (sid, role, flags) and optional word matches | read-only, idempotent            | `query`, `includeInvisible`, `waitIdle`, `max`, `capture` |
| `ax_act`     | One verified action; a supplied `verify` is authoritative       | destructive, not idempotent      | `action`, `target` \| `key` \| `xy`, `text`, `direction`, `verify`, `captureOnFail`, `timeoutMs` |
| `ax_auto`      | Deterministic executor: open/click/type/wait/swipe              | destructive, not idempotent      | `steps` \| `goal`, `dryRun`, `maxScroll`, `maxActions`, `timeoutMs`, `keep`, `lock`, `captureOnFail` |
| `ax_screenshot`    | PNG as MCP image content with geometry; optional file save (overwrites an existing `path`) | read-only, idempotent            | `scale`, `path` |
| `ax_app`     | `launch`, `list`, or `current`                                 | state-changing on launch, not idempotent | `op`, `app` |
| `ax_service` | `status`, `lock`, `unlock`, `disable`                           | destructive, idempotent, not open-world | `op`, `message`, `timeoutMs` |
| `ax_flow`    | Run an existing JSON flow file                                  | destructive, not idempotent      | `file`, `vars` |

Every tool declares `title`, `annotations` (`readOnlyHint`, `destructiveHint`,
`idempotentHint`, `openWorldHint`) and an `outputSchema`. Every `outputSchema` root is
`type: "object"`. `openWorldHint` is `false` for `ax_service` (local status/lock/disable)
and `true` for tools that drive or read the device.

### `ax_inspect`

Returns `{pkg, activity, screen, rotation, hash, stable, nodes, total, truncated,
matches?, image?}`. Each node carries `key`, stable `sid`, `cls`, `role`, `label`,
`bounds`, `flags`, `editable`, and `clickable`. `key` is a traversal path, not an
identity; use `sid` when you need stability across re-maps.

- `includeInvisible` (default `false`) — the same visible-only domain `click` uses.
- `query` — run the full-tree analyzer over the same domain and attach `matches`
  (ancestor hits, action hint, recommended selector).
- `waitIdle` — wait for the screen hash and event stream to settle; `stable` mirrors it.
- `capture` — `true` or `{scale}`; default scale 0.5, and the long edge is capped at
  1280 using a scale factor only (no image libraries). The image is returned as MCP
  image content and `image` reports `{width, height, scale, bytes}`.
- `max` (default 40) caps `nodes`; `total` counts the nodes considered.

### `ax_act`

`action` is one of `click`, `long`, `type`, `swipe`, `key`, `scroll`, `check`,
`uncheck`, `imeEnter`, `paste`, `copy`, `cut`, `focus`, `wait`. Select a target with
**exactly one** of `target.key`, `target.sid`, or selector fields
(`text`/`desc`/`id`/`cls`/`clickable`/`editable`/`scrollable`) inside `target`; for
clicks, `xy: [x,y]` replaces the target. A top-level `key` is the target key for node
actions and the system key name for `action: "key"`.

- `text` — payload for `type` (with optional `clear`).
- `direction` — `up`/`down`/`left`/`right` for `swipe`; `forward`/`backward`/`left`/
  `right` for `scroll`.
- `verify` — `{goneKey?, appearText?, pkg?, timeoutMs?}`. The server re-reads the
  settled tree and polls until all conditions hold. A failed assertion is
  authoritative: the tool returns `isError: true` with `{ok:false, verified:false,
  observed:{pkg,hash}, error}` and, unless `captureOnFail: false`, a temp PNG (path in
  `shotPath`) plus image content.
- `timeoutMs` — selector re-resolution and verification bound.

### `ax_auto`

Structured `steps` (preferred) or a `goal` string. It analyzes each segment, scrolls
within `maxScroll`, prefers unique selectors, retries one alternate, and verifies every
action. `dryRun: true` plans without acting; `keep: true` keeps the temp audit flow.
`lock: true` locks input around the run. Failures do not throw away partial data: the
result has `isError: true` and `structuredContent {ok:false, steps, warnings, errors?,
observed?, shotPath?}` plus an image unless `captureOnFail: false`.

### `ax_service`

- `status` — bridge/service health.
- `lock` / `unlock` — full-screen input overlay. `lock` accepts `message` and
  `timeoutMs` (1..600000). Use it only when the user asked to block input, and always
  unlock when the run ends.
- `disable` — the stop switch: close the bridge port and disable the accessibility
  service. Returns `{op:"disable", off:true, disabled:true, ok:true}`.

Need to wait for the screen to settle? Use `ax_inspect` with `waitIdle: true`.

While locked, node actions still work; `swipe`, coordinate clicks, and click coordinate
fallbacks fail with a `locked` error. `ax_auto`'s scroll-to-find prefers node scroll and
only swipes when input is unlocked.

## Result shape

Success sets `isError: false` and returns:

```json
{
	"content": [{ "type": "text", "text": "{\"pkg\":\"com.example.app\",...}" }],
	"structuredContent": { "pkg": "com.example.app" }
}
```

`ax_inspect` returns a human text summary (image first when `capture` is set);
`ax_screenshot` returns image content first and the JSON text item second; `ax_auto` returns a
human summary backed by the structured `{ok, steps, warnings, errors?}` payload.

Tool failures set `isError: true`. Structural failures (bad arguments, unknown tools)
carry only `{ok:false, code, error}` text. Action/executor failures carry the full
partial document in `structuredContent` so the caller can see what happened, plus an
optional screenshot. Codes: `bad_request`, `not_found`, `stale_key`, `bad_response`,
`timeout`, `unauthorized`, `no_bridge`, `unreachable`, `device_error`, `internal`.
Cancellation does not produce a response, and an unknown tool name is a JSON-RPC
`-32602` error rather than a tool result.

### Screenshots

`ax_screenshot` returns geometry straight from the bridge:

```json
{
	"content": [
		{ "type": "image", "data": "<base64 PNG>", "mimeType": "image/png" },
		{ "type": "text", "text": "{\"width\":1080,\"height\":2400,\"scale\":1,\"bytes\":12345}" }
	],
	"structuredContent": { "width": 1080, "height": 2400, "scale": 1, "bytes": 12345 }
}
```

With `path`, the PNG is written there and `structuredContent.path` is set; this only
touches the local file, never device state. `scale`
(0 < scale <= 1) asks the bridge for a scaled capture; the bridge may ignore it. The
payload is validated as a PNG and capped at 12 MB of base64; no base64 is ever printed
to stderr.

## Cancellation

Send `notifications/cancelled` with `params.requestId` to abort an in-flight
`tools/call`. The server **suppresses the JSON-RPC response for that id** and
continues the serial queue; unknown request ids are ignored. `ax_app` list and
`ax_screenshot` pass the abort signal through to their device HTTP call, so those abort
early (the screenshot op's device-side capture may still complete). Other operations
finish their current device round-trip before the queue moves on, but their reply is
still suppressed. Requests are processed one at a time.

## Preferred recipe

1. `ax_inspect` once, optionally with a `query`, for the visible screen and selector
   advice. Add `capture: true` only when a visual check is needed.
2. `ax_auto` with a structured `steps` array (preferred) or a `goal` string. It analyzes
   each segment, scrolls within `maxScroll`, prefers unique selectors, retries one
   alternate, and verifies every action.
3. Use `ax_act` for one verified action when `ax_auto` cannot express the intent, and
   `ax_service` for status/lock/disable.

Ask before destructive or irreversible steps (payments, deletion, sending
messages), and keep screenshots out of logs when they may contain secrets. See
[../AGENTS.md](../AGENTS.md) for the full agent playbook.
