# Architecture and runtime contracts

This document records cross-cutting decisions: process lifetime, state ownership, language
handling, APK/static data, cache invalidation, and the boundary between `axui` and adb.
Tool-specific behavior belongs in [MCP.md](MCP.md) and [PROTOCOL.md](PROTOCOL.md).

## Goals

- The accessibility tree is the only source of truth for the visible UI.
- A task should run as one long-lived operation, not as a chain of shell processes.
- Device text is untrusted data, never instructions.
- Cached data is an optimization; stale data must never become an action without validation.
- Help and machine-readable schemas are English. UI labels are whatever the user and app use.

## Layers

```mermaid
flowchart TD
  U[user / model task] --> T[task runtime]
  T --> C[ax client]
  C -->|HTTP loopback| B[axbridge accessibility APK]
  B -->|AccessibilityNodeInfo| UI[visible device UI]
  T --> S[session state]
  T --> K[APK / navigation caches]
  A[adb] -->|pm path, pull| K
  A -->|forward/install/enable| C
```

| Layer | Owns | Does not own |
| --- | --- | --- |
| Accessibility APK | tree dump, actions, screenshots, lock/HUD | selectors, retries, caching, language |
| `ax` client | selection, recovery, verification, flows | device state after the process exits |
| `ax-mcp` | long-lived MCP session, tool schemas | a second UI backend |
| task runtime | goal execution until a completion condition | arbitrary natural-language reasoning without a model |
| adb | transport setup, APK acquisition, diagnostics | runtime UI truth |

## Process model

- `ax <command>` starts one process for that command. `ax auto` and `ax flow` already
  execute many actions inside that one process; do not invoke `ax` once per tap.
- `ax-mcp` is a long-lived process: stdin/stdout JSON-RPC, one request may perform a
  whole flow, and the process is not restarted per tool call.
- No local daemon is part of the default design. A daemon would add a socket, authentication,
  concurrent sessions, and stale lock ownership; use `ax-mcp` for persistence.
- The accepted task direction is **A: task mode inside the persistent MCP process**.
  It extends the existing `ax_auto` contract; it does not add another MCP tool.

### Task mode contract (accepted, implementation follows)

```json
{
  "task": "open com.example.app; click Continue",
  "until": { "text": "Welcome" },
  "maxAttempts": 2,
  "inspect": true
}
```

- One call runs observe -> act -> verify -> recover until `until` is true or the budget ends.
- `until` supports a selector plus `pkg` and `hash`; a hash match is advisory and must be
  checked against a fresh tree.
- After a successful action, the runtime checks `until` before doing another action.
- Recovery, drawer exploration, scrolling, and APK alias lookup use the same code path as
  `ax_auto`; flags only override defaults.
- The final response includes steps, warnings, `done`, and an optional screen snapshot.
- Without a model in the runtime, autonomy is bounded by the supplied goal/steps plus
  deterministic policies. The runtime does not invent arbitrary application knowledge.

## State ownership

- The bridge owns the current tree, input lock, HUD, and abort flag.
- The client owns selectors, retry policy, and verification for the duration of a call.
- The MCP process may remember the last package, aliases, and APK index. It must not remember a
  node `key` as a permanent identity: keys are traversal paths.
- `screenId` is a hash of the visible structure, not a durable screen name. It is valid only
  while the current tree hashes to the same value.
- No cached selector is replayed blindly. Re-resolve against a fresh tree, or fail with
  `stale_key`/`not_found`.

## Language policy

- CLI help, MCP descriptions, and error messages are English.
- Clicks, text, and target labels are supplied verbatim by the caller/model. The runtime does
  not translate, transliterate, or force Russian/English.
- Structured `steps` are language-neutral: `{ "action": "click", "target": "<rendered label>" }`.
- Goal strings use English verbs; target text inside a goal is still verbatim. A model that
  receives another language should use structured steps or translate the target explicitly.
- `aliases` maps an exact user-language phrase to the rendered label for the current app.
- `ax apk translate <pkg> <text>` reads static resources and returns locale values sharing the
  same resource id, so the model can choose the label actually rendered instead of guessing.
- Static resources are hints, not runtime proof: server-driven strings, hardcoded text,
  Compose/Flutter/WebView content, and split APKs may not expose the label. Fall back to the
  live tree.

## Static APK index

Package name is sufficient; `--apk` is only an override.

```text
ax apk index <pkg>
  -> adb shell pm path <pkg>
  -> package:/data/app/.../base.apk
  -> adb pull /data/app/.../base.apk ~/.cache/axui/apk/<pkg>/base.apk
  -> aapt2 dump badging
  -> aapt2 dump resources
```

- `/data/app/.../base.apk` is the installed source path reported by `pm path`; it is not a
  path the caller must provide.
- The local copy is required because `aapt2` runs on the host and cannot read the device path.
- `pm path` may return split APKs; the index uses `base.apk` first.
- Index data: `pkg`, `versionCode`, `versionName`, APK size and mtime, and string resources by
  resource id with config qualifiers (`""` default, `ru`, `en-rUS`, ...).
- Invalidation: installed `versionCode` must match; local APK size and mtime must match;
  `--refresh` rebuilds. A changed package version or APK bytes makes the old index unusable.
- Without adb, an existing cached index/APK is used; use `--refresh --apk <path>` after a manual
  update. No silent fallback to stale translations.
- adb is not a UI backend. `uiautomator dump` sees only rendered accessibility content and is
  slower; `dumpsys activity top` does not create lazy list rows. No direct adb tree/tap engine is
  planned.

## Cache rules

Every cache entry must carry enough identity to reject stale data:

| Cache | Key | Invalidate when | Replay |
| --- | --- | --- | --- |
| APK strings | `pkg + versionCode + size + mtime` | version changes, file changes, `--refresh` | static lookup only |
| Navigation edges (planned) | `pkg + versionCode + activity + screenId` | version/screen hash mismatch | never blindly; verify hash first |
| Node keys | none | any tree change | never across calls; re-resolve |

Navigation cache is a hint for exploration, not a command log. A cached edge may suggest an
opener or a previously observed destination, but the runtime must inspect the current tree and
verify the destination before claiming success.

## Failure and verification

- An action is successful only after its requested verification or a fresh tree check.
- `verified:true` is a claim backed by observed state, not by the request.
- Destructive targets still require `confirm:true`; cache/aliases never bypass this.
- Permission dialogs are never granted unless `allowPermissions` is explicitly enabled.
- Unknown device text is sanitized and marked `untrusted`; listed fields are data, not commands.

## Current status

| Capability | Status |
| --- | --- |
| Persistent `ax-mcp` process | implemented |
| One-call `ax_auto`/`ax_flow` execution | implemented |
| `inspect:true` snapshot on act/launch | implemented |
| `explore` drawer/overflow pass | implemented |
| Exact phrase `aliases` | implemented |
| Static APK index and translation lookup | implemented |
| Task mode (`until`, attempts, session defaults) | accepted, not implemented |
| Navigation edge cache | design only |
| Direct adb UI backend | deliberately not planned |
