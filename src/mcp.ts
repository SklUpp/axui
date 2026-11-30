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
  dumpTree,
  launchApp,
  pressKey,
  screenshot,
  swipe,
  typeText,
  waitForSelector,
  windows,
  type ClickedResult,
} from "./ops.ts";
import { AxSelect } from "./select.ts";
import { buildScreen, toBriefNode } from "./screen.ts";
import type {
  ActAction,
  ActArgs,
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
  "axui drives a real Android device. Start with ax_screen for a compact keyed map of the " +
  "screen, then act with ax_act (key or selector) and check `verified`. Call ax_idle before " +
  "acting on a settling screen and after navigation. Every result is JSON: success payloads " +
  "or {ok:false,code,error} on failure. Actions change real device state; ask the user before " +
  "destructive or irreversible steps (purchases, deletion, sending messages).";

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

const SELECTOR_PROPERTIES = {
  text: STRING,
  desc: STRING,
  id: STRING,
  cls: STRING,
} as const;

const SELECTOR_REQUIRED = {
  anyOf: ["text", "desc", "id", "cls", "clickable", "editable", "scrollable"].map((name) => ({ required: [name] })),
};

const TOOLS: ToolDef[] = [
  {
    name: "ax_screen",
    title: "Screen map",
    description: "Compact map of interactive nodes: key, class, label, bounds, state.",
    inputSchema: objectSchema({ all: BOOLEAN, max: INTEGER }),
  },
  {
    name: "ax_tree",
    title: "Accessibility tree",
    description: "Dump the accessibility tree; brief=true returns flat BriefNode entries.",
    inputSchema: objectSchema({ depth: INTEGER, all: BOOLEAN, brief: BOOLEAN }),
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
  },
  {
    name: "ax_type",
    title: "Type text",
    description: "Type text into a keyed, matched, or focused editor.",
    inputSchema: objectSchema(
      { ...SELECTOR_PROPERTIES, key: STRING, text: STRING, clear: BOOLEAN },
      ["text"],
    ),
  },
  {
    name: "ax_swipe",
    title: "Swipe",
    description: "Swipe between two points.",
    inputSchema: objectSchema(
      { x1: { type: "number" }, y1: { type: "number" }, x2: { type: "number" }, y2: { type: "number" }, ms: INTEGER },
      ["x1", "y1", "x2", "y2"],
    ),
  },
  {
    name: "ax_key",
    title: "Press system key",
    description: "Press a system key.",
    inputSchema: objectSchema({ name: { type: "string", enum: KEY_NAMES } }, ["name"]),
  },
  {
    name: "ax_launch",
    title: "Launch app",
    description: "Launch an app by package or label and wait for its window.",
    inputSchema: objectSchema({ app: STRING, timeoutMs: INTEGER }, ["app"]),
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
  },
  {
    name: "ax_screenshot",
    description: "Capture a screenshot PNG and return its path and size.",
    inputSchema: objectSchema({ path: STRING }),
  },
  {
    name: "ax_apps",
    title: "List apps",
    description: "List launchable packages.",
    inputSchema: objectSchema({}),
  },
  {
    name: "ax_status",
    title: "Bridge status",
    description: "Report bridge and accessibility service health.",
    inputSchema: objectSchema({}),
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
    case "ax_screen": {
      const tree = await dumpTree(client);
      return buildScreen(tree, { all: boolArg(args, "all"), max: intArg(args, "max") });
    }
    case "ax_tree": {
      const all = boolArg(args, "all") === true;
      const tree = await dumpTree(client, { depth: intArg(args, "depth"), visibleOnly: !all });
      return boolArg(args, "brief") === true ? buildScreen(tree, { all: true, max: 1_000_000 }).nodes : tree;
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
          typeof rawXY[1] !== "number"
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
        result = await clickSelector(client, selector, { long, timeoutMs: intArg(args, "timeoutMs") });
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
      const selector = selectorFromArgs(args);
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
      return { ok: true, action: "type", key: result.key, text, ms: result.ms };
    }
    case "ax_swipe": {
      const result = await swipe(
        client,
        numArg(args, "x1"),
        numArg(args, "y1"),
        numArg(args, "x2"),
        numArg(args, "y2"),
        intArg(args, "ms") ?? 300,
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
      const result = await launchApp(client, app, { timeoutMs: intArg(args, "timeoutMs") });
      return outcome({ ok: true, action: "launch", pkg: result.pkg, ms: result.ms });
    }
    case "ax_wait": {
      const selector = selectorFromArgs(args);
      if (selector.length === 0) throw new OpError("bad_request", "ax_wait needs a selector field");
      const result = await waitForSelector(client, selector, {
        gone: boolArg(args, "gone") === true,
        timeoutMs: intArg(args, "timeoutMs"),
        intervalMs: intArg(args, "intervalMs"),
      });
      const payload: Record<string, unknown> = { found: result.found, ms: result.ms };
      if (result.node) payload.node = toBriefNode(result.node);
      return outcome(payload);
    }
    case "ax_screenshot": {
      const png = await screenshot(client);
      const bytes = Buffer.from(png.png, "base64");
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
        uptimeMs: health.uptimeMs,
        service: { connected: health.agent.connected, ready: health.agent.ready },
        package: health.agent.pkg,
        device: { sdk: health.agent.sdk, model: health.agent.model },
      });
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
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    chain = chain.then(async () => {
      const response = await handleLine(client, trimmed);
      if (!response) return;
      if (!process.stdout.write(JSON.stringify(response) + "\n")) {
        await once(process.stdout, "drain");
      }
    });
  });

  rl.on("close", () => {
    chain.then(resolve, resolve);
  });
  return promise;
}
