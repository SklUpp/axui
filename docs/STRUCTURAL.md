# Structural navigation

Status: implemented (M1–M4). This document defines how agents should reason about an Android app as a
*structure* (screens, nodes, transitions) instead of a bag of text labels, and how `ax` can
build and query that structure deterministically.

## Problem

Text-first automation breaks when:

- labels are duplicated ("Wi-Fi" header and row), localized, or dynamic (clocks, counters);
- the same control moves between screens (dialogs, fragments, tabs);
- a click changes only part of the tree (single-activity apps such as MIUI Settings);
- an agent has no memory of where it already was, so it re-explores blindly.

`sid` (snapshot node id) and `hash` (tree hash) solve identity *within one dump*. They are not
enough for cross-snapshot navigation: `sid` includes bounds, and `hash` includes volatile text.

## Model

### Nodes

Each accessibility node keeps today's fields plus two structural identities:

- `sid` — existing per-snapshot identity for actions (`pkg|cls|id|text|desc|bounds`).
- `gid` — structural identity: first 12 hex chars of SHA-1 over the chain of level
  signatures. Each level encodes `(cls,id,role)` as length-prefixed `len:value` components,
  and the whole level signature is length-prefixed before concatenation, so arbitrary
  characters in class/id cannot collide. A level gets `[ordinal]` only when siblings share
  the same signature, so `button[0]`/`button[1]` disambiguate identical siblings. Role is
  derived from class and (for Compose `android.view.View`) id words only. Bounds, text,
  desc, checked and selected are never part of `gid`: it survives scroll, keyboard, bounds
  and text changes, and shifts when an ancestor path or a same-signature sibling order
  changes. `sid`, `key` and `hash` are unchanged.

Roles are a small deterministic mapping from class + flags:
`button`, `edit`, `check`, `radio`, `switch`, `tab`, `list`, `listitem`, `text`, `image`,
`dialog`, `toolbar`, `webview`, `unknown`.

### Screens

A screen is `(pkg, activity, windowType, fingerprint)`:

- `fingerprint` = hash of the *skeleton*: ordered `(role, id, depth)` tuples plus the set of
  static labels marked as such by the caller (`--label` or heuristics: no digits/time pattern),
  ignoring bounds and volatile text;
- `screenId` = `sha1(pkg|activity|fingerprint)` (12 hex);
- `ax inspect` also returns an advisory `screenId` = 12-hex `sha1` over
  `pkg|activity|sorted top-level interactive gids` (interactive nodes without an interactive
  ancestor). It is recomputed per dump, never cached or replayed, and excludes bounds/text/state,
  so it is a "same surface" hint only, not the graph screen identity above;
- two dumps map to the same screen when their skeletons match; small dynamic areas
  (progress, clock) must not change the fingerprint. If they do, the graph records a
  `variant` instead of creating a new screen.

### Edges

An edge is an observed transition:

```
fromScreen --action--> toScreen
action = launch(pkg) | click(gid) | long(gid) | scroll(dir, containerGid) | key(back|home) | type(gid, valueHash)
```

Edge metadata: `seen`, `ok`, `lastSeen`, `delta` (added/removed subtree roles), `guards`
(dialogs that appeared), `appVersion`, `device`.

Edges are recorded only from verified actions: the target screen must differ by fingerprint
or an expected node must appear/disappear. Unverified actions are stored as `attempts`, not
edges.

### Storage

`AX_GRAPH_DIR`, else `$XDG_DATA_HOME/axui/graph` (default `~/.local/share/axui/graph`), with
files named `<safeDevice>__<safePkg>-<8hex>.json` (0600), schema-versioned, atomic replace,
per-file cap 2 MB and per-app screen cap 200. Structure only by default; `--persist-labels`
opts into vetted static labels for generated graphs. No tokens, no screenshots, no
editable/secret field text. `ax graph prune` drops stale screens/edges or app-version
mismatches.

## Structural query

Extend the ES5 selector engine (`shared/selector.js`) with structure-aware keys; all are
optional and combine with existing `text/desc/id/cls`:

```json
{ "role": "listitem",
  "clickableAncestor": true,
  "within": { "gid": "scroll-container-gid" },
  "ancestor": { "role": "list", "id": "settings_list" },
  "index": 3,
  "sibling": { "text": "Wi-Fi" } }
```

Semantics: match the node, then walk ancestors/descendants as specified; `within` limits to
a subtree; `index` is 0-based among the matched siblings. Queries return matches with `gid`,
`sid`, path and selector suggestions. Deterministic, no ML.

Graph-level queries:

- `ax graph screens --app pkg` — screen list with fingerprints and labels;
- `ax graph find --app pkg --query "Wi-Fi"` — nodes/screens matching structurally or by text;
- `ax graph path --app pkg --to <screenId|query>` — shortest verified edge path from the
  current screen (or app root), with guards and expected deltas;
- `ax graph show --screen <id>` — node tree with roles/gids.

## Agent loop

1. **Observe** — one call returns current `screenId`, `fingerprint`, nodes with `gid`,
   interactive roles, and optionally a screenshot (`capture`).
2. **Locate** — structural query first (`role=listitem` + label), text as a fallback;
   ambiguity is resolved by structure (nearest list item, clickable ancestor, area), and the
   choice is reported with alternatives.
3. **Plan** — if the target is not on the current screen, ask the graph for a path; otherwise
   build a single action with an expected structural delta (`appear: gid`, `screen: id`).
4. **Act** — `ax_act`/`ax_auto` executes the action and verifies the delta; on failure the
   graph is updated with an `attempt` and the agent gets the observed screen + screenshot.
5. **Learn** — verified transitions add edges; repeated failures lower edge confidence;
   app-version change invalidates edges.

The agent needs three calls at most: `observe` → `graph path` (only when target is not here)
→ `act`/`do`. No text-only guessing, no blind coordinates.

## Exploration (crawl)

`ax graph build --app pkg [--max-screens 30] [--max-depth 3] [--budget 120s] [--dry-run]`

- DFS with an explicit stack; after each transition, verify screen change, then return via
  `key back` when the stack requires it (never `home`);
- only edges whose action is `click` on nodes with a label/role and no destructive pattern
  (`delete|remove|uninstall|wipe|format|reset|сброс|удалить|очистить`) are followed;
- toggles (switch/checkbox) are recorded but not flipped unless `--allow-toggles`;
- text inputs are skipped (no data invented);
- hard limits: actions, screens, depth, wall clock; on budget exhaustion the partial graph is
  saved;
- output: counts (screens, edges, skipped), failures, and a `--json` report.

Crawl is opt-in and never runs as part of `do`; it is a maintenance command, not a runtime
dependency.

## Integration points

- `ax observe` (MCP `ax_inspect`) returns `screenId`, `fingerprint`, `gid` per node, roles and
  optional image; `ax_inspect` with a `query` remains for ad-hoc text search.
- `ax inspect` marks, without dropping, preloaded nodes outside the screen or their nearest
  scrollable viewport as `offscreen:true`; nearby rows remain in the map and in `total`.
- `ax auto`/`flow` accept structural selectors and record verified edges. Recording is on by
  default; disable with `--no-graph` or `AX_GRAPH=0` (`--graph` remains accepted). Structure
  is stored without labels; `--persist-labels` opts into vetted static labels.
- `ax graph` provides `screens|show|find|path|build|prune`; MCP exposes the read-only
  `ax_graph_path`. That tool reads the local graph only, but may make read-only
  `currentApp`/`tree`/`health`/`apps` lookups when `app`/`fromScreenId`/`device` are
  omitted or the app version is checked. A missing `fromScreenId` tries the structural,
  label-aware, then same-package/activity fingerprint or variant identity, and
  `found:true` with `steps:[]` means the current screen is already the target.
- Existing `sid`-based actions keep working; `gid` is additive.

## Determinism and limits

- Same tree + same query → same match set and same chosen node (stable ordering by path).
- Graph paths are deterministic (BFS with stable edge order, `seen` as tie-break).
- No action is invented: only edges previously observed or the user's explicit target.
- All exploration bounded; destructive-pattern blocklist; no typing during crawl.
- Graph corruption is non-fatal: invalid JSON is ignored, and the file is rebuilt on demand.

## Milestones

1. **M1 — implemented.** `gid` in `tree --json`; `role` mapping; `observe` fields `screenId`,
   `fingerprint`, `total`, `truncated`; structural selector keys in the matcher with tests.
2. **M2 — implemented.** graph store (load/save/prune), edge recording from verified `do`/`act`,
   `ax graph screens|show|find`.
3. **M3 — implemented.** `ax graph path`, default-on `--graph` recording in `do`/`flow`
   (`--no-graph`/`AX_GRAPH=0` disables), invalidation on version change.
4. **M4 — implemented.** bounded `ax graph build`, MCP `ax_inspect` + `ax_graph_path`, docs.
   The optional RTT bench task may be run separately.

## Non-goals

- No OCR, no ML/embedding similarity, no coordinate-only navigation.
- No automatic background crawling; no action without an observed edge or explicit goal.
- No storage of screen text beyond labels needed for matching (privacy).
