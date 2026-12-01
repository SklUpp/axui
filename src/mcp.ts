// MCP stdio server: JSON-RPC 2.0, one JSON object per line on stdin/stdout.
// stdout carries protocol responses only; diagnostics go to stderr.
// Protocol revision: MCP 2025-06-18 (tools + structuredContent + cancellation).
import { writeFileSync } from "node:fs";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { BridgeError, clientFromEnv, type BridgeClient } from "./client.ts";
import {
  OpError,
  act,
  appsFromValue,
  checkResult,
  clickKey,
  clickSelector,
  clickXY,
  disableBridge,
  dumpTree,
  inputLock,
  launchApp,
  pressKey,
  sleep,
  swipe,
  typeText,
  waitForSelector,
  windows,
  withLock,
  type ClickedResult,
} from "./ops.ts";
import { AxSelect } from "./select.ts";
import { analyzeTree } from "./analyze.ts";
import { doPublic, runDo, summarizeDo, type DoResult } from "./do.ts";
import { UsageError } from "./args.ts";
import { buildScreen, toBriefNode } from "./screen.ts";
import type {
  ActAction,
  ActArgs,
  ActResult,
  ActVerify,
  Condition,
  Expect,
  KeyName,
  ScrollDirection,
  Selector,
} from "./types.ts";

const PROTOCOL_VERSION = "2025-06-18";
const SERVER_NAME = "axui";
const SERVER_VERSION = "0.1.0";

const INSTRUCTIONS =
  "axui drives a real Android device deterministically. Prefer one ax_analyze call (optional " +
  "query) to map the full nested screen, then ax_do with a structured steps array (or, on the " +
  "CLI, a goal string) for open/click/type/wait/swipe. ax_do analyzes by word, scrolls when " +
  "bounded, prefers unique selectors, retries one alternate, and verifies every action. Use the " +
  "low-level tools (ax_tree, ax_find, ax_click, ax_type, ax_act, ...) only when ax_do cannot " +
  "express the intent. Actions change real device state; ask the user before destructive or " +
  "irreversible steps (purchases, deletion, sending messages). ax_off is the stop switch: it " +
  "closes the bridge and turns the accessibility service off. ax_lock blocks user input with a " +
  "full-screen overlay: use it only when the user asked to block input, and always unlock " +
  "(on=false) when the run ends.";

const KEY_NAMES: KeyName[] = [
  "back",
  "home",
  "recents",
  "notifications",
  "quickSettings",
  "powerDialog",
  "splitScreen",
  "volumeUp",
  "volumeDown",
];

const ACT_ACTIONS: ActAction[] = [
  "click",
  "longClick",
  "scroll",
  "check",
  "imeEnter",
  "paste",
  "copy",
  "cut",
  "focus",
];

const DIRECTIONS: ScrollDirection[] = ["forward", "backward", "left", "right"];

interface Annotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

interface ToolDef {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  annotations: Annotations;
}

interface ContentItem {
  type: "text" | "image";
  text?: string;
  data?: string;
  mimeType?: string;
}

const STRING = { type: "string" } as const;
const BOOLEAN = { type: "boolean" } as const;
const INTEGER = { type: "integer" } as const;
const NUMBER = { type: "number" } as const;
const BOUNDS_SCHEMA = {
  type: "array",
  items: NUMBER,
  minItems: 4,
  maxItems: 4,
} as const;
const XY = { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 } as const;

function objectSchema(
  properties: Record<string, unknown>,
  required: string[] = [],
): Record<string, unknown> {
  return { type: "object", properties, required, additionalProperties: false };
}

function annotations(
  readOnlyHint: boolean,
  destructiveHint: boolean,
  idempotentHint: boolean,
  openWorldHint: boolean,
): Annotations {
  return { readOnlyHint, destructiveHint, idempotentHint, openWorldHint };
}

const SELECTOR_PROPERTIES = {
  text: STRING,
  desc: STRING,
  id: STRING,
  cls: STRING,
} as const;

const SELECTOR_REQUIRED = {
  anyOf: ["text", "desc", "id", "cls", "clickable", "editable", "scrollable"].map((name) => ({ required: [name] })),
};

// --- output schemas -------------------------------------------------------

const BRIEF_SCHEMA = {
  type: "object",
  properties: {
    key: STRING,
    cls: STRING,
    text: STRING,
    desc: STRING,
    label: STRING,
    bounds: BOUNDS_SCHEMA,
    clickable: BOOLEAN,
    longClickable: BOOLEAN,
    editable: BOOLEAN,
    scrollable: BOOLEAN,
    checked: BOOLEAN,
    enabled: BOOLEAN,
  },
  required: ["key", "cls", "label", "bounds"],
  additionalProperties: true,
} as const;

const NODE_DEF = {
  type: "object",
  properties: {
    key: STRING,
    idx: INTEGER,
    depth: INTEGER,
    sid: STRING,
    cls: STRING,
    id: STRING,
    text: STRING,
    desc: STRING,
    pkg: STRING,
    bounds: BOUNDS_SCHEMA,
    clickable: BOOLEAN,
    longClickable: BOOLEAN,
    scrollable: BOOLEAN,
    editable: BOOLEAN,
    checkable: BOOLEAN,
    checked: BOOLEAN,
    selected: BOOLEAN,
    enabled: BOOLEAN,
    visible: BOOLEAN,
    focused: BOOLEAN,
    actions: { type: "array", items: STRING },
    children: { type: "array", items: { $ref: "#/$defs/node" } },
  },
  required: ["key", "sid", "cls", "text", "desc", "bounds", "children"],
  additionalProperties: true,
} as const;

const SCREEN_SCHEMA = {
  type: "object",
  properties: {
    pkg: STRING,
    activity: STRING,
    screen: objectSchema({ width: INTEGER, height: INTEGER }, ["width", "height"]),
    rotation: INTEGER,
    ts: INTEGER,
    nodes: { type: "array", items: BRIEF_SCHEMA },
    truncated: BOOLEAN,
  },
  required: ["pkg", "activity", "screen", "nodes", "truncated"],
  additionalProperties: true,
} as const;

const CLICK_SCHEMA = {
  type: "object",
  properties: {
    ok: BOOLEAN,
    action: STRING,
    key: STRING,
    text: STRING,
    bounds: BOUNDS_SCHEMA,
    byCoord: BOOLEAN,
    ms: INTEGER,
  },
  required: ["ok", "action", "key", "ms"],
  additionalProperties: true,
} as const;

const IDLE_SCHEMA = {
  type: "object",
  properties: { stable: BOOLEAN, hash: STRING, waitedMs: INTEGER },
  required: ["stable", "hash", "waitedMs"],
  additionalProperties: false,
} as const;

const ACT_SCHEMA = {
  type: "object",
  properties: {
    ok: BOOLEAN,
    acted: {
      type: "object",
      properties: {
        key: STRING,
        sid: STRING,
        action: STRING,
        text: STRING,
        bounds: BOUNDS_SCHEMA,
        byCoord: BOOLEAN,
      },
      required: ["key", "sid", "action", "bounds", "byCoord"],
      additionalProperties: true,
    },
    verified: BOOLEAN,
    deduped: BOOLEAN,
    observed: objectSchema(
      { pkg: STRING, activity: STRING, hash: STRING },
      ["pkg", "activity", "hash"],
    ),
    ms: INTEGER,
  },
  required: ["ok", "acted", "verified", "observed", "ms"],
  additionalProperties: true,
} as const;

const WINDOWS_SCHEMA = {
  type: "object",
  properties: {
    activeId: INTEGER,
    windows: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: INTEGER,
          type: INTEGER,
          typeName: STRING,
          active: BOOLEAN,
          focused: BOOLEAN,
          pkg: STRING,
          title: STRING,
          bounds: BOUNDS_SCHEMA,
        },
        required: ["id", "type", "typeName", "active", "focused", "bounds"],
        additionalProperties: true,
      },
    },
  },
  required: ["activeId", "windows"],
  additionalProperties: false,
} as const;

const NODE_REF_SCHEMA = objectSchema(
  { key: STRING, cls: STRING, label: STRING, bounds: BOUNDS_SCHEMA },
  ["key", "cls", "label", "bounds"],
);

const SELECTOR_SCHEMA = { type: "array", items: { type: "object" } } as const;

const CANDIDATE_SCHEMA = objectSchema(
  {
    kind: STRING,
    sel: SELECTOR_SCHEMA,
    unique: BOOLEAN,
    count: INTEGER,
  },
  ["kind", "sel", "unique", "count"],
);

const MATCH_SCHEMA = objectSchema(
  {
    key: STRING,
    sid: STRING,
    cls: STRING,
    id: STRING,
    text: STRING,
    desc: STRING,
    label: STRING,
    bounds: BOUNDS_SCHEMA,
    flags: objectSchema(
      {
        clickable: BOOLEAN,
        longClickable: BOOLEAN,
        editable: BOOLEAN,
        scrollable: BOOLEAN,
        checked: BOOLEAN,
        enabled: BOOLEAN,
      },
      ["clickable", "longClickable", "editable", "scrollable", "checked", "enabled"],
    ),
    matchedBy: STRING,
    ancestors: { type: "array", items: NODE_REF_SCHEMA },
    candidates: { type: "array", items: CANDIDATE_SCHEMA },
    recommended: { anyOf: [SELECTOR_SCHEMA, { type: "null" }] },
    recommendedKind: { anyOf: [STRING, { type: "null" }] },
    actionHint: STRING,
    targetKey: STRING,
    warnings: { type: "array", items: STRING },
  },
  [
    "key",
    "sid",
    "cls",
    "id",
    "text",
    "desc",
    "label",
    "bounds",
    "flags",
    "matchedBy",
    "ancestors",
    "candidates",
    "recommended",
    "recommendedKind",
    "actionHint",
    "targetKey",
    "warnings",
  ],
);

const ANALYZE_SCHEMA = objectSchema(
  {
    mode: STRING,
    query: { anyOf: [STRING, { type: "null" }] },
    pkg: STRING,
    activity: STRING,
    hash: STRING,
    screen: objectSchema({ width: INTEGER, height: INTEGER }, ["width", "height"]),
    rotation: INTEGER,
    nodes: INTEGER,
    interactive: INTEGER,
    editable: INTEGER,
    matched: INTEGER,
    matches: { type: "array", items: MATCH_SCHEMA },
    interactiveNodes: { type: "array", items: NODE_REF_SCHEMA },
    editableNodes: { type: "array", items: NODE_REF_SCHEMA },
    counts: objectSchema(
      {
        byDepth: {
          type: "array",
          items: objectSchema({ depth: INTEGER, count: INTEGER }, ["depth", "count"]),
        },
        byClass: {
          type: "array",
          items: objectSchema({ cls: STRING, count: INTEGER }, ["cls", "count"]),
        },
      },
      ["byDepth", "byClass"],
    ),
    duplicates: {
      type: "array",
      items: objectSchema(
        { label: STRING, count: INTEGER, keys: { type: "array", items: STRING } },
        ["label", "count", "keys"],
      ),
    },
  },
  ["mode", "query", "pkg", "matched", "matches", "counts", "duplicates"],
);

const DO_STEP_SCHEMA = objectSchema(
  {
    action: STRING,
    target: STRING,
    ok: BOOLEAN,
    ms: INTEGER,
    verified: BOOLEAN,
    selector: SELECTOR_SCHEMA,
    warnings: { type: "array", items: STRING },
  },
  ["action", "ok", "ms", "verified"],
);

const DO_SCHEMA = objectSchema(
  {
    ok: BOOLEAN,
    steps: { type: "array", items: DO_STEP_SCHEMA },
    warnings: { type: "array", items: STRING },
    errors: { type: "array", items: STRING },
    flowPath: STRING,
  },
  ["ok", "steps", "warnings"],
);

const LOCK_SCHEMA = {
  type: "object",
  properties: {
    locked: BOOLEAN,
    overlay: { anyOf: [{ type: "string", enum: ["accessibility", "application"] }, { type: "null" }] },
    expiresAt: INTEGER,
  },
  required: ["locked", "overlay"],
  additionalProperties: false,
} as const;

const TOOLS: ToolDef[] = [
  {
    name: "ax_screen",
    title: "Screen map",
    description: "Compact map of interactive nodes: key, class, label, bounds, state.",
    inputSchema: objectSchema({ all: BOOLEAN, max: INTEGER }),
    outputSchema: SCREEN_SCHEMA,
    annotations: annotations(true, false, true, true),
  },
  {
    name: "ax_tree",
    title: "Accessibility tree",
    description: "Dump the accessibility tree; brief=true returns flat BriefNode entries.",
    inputSchema: objectSchema({ depth: INTEGER, all: BOOLEAN, brief: BOOLEAN }),
    outputSchema: {
      type: "object",
      $defs: { node: NODE_DEF, brief: BRIEF_SCHEMA },
      properties: {
        pkg: STRING,
        activity: STRING,
        screen: objectSchema({ width: INTEGER, height: INTEGER }, ["width", "height"]),
        rotation: INTEGER,
        ts: INTEGER,
        hash: STRING,
        root: {
          anyOf: [
            { type: "object", maxProperties: 0 },
            { $ref: "#/$defs/node" },
          ],
        },
        items: { type: "array", items: { $ref: "#/$defs/brief" } },
      },
      anyOf: [
        { required: ["items"] },
        { required: ["pkg", "activity", "screen", "rotation", "ts", "hash", "root"] },
      ],
      additionalProperties: true,
    },
    annotations: annotations(true, false, true, true),
  },
  {
    name: "ax_find",
    title: "Find nodes",
    description: "Find tree nodes matching a selector.",
    inputSchema: {
      ...objectSchema({
        ...SELECTOR_PROPERTIES,
        clickable: BOOLEAN,
        editable: BOOLEAN,
        scrollable: BOOLEAN,
        all: BOOLEAN,
        brief: BOOLEAN,
      }),
      ...SELECTOR_REQUIRED,
    },
    outputSchema: {
      type: "object",
      $defs: { node: NODE_DEF, brief: BRIEF_SCHEMA },
      properties: {
        items: {
          type: "array",
          items: { anyOf: [{ $ref: "#/$defs/node" }, { $ref: "#/$defs/brief" }] },
        },
      },
      required: ["items"],
      additionalProperties: true,
    },
    annotations: annotations(true, false, true, true),
  },
  {
    name: "ax_analyze",
    title: "Analyze whole screen",
    description:
      "Search every node (including nested rows) for a word and report matches, ancestor hits, " +
      "selector candidates with uniqueness, and the recommended action target.",
    inputSchema: objectSchema({ query: STRING, depth: INTEGER, all: BOOLEAN }),
    outputSchema: ANALYZE_SCHEMA,
    annotations: annotations(true, false, true, true),
  },
  {
    name: "ax_do",
    title: "Deterministic executor",
    description:
      "Preferred action tool. Accepts a structured steps array (or a goal string on the CLI): " +
      "open/click/long/type/wait/swipe. It analyzes the full tree, scrolls within bounds, prefers " +
      "unique selectors, retries one alternate, verifies each action, and returns structured " +
      "warnings. Use dryRun=true to plan without acting.",
    inputSchema: objectSchema(
      {
        goal: STRING,
        steps: {
          type: "array",
          items: objectSchema({
            action: { type: "string", enum: ["open", "click", "long", "type", "wait", "swipe"] },
            app: STRING,
            target: STRING,
            text: STRING,
            direction: { type: "string", enum: ["up", "down", "left", "right"] },
          }),
        },
        dryRun: BOOLEAN,
        maxScroll: INTEGER,
        maxActions: INTEGER,
        timeoutMs: INTEGER,
        keep: BOOLEAN,
        lock: BOOLEAN,
      }),
    outputSchema: DO_SCHEMA,
    annotations: annotations(false, true, false, true),
  },
  {
    name: "ax_click",
    title: "Click",
    description: "Click a keyed node, coordinates, or the first selector match.",
    inputSchema: objectSchema({
      ...SELECTOR_PROPERTIES,
      key: STRING,
      xy: XY,
      long: BOOLEAN,
      timeoutMs: INTEGER,
    }),
    outputSchema: CLICK_SCHEMA,
    annotations: annotations(false, true, false, true),
  },
  {
    name: "ax_type",
    title: "Type text",
    description: "Type text into a keyed, matched, or focused editor.",
    inputSchema: objectSchema(
      { ...SELECTOR_PROPERTIES, key: STRING, text: STRING, clear: BOOLEAN },
      ["text"],
    ),
    outputSchema: {
      type: "object",
      properties: { ok: BOOLEAN, action: STRING, key: STRING, text: STRING, ms: INTEGER },
      required: ["ok", "action", "text", "ms"],
      additionalProperties: true,
    },
    annotations: annotations(false, true, false, true),
  },
  {
    name: "ax_swipe",
    title: "Swipe",
    description: "Swipe between two points.",
    inputSchema: objectSchema(
      { x1: { type: "number" }, y1: { type: "number" }, x2: { type: "number" }, y2: { type: "number" }, ms: INTEGER },
      ["x1", "y1", "x2", "y2"],
    ),
    outputSchema: {
      type: "object",
      properties: { ok: BOOLEAN, action: STRING, ms: INTEGER },
      required: ["ok", "action", "ms"],
      additionalProperties: true,
    },
    annotations: annotations(false, true, false, true),
  },
  {
    name: "ax_key",
    title: "Press system key",
    description: "Press a system key.",
    inputSchema: objectSchema({ name: { type: "string", enum: KEY_NAMES } }, ["name"]),
    outputSchema: {
      type: "object",
      properties: { ok: BOOLEAN, action: STRING, name: STRING },
      required: ["ok", "action", "name"],
      additionalProperties: false,
    },
    annotations: annotations(false, true, false, true),
  },
  {
    name: "ax_launch",
    title: "Launch app",
    description: "Launch an app by package or label and wait for its window.",
    inputSchema: objectSchema({ app: STRING, timeoutMs: INTEGER }, ["app"]),
    outputSchema: {
      type: "object",
      properties: { ok: BOOLEAN, action: STRING, pkg: STRING, ms: INTEGER },
      required: ["ok", "action", "pkg", "ms"],
      additionalProperties: true,
    },
    annotations: annotations(false, false, false, true),
  },
  {
    name: "ax_wait",
    title: "Wait for selector",
    description: "Wait for a selector to appear, or to disappear with gone=true.",
    inputSchema: objectSchema({
      ...SELECTOR_PROPERTIES,
      clickable: BOOLEAN,
      editable: BOOLEAN,
      gone: BOOLEAN,
      timeoutMs: INTEGER,
      intervalMs: INTEGER,
    }),
    outputSchema: {
      type: "object",
      properties: { found: BOOLEAN, ms: INTEGER, node: BRIEF_SCHEMA },
      required: ["found", "ms"],
      additionalProperties: true,
    },
    annotations: annotations(true, false, true, true),
  },
  {
    name: "ax_screenshot",
    title: "Screenshot",
    description:
      "Capture a PNG screenshot. The image is returned as MCP image content (base64); pass path to also save it.",
    inputSchema: objectSchema({ path: STRING, scale: { type: "number", exclusiveMinimum: 0, maximum: 1 } }),
    outputSchema: {
      type: "object",
      properties: { bytes: INTEGER, path: STRING },
      required: ["bytes"],
      additionalProperties: false,
    },
    annotations: annotations(false, true, true, true),
  },
  {
    name: "ax_apps",
    title: "List apps",
    description: "List launchable packages.",
    inputSchema: objectSchema({}),
    outputSchema: {
      type: "object",
      properties: {
        items: {
          type: "array",
          items: {
            type: "object",
            properties: { pkg: STRING, label: STRING },
            required: ["pkg"],
            additionalProperties: true,
          },
        },
      },
      required: ["items"],
      additionalProperties: true,
    },
    annotations: annotations(true, false, true, true),
  },
  {
    name: "ax_status",
    title: "Bridge status",
    description: "Report bridge and accessibility service health.",
    inputSchema: objectSchema({}),
    outputSchema: {
      type: "object",
      properties: {
        ok: BOOLEAN,
        version: STRING,
        uptimeMs: INTEGER,
        service: objectSchema({ connected: BOOLEAN, ready: BOOLEAN }, ["connected", "ready"]),
        package: STRING,
        device: objectSchema({ sdk: INTEGER, model: STRING }),
      },
      required: ["ok", "service"],
      additionalProperties: true,
    },
    annotations: annotations(true, false, true, false),
  },
  {
    name: "ax_off",
    title: "Stop bridge",
    description:
      "The stop switch: shut the bridge down, close the loopback port, and turn the accessibility service off. Idempotent; use it whenever automation must end.",
    inputSchema: objectSchema({}),
    outputSchema: {
      type: "object",
      properties: { off: BOOLEAN },
      required: ["off"],
      additionalProperties: false,
    },
    annotations: annotations(false, true, true, false),
  },
  {
    name: "ax_lock",
    title: "Lock input",
    description:
      "Block user touches with a full-screen overlay and switch the ongoing notification to " +
      "locked. Use it only when the user asked to block input; always unlock when the run ends. " +
      "The overlay auto-expires, has an Unlock button, and the notification carries an Unlock " +
      "action; hardware Back/Home still work.",
    inputSchema: objectSchema(
      { on: BOOLEAN, message: STRING, timeoutMs: INTEGER },
      ["on"],
    ),
    outputSchema: LOCK_SCHEMA,
    annotations: annotations(false, true, true, false),
  },
  {
    name: "ax_idle",
    title: "Wait for idle",
    description:
      "Wait until the active screen hash and the event stream have both been quiet; returns the settled hash.",
    inputSchema: objectSchema({ timeoutMs: INTEGER, quietMs: INTEGER }),
    outputSchema: IDLE_SCHEMA,
    annotations: annotations(true, false, true, false),
  },
  {
    name: "ax_act",
    title: "Verified action",
    description:
      "Perform one device-verified action on a key, sid, or selector match; optional verify checks confirm the outcome.",
    inputSchema: objectSchema(
      {
        action: { type: "string", enum: ACT_ACTIONS },
        key: STRING,
        sid: STRING,
        ...SELECTOR_PROPERTIES,
        direction: { type: "string", enum: DIRECTIONS },
        checked: BOOLEAN,
        verifyGone: STRING,
        verifyText: STRING,
        verifyPkg: STRING,
        timeoutMs: INTEGER,
        idem: STRING,
      },
      ["action"],
    ),
    outputSchema: ACT_SCHEMA,
    annotations: annotations(false, true, false, true),
  },
  {
    name: "ax_windows",
    title: "Accessibility windows",
    description: "List accessibility windows and the active window id.",
    inputSchema: objectSchema({}),
    outputSchema: WINDOWS_SCHEMA,
    annotations: annotations(true, false, true, false),
  },
];

function strArg(args: Record<string, unknown>, name: string): string | undefined {
  const value = args[name];
  return typeof value === "string" ? value : undefined;
}

function boolArg(args: Record<string, unknown>, name: string): boolean | undefined {
  const value = args[name];
  return typeof value === "boolean" ? value : undefined;
}

function intArg(args: Record<string, unknown>, name: string): number | undefined {
  const value = args[name];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new OpError("bad_request", `${name} must be a non-negative integer`);
  }
  return value;
}

const MAX_TIMEOUT_MS = 600_000;
const MAX_DEPTH = 1000;
const MAX_NODES = 1_000_000;

function boundedArg(args: Record<string, unknown>, name: string, max: number): number | undefined {
  const value = intArg(args, name);
  if (value !== undefined && value > max) {
    throw new OpError("bad_request", `${name} must be <= ${max}`);
  }
  return value;
}

function timeoutArg(args: Record<string, unknown>, name: string): number | undefined {
  return boundedArg(args, name, MAX_TIMEOUT_MS);
}

function numArg(args: Record<string, unknown>, name: string): number {
  const value = args[name];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new OpError("bad_request", `${name} must be a number`);
  }
  return value;
}

/** Builds one AND-group from whichever selector fields the caller supplied. */
function selectorFromArgs(args: Record<string, unknown>): Selector {
  const cond: Condition = {};
  const text = strArg(args, "text");
  if (text !== undefined) cond.text = text;
  const desc = strArg(args, "desc");
  if (desc !== undefined) cond.desc = desc;
  const id = strArg(args, "id");
  if (id !== undefined) cond.id = id;
  const cls = strArg(args, "cls");
  if (cls !== undefined) cond.cls = cls;
  const clickable = boolArg(args, "clickable");
  if (clickable !== undefined) cond.clickable = clickable;
  const editable = boolArg(args, "editable");
  if (editable !== undefined) cond.editable = editable;
  const scrollable = boolArg(args, "scrollable");
  if (scrollable !== undefined) cond.scrollable = scrollable;
  return Object.keys(cond).length > 0 ? [cond] : [];
}

interface ToolOutcome {
  value: unknown;
  /** Overrides the default text-only content, e.g. screenshots. */
  content?: ContentItem[];
}

function outcome(value: unknown): ToolOutcome {
  return { value };
}

async function callTool(
  client: BridgeClient,
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<ToolOutcome> {
  switch (name) {
    case "ax_analyze": {
      const query = strArg(args, "query");
      if (query !== undefined && query.trim() === "") {
        throw new OpError("bad_request", "query must not be empty");
      }
      const tree = await dumpTree(client, {
        depth: boundedArg(args, "depth", MAX_DEPTH),
        visibleOnly: false,
      });
      return outcome(analyzeTree(tree, { query }));
    }
    case "ax_do": {
      const goal = strArg(args, "goal");
      const steps = args.steps;
      if (goal === undefined && steps === undefined) {
        throw new OpError("bad_request", "ax_do needs goal or steps");
      }
      if (goal !== undefined && steps !== undefined) {
        throw new OpError("bad_request", "use either goal or steps, not both");
      }
      if (goal !== undefined && goal.trim() === "") {
        throw new OpError("bad_request", "goal must not be empty");
      }
      const dryRun = boolArg(args, "dryRun") === true;
      const run = (): Promise<DoResult> => runDo(client, {
        ...(goal === undefined ? {} : { goal }),
        ...(steps === undefined ? {} : { steps }),
        dryRun,
        maxScroll: intArg(args, "maxScroll"),
        maxActions: intArg(args, "maxActions"),
        timeoutMs: timeoutArg(args, "timeoutMs"),
        keep: boolArg(args, "keep") === true,
      });
      let result: DoResult;
      try {
        result = boolArg(args, "lock") === true && !dryRun
          ? await withLock(client, { signals: false }, run)
          : await run();
      } catch (err) {
        if (err instanceof UsageError) throw new OpError("bad_request", err.message);
        throw err;
      }
      if (!result.ok) {
        const message = (result.errors ?? []).join("; ") || summarizeDo(result);
        const code = result.exitCode === 4
          ? "timeout"
          : result.exitCode === 2
            ? "bad_request"
            : result.exitCode === 3
              ? "unreachable"
              : result.exitCode === 5
                ? "assertion"
                : "not_found";
        throw new OpError(code, message);
      }
      const value = {
        ...doPublic(result),
        ...(result.kept ? { flowPath: result.tempPath } : {}),
      };
      return { value, content: [{ type: "text", text: summarizeDo(result) }] };
    }
    case "ax_screen": {
      const tree = await dumpTree(client);
      return outcome(buildScreen(tree, { all: boolArg(args, "all"), max: boundedArg(args, "max", MAX_NODES) }));
    }
    case "ax_tree": {
      const all = boolArg(args, "all") === true;
      const tree = await dumpTree(client, { depth: boundedArg(args, "depth", MAX_DEPTH), visibleOnly: !all });
      return outcome(
        boolArg(args, "brief") === true ? buildScreen(tree, { all: true, max: MAX_NODES }).nodes : tree,
      );
    }
    case "ax_find": {
      const selector = selectorFromArgs(args);
      if (selector.length === 0) throw new OpError("bad_request", "ax_find needs a selector field");
      const tree = await dumpTree(client);
      const entries = AxSelect.find(tree.root, selector, boolArg(args, "all") === true ? {} : { limit: 1 });
      return outcome(
        boolArg(args, "brief") === true
          ? entries.map((entry) => toBriefNode(entry.node))
          : entries.map((entry) => entry.node),
      );
    }
    case "ax_click": {
      const long = boolArg(args, "long") === true;
      const key = strArg(args, "key");
      const selector = selectorFromArgs(args);
      let xy: [number, number] | null = null;
      const rawXY = args.xy;
      if (rawXY !== undefined) {
        if (
          !Array.isArray(rawXY) ||
          rawXY.length !== 2 ||
          typeof rawXY[0] !== "number" ||
          !Number.isFinite(rawXY[0]) ||
          typeof rawXY[1] !== "number" ||
          !Number.isFinite(rawXY[1])
        ) {
          throw new OpError("bad_request", "xy must be [x,y]");
        }
        xy = [rawXY[0], rawXY[1]];
      }
      const modes = Number(key !== undefined) + Number(xy !== null) + Number(selector.length > 0);
      if (modes > 1) throw new OpError("bad_request", "use only one of key, xy, or selector fields");
      let result: ClickedResult;
      if (xy !== null) {
        result = await clickXY(client, xy[0], xy[1], { long });
      } else if (key !== undefined) {
        result = await clickKey(client, key, { long });
      } else if (selector.length > 0) {
        result = await clickSelector(client, selector, { long, timeoutMs: timeoutArg(args, "timeoutMs") });
      } else {
        throw new OpError("bad_request", "ax_click needs key, xy, or a selector field");
      }
      const clicked = result.clicked;
      if (!clicked) throw new OpError("bad_response", "click op returned a malformed value");
      return outcome({
        ok: true,
        action: "click",
        key: clicked.key,
        text: clicked.text,
        bounds: clicked.bounds,
        byCoord: clicked.byCoord,
        ms: result.ms,
      });
    }
    case "ax_type": {
      const text = strArg(args, "text");
      if (text === undefined) throw new OpError("bad_request", "text is required");
      // `text` is the payload here, not a selector field: match by key/desc/id/cls only.
      const selectorArgs: Record<string, unknown> = { ...args };
      delete selectorArgs.text;
      const selector = selectorFromArgs(selectorArgs);
      const key = strArg(args, "key");
      if (key !== undefined && selector.length > 0) {
        throw new OpError("bad_request", "use either a selector or key");
      }
      const result = await typeText(client, {
        selector: selector.length > 0 ? selector : undefined,
        key,
        text,
        clear: boolArg(args, "clear") === true,
      });
      const payload: Record<string, unknown> = { ok: true, action: "type", text, ms: result.ms };
      // TypedResult.key is string|null (focused paths may not report a key); keep the
      // output schema's optional string honest by omitting it.
      if (result.key !== null) payload.key = result.key;
      return outcome(payload);
    }
    case "ax_swipe": {
      const result = await swipe(
        client,
        numArg(args, "x1"),
        numArg(args, "y1"),
        numArg(args, "x2"),
        numArg(args, "y2"),
        boundedArg(args, "ms", MAX_TIMEOUT_MS) ?? 300,
      );
      return outcome({ ok: true, action: "swipe", ...result });
    }
    case "ax_key": {
      const raw = strArg(args, "name");
      const keyName = KEY_NAMES.find((candidate) => candidate === raw);
      if (!keyName) throw new OpError("bad_request", `name must be one of ${KEY_NAMES.join(", ")}`);
      const result = await pressKey(client, keyName);
      return outcome({ ok: true, action: "key", name: result.name });
    }
    case "ax_launch": {
      const app = strArg(args, "app");
      if (app === undefined) throw new OpError("bad_request", "app is required");
      const result = await launchApp(client, app, { timeoutMs: timeoutArg(args, "timeoutMs") });
      return outcome({ ok: true, action: "launch", pkg: result.pkg, ms: result.ms });
    }
    case "ax_wait": {
      const selector = selectorFromArgs(args);
      if (selector.length === 0) throw new OpError("bad_request", "ax_wait needs a selector field");
      const result = await waitForSelector(client, selector, {
        gone: boolArg(args, "gone") === true,
        timeoutMs: timeoutArg(args, "timeoutMs"),
        intervalMs: timeoutArg(args, "intervalMs"),
      });
      const payload: Record<string, unknown> = { found: result.found, ms: result.ms };
      if (result.node) payload.node = toBriefNode(result.node);
      return outcome(payload);
    }
    case "ax_screenshot": {
      const rawScale = args.scale;
      let scale: number | undefined;
      if (rawScale !== undefined) {
        if (typeof rawScale !== "number" || !Number.isFinite(rawScale) || rawScale <= 0 || rawScale > 1) {
          throw new OpError("bad_request", "scale must be a number in (0,1]");
        }
        scale = rawScale;
      }
      const res = await client.call("screenshot", scale === undefined ? {} : { scale }, 15000, { signal });
      checkResult(res);
      const raw = res.value;
      const png = raw && typeof raw === "object" ? (raw as Record<string, unknown>).png : undefined;
      if (typeof png !== "string") throw new OpError("bad_response", "screenshot op returned no PNG");
      if (png.length > 12 * 1024 * 1024) {
        throw new OpError("bad_response", "screenshot PNG exceeds the 12 MB limit");
      }
      const bytes = Buffer.from(png, "base64");
      if (
        bytes.length < 8 ||
        bytes[0] !== 0x89 ||
        bytes[1] !== 0x50 ||
        bytes[2] !== 0x4e ||
        bytes[3] !== 0x47
      ) {
        throw new OpError("bad_response", "screenshot payload is not a PNG");
      }
      const path = strArg(args, "path");
      if (path !== undefined) writeFileSync(path, bytes);
      const value: Record<string, unknown> = { bytes: bytes.length };
      if (path !== undefined) value.path = path;
      return {
        value,
        content: [
          { type: "image", data: bytes.toString("base64"), mimeType: "image/png" },
          { type: "text", text: JSON.stringify(value) },
        ],
      };
    }
    case "ax_apps": {
      const res = await client.call("apps", {}, 15000, { signal });
      checkResult(res);
      return outcome(appsFromValue(res.value));
    }
    case "ax_status": {
      const health = await client.health();
      return outcome({
        ok: health.ok,
        version: health.version,
        overlay: typeof health.overlay === "boolean" ? health.overlay : null,
        foreground: typeof health.foreground === "boolean" ? health.foreground : null,
        uptimeMs: health.uptimeMs,
        service: { connected: health.agent.connected, ready: health.agent.ready },
        package: health.agent.pkg,
        device: { sdk: health.agent.sdk, model: health.agent.model },
      });
    }
    case "ax_off": {
      try {
        await disableBridge(client);
      } catch (err) {
        // Already unreachable means already off; a timeout proves nothing.
        if (
          !(err instanceof BridgeError) ||
          err.code !== "unreachable" ||
          /timed? ?out|timeout|abort/i.test(err.message)
        ) {
          throw err;
        }
      }
      return outcome({ off: true });
    }
    case "ax_lock": {
      const on = boolArg(args, "on");
      if (on === undefined) throw new OpError("bad_request", "on is required");
      const timeoutMs = boundedArg(args, "timeoutMs", 600_000);
      if (timeoutMs !== undefined && timeoutMs < 1) {
        throw new OpError("bad_request", "timeoutMs must be in 1..600000");
      }
      const state = await inputLock(client, {
        on,
        ...(strArg(args, "message") === undefined ? {} : { message: strArg(args, "message") }),
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      });
      return outcome(state);
    }
    case "ax_idle": {
      const timeoutMs = timeoutArg(args, "timeoutMs") ?? 2000;
      const quietMs = boundedArg(args, "quietMs", MAX_TIMEOUT_MS) ?? 300;
      // Direct call (ops.idle has no signal hook): cancellation aborts this request.
      const res = await client.call("idle", { timeoutMs, quietMs }, timeoutMs + 2000, { signal });
      checkResult(res);
      const value = res.value;
      if (!value || typeof value !== "object") throw new OpError("bad_response", "idle op returned no value");
      const rec = value as Record<string, unknown>;
      if (typeof rec.stable !== "boolean" || typeof rec.hash !== "string" || typeof rec.waitedMs !== "number") {
        throw new OpError("bad_response", "idle op returned a malformed value");
      }
      return outcome({ stable: rec.stable, hash: rec.hash, waitedMs: rec.waitedMs });
    }
    case "ax_act": {
      const rawAction = strArg(args, "action");
      const action = ACT_ACTIONS.find((candidate) => candidate === rawAction);
      if (!action) throw new OpError("bad_request", `action must be one of ${ACT_ACTIONS.join(", ")}`);
      const key = strArg(args, "key");
      const sid = strArg(args, "sid");
      const selector = selectorFromArgs(args);
      const modes =
        Number(key !== undefined) + Number(sid !== undefined) + Number(selector.length > 0);
      if (modes !== 1) {
        throw new OpError("bad_request", "ax_act needs exactly one of key, sid, or a selector field");
      }
      let actArgs: ActArgs;
      if (key !== undefined) {
        actArgs = { key, action };
      } else if (sid !== undefined) {
        actArgs = { sid, action };
      } else {
        actArgs = { action };
      }
      const rawDirection = strArg(args, "direction");
      if (rawDirection !== undefined) {
        const direction = DIRECTIONS.find((candidate) => candidate === rawDirection);
        if (!direction) {
          throw new OpError("bad_request", `direction must be one of ${DIRECTIONS.join(", ")}`);
        }
        actArgs.direction = direction;
      }
      const checked = boolArg(args, "checked");
      if (checked !== undefined) actArgs.checked = checked;
      const verifyGone = strArg(args, "verifyGone");
      const verifyText = strArg(args, "verifyText");
      const verifyPkg = strArg(args, "verifyPkg");
      const verifyTimeout = timeoutArg(args, "timeoutMs");
      if (
        verifyGone !== undefined ||
        verifyText !== undefined ||
        verifyPkg !== undefined ||
        verifyTimeout !== undefined
      ) {
        const verify: ActVerify = {};
        if (verifyGone !== undefined) verify.goneKey = verifyGone;
        if (verifyText !== undefined) verify.appearText = verifyText;
        if (verifyPkg !== undefined) verify.pkg = verifyPkg;
        if (verifyTimeout !== undefined) verify.timeoutMs = verifyTimeout;
        actArgs.verify = verify;
      }
      const idem = strArg(args, "idem");
      if (idem !== undefined) actArgs.idempotencyKey = idem;
      let result: ActResult;
      if (selector.length > 0) {
        // Mirror clickSelector: re-resolve and retry on a stale key within a bounded window.
        const deadline = Date.now() + 5000;
        for (;;) {
          const tree = await dumpTree(client);
          const entry = AxSelect.first(tree.root, selector);
          if (!entry) {
            if (Date.now() >= deadline) throw new OpError("not_found", "ax_act selector matched no node");
            await sleep(120);
            continue;
          }
          const node = entry.node;
          const expect: Expect = {
            text: node.text,
            id: node.id,
            cls: node.cls,
            bounds: node.bounds,
          };
          try {
            result = await act(client, { ...actArgs, key: node.key, expect });
            break;
          } catch (err) {
            if (
              err instanceof OpError &&
              (err.code === "stale_key" || err.code === "not_found") &&
              Date.now() < deadline
            ) {
              await sleep(120);
              continue;
            }
            throw err;
          }
        }
      } else {
        result = await act(client, actArgs);
      }
      return outcome({ ok: true, ...result });
    }
    case "ax_windows": {
      return outcome(await windows(client));
    }
    default:
      throw new OpError("unknown_tool", `unknown tool ${JSON.stringify(name)}`);
  }
}

interface JsonRpcError {
  code: number;
  message: string;
}

function errorResponse(id: unknown, error: JsonRpcError): Record<string, unknown> {
  return { jsonrpc: "2.0", id: id ?? null, error };
}

/** structuredContent must be a JSON object; arrays are wrapped as {items}. */
function structuredOf(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object") return undefined;
  if (Array.isArray(value)) return { items: value };
  return value as Record<string, unknown>;
}

async function handleRequest(
  client: BridgeClient,
  id: unknown,
  method: string,
  params: unknown,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        instructions: INSTRUCTIONS,
      },
    };
  }
  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }
  if (method === "tools/list") {
    return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
  }
  if (method === "tools/call") {
    const rec = params && typeof params === "object" ? (params as Record<string, unknown>) : {};
    const name = strArg(rec, "name");
    if (name === undefined) {
      return errorResponse(id, { code: -32602, message: "tools/call needs params.name" });
    }
    if (!TOOLS.some((tool) => tool.name === name)) {
      return errorResponse(id, { code: -32602, message: `unknown tool ${JSON.stringify(name)}` });
    }
    const rawArgs = rec.arguments;
    if (rawArgs !== undefined && (rawArgs === null || typeof rawArgs !== "object" || Array.isArray(rawArgs))) {
      return errorResponse(id, { code: -32602, message: "tools/call arguments must be an object" });
    }
    const args = rawArgs === undefined ? {} : (rawArgs as Record<string, unknown>);
    try {
      const result = await callTool(client, name, args, signal);
      const content: ContentItem[] =
        result.content ?? [{ type: "text", text: JSON.stringify(result.value) }];
      const response: Record<string, unknown> = {
        content,
        isError: false,
      };
      const structured = structuredOf(result.value);
      if (structured) response.structuredContent = structured;
      return { jsonrpc: "2.0", id, result: response };
    } catch (err) {
      const code = err instanceof OpError || err instanceof BridgeError ? err.code : "internal";
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(`ax mcp: ${name} failed: ${code}: ${message}\n`);
      const errorValue = { ok: false, code, error: message };
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(errorValue) }],
          isError: true,
        },
      };
    }
  }
  return errorResponse(id, { code: -32601, message: `method not found: ${JSON.stringify(method)}` });
}

function hasId(rec: Record<string, unknown>): boolean {
  return Object.prototype.hasOwnProperty.call(rec, "id");
}

async function handleMessage(
  client: BridgeClient,
  message: unknown,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | null> {
  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return errorResponse(null, { code: -32600, message: "invalid request" });
  }
  const request = message as Record<string, unknown>;
  const method = strArg(request, "method");
  if (method === undefined) {
    if (hasId(request)) return errorResponse(request.id, { code: -32600, message: "invalid request" });
    return null;
  }
  if (!hasId(request)) {
    // Notifications (notifications/initialized, notifications/cancelled) are acked by silence.
    return null;
  }
  return handleRequest(client, request.id, method, request.params, signal);
}

interface Inflight {
  controller: AbortController;
  cancelled: boolean;
}

function isCancelNotification(message: unknown): boolean {
  if (!message || typeof message !== "object" || Array.isArray(message)) return false;
  const rec = message as Record<string, unknown>;
  return rec.method === "notifications/cancelled" && !hasId(rec);
}

function isToolCall(message: unknown): boolean {
  if (!message || typeof message !== "object" || Array.isArray(message)) return false;
  const rec = message as Record<string, unknown>;
  return rec.method === "tools/call" && hasId(rec);
}

function cancelId(message: unknown): unknown {
  const rec = message as Record<string, unknown>;
  const params = rec.params;
  if (!params || typeof params !== "object") return undefined;
  return (params as Record<string, unknown>).requestId;
}

function requestKey(id: unknown): unknown {
  return id !== null && typeof id === "object" ? JSON.stringify(id) : id;
}

/** Serves JSON-RPC until stdin closes, then resolves. */
export function runMcp(): Promise<void> {
  const client = clientFromEnv();
  const { promise, resolve } = Promise.withResolvers<void>();
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const inflight = new Map<unknown, Inflight>();
  let chain: Promise<void> = Promise.resolve();

  const enqueue = (step: () => Promise<void>): void => {
    chain = chain.then(step).catch((err) => {
      const text = err instanceof Error ? err.message : String(err);
      process.stderr.write(`ax mcp: queue step failed: ${text}\n`);
    });
  };

  const writeLine = async (response: Record<string, unknown>): Promise<void> => {
    if (!process.stdout.write(JSON.stringify(response) + "\n")) {
      await once(process.stdout, "drain");
    }
  };

  const execute = async (
    message: unknown,
    entry: Inflight | null,
  ): Promise<void> => {
    const rec = message as Record<string, unknown>;
    const key = requestKey(rec.id);
    try {
      if (entry?.cancelled) return; // cancelled before it started: no response at all
      const response = await handleMessage(client, message, entry?.controller.signal);
      if (!response) return;
      if (entry?.cancelled) return; // cancelled mid-flight: suppress the JSON-RPC response
      await writeLine(response);
    } catch (err) {
      // Keep the serial queue alive even if writing or dispatch fails unexpectedly.
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(`ax mcp: request failed: ${message}\n`);
    } finally {
      if (entry && inflight.get(key) === entry) inflight.delete(key);
    }
  };

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message: unknown;
    try {
      message = JSON.parse(trimmed);
    } catch {
      enqueue(async () => {
        await writeLine(errorResponse(null, { code: -32700, message: "parse error" }));
      });
      return;
    }
    // Cancellation is handled on arrival, not behind the serial queue.
    if (isCancelNotification(message)) {
      const entry = inflight.get(requestKey(cancelId(message)));
      if (entry) {
        entry.cancelled = true;
        entry.controller.abort();
      }
      return;
    }
    if (isToolCall(message)) {
      const entry: Inflight = { controller: new AbortController(), cancelled: false };
      inflight.set(requestKey((message as Record<string, unknown>).id), entry);
      enqueue(() => execute(message, entry));
      return;
    }
    enqueue(() => execute(message, null));
  });

  rl.on("close", () => {
    chain.then(resolve, resolve);
  });
  return promise;
}
