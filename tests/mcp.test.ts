import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PKG, SETTINGS, URI_PKG, buildTree, createFakeState, startFakeBridge, type FakeBridge, type FakeState } from "./fake-device.ts";
import { mcpCandidateViews, sanitizeDeviceText } from "../src/mcp.ts";
import { BridgeClient } from "../src/client.ts";
import { runDo } from "../src/do.ts";
import { graphScreenIdOf, recordScreen, saveGraph, screenFingerprint } from "../src/graph.ts";
import type { GraphFile } from "../src/types.ts";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const PACKAGE_VERSION = (JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8")) as { version: string }).version;
const BASE_ENV = process.env as Record<string, string | undefined>;

function envFor(
  bridge: FakeBridge,
  extra: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  return {
    ...BASE_ENV,
    AX_URL: bridge.url,
    AX_TOKEN: bridge.token,
    AX_CONFIG_DIR: mkdtempSync(join(tmpdir(), "axui-mcp-")),
    ...extra,
  };
}

function obj(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("expected an object");
  return value as Record<string, unknown>;
}

function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error("expected an array");
  return value;
}

function lineReader(stream: ReadableStream<Uint8Array>): () => Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  return async () => {
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        return line;
      }
      const { done, value } = await reader.read();
      if (done) throw new Error(`mcp stdout closed; buffered: ${JSON.stringify(buffer)}`);
      buffer += decoder.decode(value, { stream: true });
    }
  };
}

const bridges: FakeBridge[] = [];
const proxies: { stop(): void }[] = [];
interface SpawnedProcess {
  kill(): void;
}
const procs: SpawnedProcess[] = [];

async function bridge(opts: Parameters<typeof startFakeBridge>[0] = {}): Promise<FakeBridge> {
  const fake = startFakeBridge(opts);
  bridges.push(fake);
  // Real loopback socket: poll until the OS accepts, deterministic timers cannot.
  const deadline = Date.now() + 2000;
  for (;;) {
    try {
      const res = await fetch(fake.url + "/health", { headers: { "x-ax-token": fake.token } });
      if (res.ok) return fake;
    } catch {
      // not bound yet
    }
    if (Date.now() >= deadline) throw new Error(`fake bridge at ${fake.url} did not start`);
    await Bun.sleep(10);
  }
}

afterEach(() => {
  for (const proc of procs.splice(0)) proc.kill();
  for (const proxy of proxies.splice(0)) proxy.stop();
  for (const fake of bridges.splice(0)) fake.stop();
});

interface McpSession {
  send(message: unknown): Promise<void>;
  request(id: number, method: string, params?: unknown): Promise<Record<string, unknown>>;
  callTool(id: number, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>>;
  end(): Promise<number>;
}

/** Minimal JSON-RPC driver for focused tests; responses arrive in request order. */
function startMcp(
  fake: FakeBridge,
  extraEnv: Record<string, string | undefined> = {},
): McpSession {
  const proc = Bun.spawn([process.execPath, CLI, "mcp"], {
    env: envFor(fake, extraEnv),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  procs.push(proc);
  const nextLine = lineReader(proc.stdout);
  const send = async (message: unknown): Promise<void> => {
    proc.stdin.write(JSON.stringify(message) + "\n");
    await proc.stdin.flush();
  };
  const request = async (
    id: number,
    method: string,
    params?: unknown,
  ): Promise<Record<string, unknown>> => {
    await send({ jsonrpc: "2.0", id, method, params });
    return obj(JSON.parse(await nextLine()));
  };
  const callTool = async (
    id: number,
    name: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const response = await request(id, "tools/call", { name, arguments: args });
    return obj(response.result);
  };
  return {
    send,
    request,
    callTool,
    async end(): Promise<number> {
      proc.stdin.end();
      return proc.exited;
    },
  };
}

async function initialized(
  fake: FakeBridge,
  extraEnv: Record<string, string | undefined> = {},
): Promise<McpSession> {
  const session = startMcp(fake, extraEnv);
  await session.request(1, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "0" },
  });
  await session.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  return session;
}

function errorBody(result: Record<string, unknown>): Record<string, unknown> {
  return obj(JSON.parse(String(obj(list(result.content)[0]).text)));
}

/** Two-screen graph with one verified edge: screen-a -> screen-b. */
function graphFixture(device: string, pkg: string): GraphFile {
  const now = Date.now();
  return {
    schema: 1,
    device,
    pkg,
    appVersion: ":",
    updatedAt: now,
    screens: [
      {
        id: "screen-a",
        fingerprint: "fp-a",
        pkg,
        activity: "com.example.app.Main",
        windowType: 0,
        labels: [],
        nodes: [],
        seen: 1,
        lastSeen: now,
      },
      {
        id: "screen-b",
        fingerprint: "fp-b",
        pkg,
        activity: "com.example.app.Main",
        windowType: 0,
        labels: ["Advanced Wi-Fi"],
        nodes: [],
        seen: 1,
        lastSeen: now,
      },
    ],
    edges: [
      {
        from: "screen-a",
        to: "screen-b",
        action: { kind: "click", gid: "abc123" },
        seen: 1,
        ok: 1,
        lastSeen: now,
      },
    ],
  };
}

function jsonTypeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function resolveSchemaRef(ref: string, root: Record<string, unknown>): Record<string, unknown> | null {
  const prefix = "#/$defs/";
  if (!ref.startsWith(prefix)) return null;
  const defs = root.$defs;
  if (!defs || typeof defs !== "object" || Array.isArray(defs)) return null;
  const def = (defs as Record<string, unknown>)[ref.slice(prefix.length)];
  if (!def || typeof def !== "object" || Array.isArray(def)) return null;
  return def as Record<string, unknown>;
}

/** Hand-rolled validator for the JSON Schema subset used by outputSchema. */
function validateAgainst(
  value: unknown,
  rawSchema: unknown,
  root: Record<string, unknown>,
): string | null {
  const schema = obj(rawSchema);
  const ref = schema.$ref;
  if (typeof ref === "string") {
    const target = resolveSchemaRef(ref, root);
    return target ? validateAgainst(value, target, root) : `unresolved ref ${ref}`;
  }
  const branches = schema.anyOf;
  if (Array.isArray(branches)) {
    let matched = false;
    const errors: string[] = [];
    for (const branch of branches) {
      const error = validateAgainst(value, branch, root);
      if (error === null) {
        matched = true;
        break;
      }
      errors.push(error);
    }
    if (!matched) return `anyOf: ${errors.join(" | ")}`;
  }
  const type = schema.type;
  if (typeof type === "string") {
    const actual = jsonTypeOf(value);
    const matches = type === "number" ? actual === "number" || actual === "integer" : actual === type;
    if (!matches) return `expected ${type}, got ${actual}`;
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec);
    const required = schema.required;
    if (Array.isArray(required)) {
      for (const name of required) if (!(name in rec)) return `missing ${String(name)}`;
    }
    if (typeof schema.maxProperties === "number" && keys.length > schema.maxProperties) {
      return "too many properties";
    }
    const props = schema.properties;
    if (props && typeof props === "object" && !Array.isArray(props)) {
      const map = props as Record<string, unknown>;
      for (const key of keys) {
        const prop = map[key];
        if (prop !== undefined) {
          const error = validateAgainst(rec[key], prop, root);
          if (error !== null) return `${key}: ${error}`;
        } else if (schema.additionalProperties === false) {
          return `unexpected ${key}`;
        }
      }
    }
  }
  if (Array.isArray(value) && schema.items !== undefined) {
    for (let i = 0; i < value.length; i++) {
      const error = validateAgainst(value[i], schema.items, root);
      if (error !== null) return `[${i}]: ${error}`;
    }
  }
  return null;
}

describe("ax mcp server", () => {
  test("handshake, the 8 unified tools, and each tool's structured result", async () => {
    const fake = await bridge();
    const proc = Bun.spawn([process.execPath, CLI, "mcp"], {
      env: envFor(fake),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    procs.push(proc);
    const rawNextLine = lineReader(proc.stdout);
    const seenStdout: Record<string, unknown>[] = [];
    const schemas = new Map<string, Record<string, unknown>>();
    const nextLine = async (): Promise<string> => {
      const line = await rawNextLine();
      const parsed = obj(JSON.parse(line)); // every stdout line must be valid JSON
      seenStdout.push(parsed);
      return line;
    };

    const send = async (message: unknown): Promise<void> => {
      proc.stdin.write(JSON.stringify(message) + "\n");
      await proc.stdin.flush();
    };
    const sendRaw = async (text: string): Promise<void> => {
      proc.stdin.write(text);
      await proc.stdin.flush();
    };
    const request = async (id: number, method: string, params?: unknown): Promise<Record<string, unknown>> => {
      await send({ jsonrpc: "2.0", id, method, params });
      const line = await nextLine();
      const response = obj(JSON.parse(line));
      expect(response.jsonrpc).toBe("2.0");
      expect(response.id).toBe(id);
      return response;
    };
    const callToolResult = async (
      id: number,
      name: string,
      args: Record<string, unknown>,
    ): Promise<Record<string, unknown>> => {
      const response = await request(id, "tools/call", { name, arguments: args });
      const result = obj(response.result);
      if (result.isError === true) throw new Error(String(obj(list(result.content)[0]).text));
      expect(result.isError).toBe(false);
      const schema = schemas.get(name);
      expect(schema).toBeDefined();
      expect(result.structuredContent).toBeDefined();
      if (schema && result.structuredContent !== undefined) {
        expect(validateAgainst(result.structuredContent, schema, schema)).toBeNull();
      }
      return result;
    };
    const failureResult = async (
      id: number,
      name: string,
      args: Record<string, unknown>,
    ): Promise<Record<string, unknown>> => {
      const response = await request(id, "tools/call", { name, arguments: args });
      const result = obj(response.result);
      expect(result.isError).toBe(true);
      const structured = obj(result.structuredContent);
      expect(structured.ok).toBe(false);
      const schema = schemas.get(name);
      if (schema) expect(validateAgainst(structured, schema, schema)).toBeNull();
      return result;
    };
    const toolError = async (
      id: number,
      name: string,
      args: Record<string, unknown>,
    ): Promise<Record<string, unknown>> => {
      const response = await request(id, "tools/call", { name, arguments: args });
      const result = obj(response.result);
      expect(result.isError).toBe(true);
      const text = obj(list(result.content)[0]).text;
      if (typeof text !== "string") throw new Error("tool error content is not text");
      const body = obj(JSON.parse(text));
      expect(body.ok).toBe(false);
      expect(result.structuredContent).toBeUndefined();
      return body;
    };

    const init = await request(1, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "0" },
    });
    const initResult = obj(init.result);
    expect(initResult.protocolVersion).toBe("2025-06-18");
    expect(initResult.capabilities).toEqual({ tools: { listChanged: false } });
    const instructions = String(initResult.instructions);
    expect(instructions).toContain("ax_inspect");
    expect(instructions).toContain("ax_auto");
    expect(instructions).toContain("ax_act");
    expect(instructions).toContain("ax_screenshot");
    expect(instructions).toContain("ax_service");
    const serverInfo = obj(initResult.serverInfo);
    expect(serverInfo.name).toBe("axui");
    expect(serverInfo.version).toBe(PACKAGE_VERSION);

    // notifications/initialized produces no response; a following ping does.
    await send({ jsonrpc: "2.0", method: "notifications/initialized" });
    const ping = await request(2, "ping");
    expect(ping.result).toEqual({});

    const tools = await request(3, "tools/list");
    const toolDefs = list(obj(tools.result).tools).map(obj);
    const names = toolDefs.map((tool) => String(tool.name));
    expect(names).toHaveLength(8);
    expect(new Set(names).size).toBe(8);
    expect([...names].sort()).toEqual(
      ["ax_act", "ax_app", "ax_auto", "ax_flow", "ax_graph_path", "ax_inspect", "ax_screenshot", "ax_service"],
    );
    for (const tool of toolDefs) {
      expect(typeof tool.title).toBe("string");
      expect((tool.title as string).length).toBeGreaterThan(0);
      const ann = obj(tool.annotations);
      expect(typeof ann.readOnlyHint).toBe("boolean");
      expect(typeof ann.destructiveHint).toBe("boolean");
      expect(typeof ann.idempotentHint).toBe("boolean");
      expect(typeof ann.openWorldHint).toBe("boolean");
      expect(obj(tool.outputSchema).type).toBe("object");
      schemas.set(String(tool.name), obj(tool.outputSchema));
    }
    const byName = new Map(toolDefs.map((tool) => [String(tool.name), tool]));
    const actInput = obj(obj(byName.get("ax_act")?.inputSchema).properties);
    expect(actInput.xy).toBeUndefined();
    expect(actInput.confirm).toBeDefined();
    expect(actInput.maxScrolls).toBeDefined();
    expect(list(obj(actInput.action).enum)).toContain("scrollUntil");
    expect(obj(obj(byName.get("ax_inspect")?.inputSchema).properties).since).toBeDefined();
    expect(obj(byName.get("ax_inspect")?.annotations).readOnlyHint).toBe(true);
    expect(obj(byName.get("ax_screenshot")?.annotations).readOnlyHint).toBe(true);
    expect(obj(byName.get("ax_screenshot")?.annotations).destructiveHint).toBe(false);
    expect(obj(byName.get("ax_act")?.annotations).destructiveHint).toBe(true);
    expect(obj(byName.get("ax_act")?.annotations).idempotentHint).toBe(false);
    expect(obj(byName.get("ax_auto")?.annotations).destructiveHint).toBe(true);
    expect(obj(byName.get("ax_app")?.annotations).readOnlyHint).toBe(false);
    expect(obj(byName.get("ax_service")?.annotations)).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });

    // --- observe -----------------------------------------------------------
    const observed = obj((await callToolResult(4, "ax_inspect", {})).structuredContent);
    expect(observed.pkg).toBe(PKG);
    expect(observed.stable).toBe(true);
    expect(typeof observed.hash).toBe("string");
    const nodes = list(observed.nodes).map(obj);
    expect(nodes.length).toBeGreaterThan(0);
    const login = nodes.find((node) => node.key === "0.3");
    expect(login?.label).toBe("Login");
    expect(login?.role).toBe("button");
    const username = nodes.find((node) => node.key === "0.1");
    expect(username?.role).toBe("edit");
    expect(String(login?.sid)).toHaveLength(12);
    expect(list(login?.flags)).toContain("clickable");
    expect(String(observed.screenId)).toHaveLength(12);
    expect(typeof login?.offscreen).toBe("boolean");
    expect(observed.total).toBeGreaterThanOrEqual(nodes.length);
    expect(observed.truncated).toBe(false);

    const queried = obj((await callToolResult(5, "ax_inspect", { query: "Login" })).structuredContent);
    const matches = list(queried.matches).map(obj);
    expect(matches.length).toBeGreaterThan(0);
    expect(matches[0]?.actionHint).toBeDefined();
    expect(Array.isArray(matches[0]?.recommended) || matches[0]?.recommended === null).toBe(true);

    const capped = obj((await callToolResult(6, "ax_inspect", { max: 1 })).structuredContent);
    expect(list(capped.nodes)).toHaveLength(1);
    expect(capped.truncated).toBe(true);

    const captured = await callToolResult(7, "ax_inspect", { capture: true });
    const capturedDoc = obj(captured.structuredContent);
    const imageContent = obj(list(captured.content)[0]);
    expect(imageContent.type).toBe("image");
    expect(String(imageContent.data)).toStartWith("iVBORw0KGgo");
    const image = obj(capturedDoc.image);
    expect(typeof image.bytes).toBe("number");
    expect(typeof image.scale).toBe("number");

    const settled = obj(
      (await callToolResult(8, "ax_inspect", { waitIdle: true })).structuredContent,
    );
    expect(settled.stable).toBe(true);

    // --- act ---------------------------------------------------------------
    const scrolled = obj(
      (await callToolResult(21, "ax_act", {
        action: "scroll",
        target: { key: "0.4" },
        direction: "down",
      })).structuredContent,
    );
    expect(scrolled.ok).toBe(true);
    expect(scrolled.action).toBe("scroll");

    const clicked = obj((await callToolResult(9, "ax_act", { action: "click", key: "0.3" })).structuredContent);
    expect(clicked.ok).toBe(true);
    expect(clicked.verified).toBe(true);
    expect(clicked.key).toBe("0.3");
    expect(obj(clicked.observed).pkg).toBe(PKG);

    const failedVerify = await failureResult(10, "ax_act", {
      action: "click",
      key: "0.3",
      verify: { appearText: "definitely-absent", timeoutMs: 200 },
    });
    const failedDoc = obj(failedVerify.structuredContent);
    expect(failedDoc.verified).toBe(false);
    expect(obj(failedDoc.observed).pkg).toBe(PKG);
    const shotPath = String(failedDoc.shotPath ?? "");
    expect(shotPath).not.toBe("");
    expect(existsSync(shotPath)).toBe(true);
    expect(obj(list(failedVerify.content)[0]).type).toBe("image");
    rmSync(dirname(shotPath), { recursive: true, force: true });

    const noCapture = await failureResult(11, "ax_act", {
      action: "click",
      key: "0.3",
      verify: { appearText: "definitely-absent", timeoutMs: 100 },
      captureOnFail: false,
    });
    expect(obj(noCapture.structuredContent).shotPath).toBeUndefined();
    expect(list(noCapture.content)).toHaveLength(1);

    const typed = obj(
      (await callToolResult(12, "ax_act", {
        action: "type",
        target: { id: "username" },
        text: "bob",
      })).structuredContent,
    );
    expect(typed.ok).toBe(true);
    expect(typed.text).toBe("bob");
    expect(fake.state.fields.username).toBe("bob");

    const verifiedClick = obj(
      (await callToolResult(13, "ax_act", {
        action: "click",
        target: { text: "Login" },
        verify: { appearText: "Welcome, bob", pkg: PKG },
      })).structuredContent,
    );
    expect(verifiedClick.verified).toBe(true);
    expect(fake.state.screen).toBe("welcome");

    const swiped = obj(
      (await callToolResult(14, "ax_act", { action: "swipe", direction: "up" })).structuredContent,
    );
    expect(swiped.ok).toBe(true);
    expect(swiped.direction).toBe("up");

    const keyed = obj(
      (await callToolResult(15, "ax_act", { action: "key", key: "home" })).structuredContent,
    );
    expect(keyed.key).toBe("home");

    await callToolResult(16, "ax_app", { op: "launch", app: PKG });
    const waited = obj(
      (await callToolResult(17, "ax_act", {
        action: "wait",
        target: { text: "Login" },
        timeoutMs: 2000,
      })).structuredContent,
    );
    expect(waited.ok).toBe(true);
    expect(waited.found).toBe(true);

    const actBadAction = await toolError(18, "ax_act", { action: "explode", key: "0.3" });
    expect(actBadAction.code).toBe("bad_request");
    const actMissing = await toolError(19, "ax_act", { action: "click" });
    expect(actMissing.code).toBe("bad_request");
    const actMixed = await toolError(20, "ax_act", {
      action: "click",
      key: "0.3",
      target: { text: "Login" },
    });
    expect(actMixed.code).toBe("bad_request");

    // --- do ----------------------------------------------------------------
    const dry = obj(
      (await callToolResult(21, "ax_auto", {
        steps: [
          { action: "open", app: PKG },
          { action: "click", target: "Login" },
        ],
        dryRun: true,
      })).structuredContent,
    );
    expect(dry.ok).toBe(true);
    expect(list(dry.steps)).toHaveLength(2);

    fake.state.fields = { username: "", password: "" };
    const ran = obj(
      (await callToolResult(22, "ax_auto", {
        steps: [
          { action: "open", app: PKG },
          { action: "type", target: "username", text: "ann" },
          { action: "click", target: "Login" },
        ],
        timeoutMs: 30000,
      })).structuredContent,
    );
    expect(ran.ok).toBe(true);
    for (const step of list(ran.steps).map(obj)) expect(step.verified).toBe(true);

    const kept = obj(
      (await callToolResult(23, "ax_auto", {
        steps: [{ action: "open", app: PKG }],
        dryRun: true,
        keep: true,
      })).structuredContent,
    );
    const keptPath = String(kept.flowPath ?? "");
    expect(keptPath).not.toBe("");
    expect(existsSync(keptPath)).toBe(true);
    rmSync(dirname(keptPath), { recursive: true, force: true });

    const doFailed = await failureResult(24, "ax_auto", {
      goal: "click absent",
      maxScroll: 0,
      timeoutMs: 2000,
    });
    const doFailedDoc = obj(doFailed.structuredContent);
    expect(list(doFailedDoc.steps).length).toBeGreaterThanOrEqual(0);
    expect(obj(doFailedDoc.observed).pkg).toBe(PKG);
    const doShot = String(doFailedDoc.shotPath ?? "");
    expect(doShot).not.toBe("");
    expect(existsSync(doShot)).toBe(true);
    rmSync(dirname(doShot), { recursive: true, force: true });

    const doBoth = await toolError(25, "ax_auto", {
      goal: "click Login",
      steps: [{ action: "click", target: "Login" }],
    });
    expect(doBoth.code).toBe("bad_request");

    // --- shot --------------------------------------------------------------
    const shot = await callToolResult(26, "ax_screenshot", {});
    const shotContent = list(shot.content).map(obj);
    expect(shotContent[0]?.type).toBe("image");
    expect(shotContent[0]?.mimeType).toBe("image/png");
    const shotDoc = obj(shot.structuredContent);
    expect(typeof shotDoc.bytes).toBe("number");
    expect(typeof shotDoc.width).toBe("number");
    expect(typeof shotDoc.height).toBe("number");
    expect(shotDoc.scale).toBe(1);
    expect(shotDoc.path).toBeUndefined();

    const shotPathTarget = join(mkdtempSync(join(tmpdir(), "axui-mcp-shot-")), "shot.png");
    const saved = obj((await callToolResult(27, "ax_screenshot", { path: shotPathTarget, scale: 0.5 })).structuredContent);
    expect(saved.path).toBe(shotPathTarget);
    expect(saved.scale).toBe(0.5);
    const png = new Uint8Array(await Bun.file(shotPathTarget).arrayBuffer());
    expect(png[0]).toBe(0x89);
    expect(png.length).toBe(saved.bytes as number);
    const badScale = await toolError(28, "ax_screenshot", { scale: 1.5 });
    expect(badScale.code).toBe("bad_request");

    const cropped = obj(
      (await callToolResult(126, "ax_screenshot", { crop: { x: 10, y: 20, width: 30, height: 40 } }))
        .structuredContent,
    );
    expect(cropped.width).toBe(30);
    expect(cropped.height).toBe(40);
    expect(obj(cropped.crop)).toEqual({ x: 10, y: 20, width: 30, height: 40 });
    const badCrop = await toolError(127, "ax_screenshot", { crop: { x: -1, y: 0, width: 10, height: 10 } });
    expect(badCrop.code).toBe("bad_request");
    const outsideCrop = await toolError(128, "ax_screenshot", {
      crop: { x: 1070, y: 0, width: 100, height: 10 },
    });
    expect(outsideCrop.code).toBe("bad_request");
    const hugeCrop = await toolError(129, "ax_screenshot", {
      crop: { x: 2147483648, y: 0, width: 1, height: 1 },
    });
    expect(hugeCrop.code).toBe("bad_request");

    // --- app ---------------------------------------------------------------
    const apps = obj((await callToolResult(29, "ax_app", { op: "list" })).structuredContent);
    const items = list(apps.items).map(obj);
    expect(items).toHaveLength(2);
    expect(items.some((app) => app.label === "Settings")).toBe(true);
    const current = obj((await callToolResult(30, "ax_app", { op: "current" })).structuredContent);
    expect(current.pkg).toBe(PKG);
    expect(typeof current.activity).toBe("string");
    const launched = obj(
      (await callToolResult(31, "ax_app", {
        op: "launch",
        app: "com.android.settings",
        inspect: true,
      })).structuredContent,
    );
    expect(launched.pkg).toBe("com.android.settings");
    expect(list(obj(launched.snapshot).nodes).length).toBeGreaterThan(0);
    const checked = obj(
      (await callToolResult(43, "ax_act", {
        action: "check",
        target: { id: "wifi-switch" },
      })).structuredContent,
    );
    expect(checked.action).toBe("check");
    const unchecked = obj(
      (await callToolResult(44, "ax_act", {
        action: "uncheck",
        target: { id: "wifi-switch" },
      })).structuredContent,
    );
    expect(unchecked.action).toBe("uncheck");
    const appBad = await toolError(32, "ax_app", { op: "launch" });
    expect(appBad.code).toBe("bad_request");

    // --- service -----------------------------------------------------------
    const status = obj((await callToolResult(33, "ax_service", { op: "status" })).structuredContent);
    expect(status.ok).toBe(true);
    expect(obj(status.service).connected).toBe(true);
    const lockOn = obj(
      (await callToolResult(34, "ax_service", { op: "lock", message: "mcp", timeoutMs: 60000 })).structuredContent,
    );
    expect(lockOn).toMatchObject({ locked: true, overlay: "accessibility" });
    const lockOff = obj(
      (await callToolResult(35, "ax_service", { op: "unlock", confirm: true })).structuredContent,
    );
    expect(lockOff).toEqual({ op: "unlock", locked: false, overlay: null });
    const controlBad = await toolError(36, "ax_service", { op: "explode" });
    expect(controlBad.code).toBe("bad_request");

    // --- flow --------------------------------------------------------------
    const flowFile = join(mkdtempSync(join(tmpdir(), "axui-mcp-flow-")), "flow.json");
    writeFileSync(
      flowFile,
      JSON.stringify({
        name: "mcp",
        steps: [
          { launch: { app: PKG } },
          { waitFor: { sel: [{ text: "Login" }], timeoutMs: 5000 } },
          { log: "done" },
        ],
      }),
    );
    const flow = obj(
      (await callToolResult(39, "ax_flow", { file: flowFile })).structuredContent,
    );
    expect(flow.ok).toBe(true);
    expect(flow.exitCode).toBe(0);

    const badFlowFile = join(mkdtempSync(join(tmpdir(), "axui-mcp-flow-")), "bad.json");
    writeFileSync(badFlowFile, "{ not json");
    const badFlow = await failureResult(40, "ax_flow", { file: badFlowFile });
    const badFlowBody = obj(badFlow.structuredContent);
    expect(badFlowBody.exitCode).toBe(2);
    expect(String(badFlowBody.error)).toContain("invalid JSON");

    const inlineFlow = obj(
      (await callToolResult(42, "ax_flow", {
        steps: [{ sleep: 10 }],
      })).structuredContent,
    );
    expect(inlineFlow.ok).toBe(true);
    expect(inlineFlow.exitCode).toBe(0);

    // --- protocol errors ---------------------------------------------------
    const unknown = await request(41, "tools/call", { name: "nope", arguments: {} });
    expect(obj(unknown.error).code).toBe(-32602);

    const badMethod = await request(42, "does/not/exist");
    expect(obj(badMethod.error).code).toBe(-32601);

    const badArgs = await request(43, "tools/call", { name: "ax_inspect", arguments: [] });
    expect(obj(badArgs.error).code).toBe(-32602);

    const hugeMax = await toolError(44, "ax_inspect", { max: 1000001 });
    expect(hugeMax.code).toBe("bad_request");
    const emptyQuery = await toolError(45, "ax_inspect", { query: "  " });
    expect(emptyQuery.code).toBe("bad_request");
    const badCapture = await toolError(46, "ax_inspect", { capture: { scale: 2 } });
    expect(badCapture.code).toBe("bad_request");

    // Cancelling an unknown requestId is ignored: the server keeps answering.
    await send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 999 } });
    const pingAfterUnknownCancel = await request(47, "ping");
    expect(pingAfterUnknownCancel.result).toEqual({});

    // Cancellation suppresses the JSON-RPC response for the in-flight id and the
    // serial queue continues with the next request.
    await send({
      jsonrpc: "2.0",
      id: 48,
      method: "tools/call",
      params: {
        name: "ax_act",
        arguments: {
          action: "wait",
          target: { text: "definitely-not-on-screen" },
          timeoutMs: 1200,
        },
      },
    });
    await Bun.sleep(150); // let the server start the call
    await send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 48 } });
    await send({ jsonrpc: "2.0", id: 49, method: "ping" });
    const afterCancel = obj(JSON.parse(await nextLine()));
    expect(afterCancel.id).toBe(49);
    expect(afterCancel.result).toEqual({});

    await sendRaw("not json\n");
    const parseFailure = obj(JSON.parse(await nextLine()));
    expect(obj(parseFailure.error).code).toBe(-32700);

    await send({ jsonrpc: "2.0", id: 50 });
    const invalid = obj(JSON.parse(await nextLine()));
    expect(obj(invalid.error).code).toBe(-32600);

    expect(seenStdout.length).toBeGreaterThan(0);
    for (const entry of seenStdout) {
      expect(entry.jsonrpc).toBe("2.0");
      expect(Object.prototype.hasOwnProperty.call(entry, "id")).toBe(true);
      expect(entry.result !== undefined || entry.error !== undefined).toBe(true);
    }

    proc.stdin.end();
    const code = await proc.exited;
    expect(code).toBe(0);

    let trailing = "";
    try {
      trailing = await rawNextLine();
    } catch {
      // clean EOF, no trailing line
    }
    expect(trailing).toBe("");
  }, 60000);

  test("ax_service disable stops the bridge and reports {off:true}", async () => {
    const fake = await bridge();
    const proc = Bun.spawn([process.execPath, CLI, "mcp"], {
      env: envFor(fake),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    procs.push(proc);
    const nextLine = lineReader(proc.stdout);
    const send = async (message: unknown): Promise<void> => {
      proc.stdin.write(JSON.stringify(message) + "\n");
      await proc.stdin.flush();
    };
    await send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } },
    });
    expect(obj(JSON.parse(await nextLine())).result).toBeDefined();
    await send({ jsonrpc: "2.0", method: "notifications/initialized" });
    await send({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "ax_service", arguments: { op: "disable", confirm: true } },
    });
    const response = obj(JSON.parse(await nextLine()));
    const result = obj(response.result);
    expect(result.isError).toBe(false);
    expect(obj(result.structuredContent)).toMatchObject({ op: "disable", off: true, disabled: true });
    expect(fake.state.off).toBe(true);
    proc.stdin.end();
    expect(await proc.exited).toBe(0);
  }, 15000);

  test("ax_inspect since returns unchanged or a changes delta", async () => {
    const fake = await bridge();
    const session = await initialized(fake);
    const first = obj((await session.callTool(2, "ax_inspect", {})).structuredContent);
    const hash = String(first.hash);
    expect(hash).not.toBe("");

    const unchangedResult = await session.callTool(3, "ax_inspect", { since: hash });
    expect(unchangedResult.isError).toBe(false);
    const unchanged = obj(unchangedResult.structuredContent);
    expect(unchanged).toEqual({ unchanged: true, hash });
    expect(unchanged.nodes).toBeUndefined();

    // Arguments are validated before the unchanged shortcut; no image is returned.
    const badCapture = await session.callTool(5, "ax_inspect", { since: hash, capture: { scale: 2 } });
    expect(badCapture.isError).toBe(true);
    expect(errorBody(badCapture).code).toBe("bad_request");

    fake.state.screen = "welcome";
    const changed = obj((await session.callTool(4, "ax_inspect", { since: hash })).structuredContent);
    expect(changed.unchanged).toBeUndefined();
    expect(changed.hash).not.toBe(hash);
    const changes = obj(changed.changes);
    expect(changes.prevHash).toBe(hash);
    expect(list(changes.added).length).toBeGreaterThan(0);
    expect(Array.isArray(changes.removed)).toBe(true);
    expect(obj(changed.untrusted).provenance).toBe("device-ui");
    expect(list(obj(changed.untrusted).fields)).toContain("nodes");
    expect(await session.end()).toBe(0);
  }, 20000);

  test("ax_inspect waitIdle settles before the since query", async () => {
    const fake = await bridge();
    const session = await initialized(fake);
    const first = obj((await session.callTool(2, "ax_inspect", {})).structuredContent);
    const hash = String(first.hash);
    expect(hash).not.toBe("");

    const before = fake.state.opLog.length;
    const result = await session.callTool(3, "ax_inspect", { since: hash, waitIdle: true });
    expect(result.isError).toBe(false);
    expect(obj(result.structuredContent)).toEqual({ unchanged: true, hash });
    const ops = fake.state.opLog.slice(before);
    expect(ops[0]).toBe("idle");
    expect(ops.indexOf("tree")).toBeGreaterThan(0);
    expect(fake.state.idleCalls).toBe(1);
    expect(await session.end()).toBe(0);
  }, 20000);

  test("device text is sanitized, bounded, and marked untrusted", async () => {
    const fake = await bridge();
    const session = await initialized(fake);
    // C0 control, ZWSP, bidi isolate, bidi override, and a Unicode tag character.
    const dirty = "ok\u0007\u200b\u2066\u202eA\u{E0001}B" + "x".repeat(600);
    const typed = await session.callTool(2, "ax_act", {
      action: "type",
      target: { id: "username" },
      text: dirty,
      inspect: true,
    });
    expect(typed.isError).toBe(false);
    const typedDoc = obj(typed.structuredContent);
    expect(obj(typedDoc.snapshot).pkg).toBe("com.example.app");
    expect(list(obj(typedDoc.snapshot).nodes).length).toBeGreaterThan(0);
    expect(list(obj(typedDoc.untrusted).fields)).toContain("snapshot");

    const observed = obj((await session.callTool(3, "ax_inspect", {})).structuredContent);
    const nodes = list(observed.nodes).map(obj);
    const target = nodes.find(
      (node) => typeof node.label === "string" && node.label.startsWith("ok"),
    );
    if (target === undefined) throw new Error("sanitized username node not found");
    const label = String(target.label);
    // Independent expectation: one space for the control char, A/B kept, tags and
    // zero-width/bidi marks dropped, whitespace collapsed, then capped at 512.
    expect(label).toBe("ok AB" + "x".repeat(507));
    expect(label.length).toBe(512);
    expect(obj(observed.untrusted)).toMatchObject({ provenance: "device-ui" });
    expect(await session.end()).toBe(0);
  }, 20000);

  test("MCP drops suggested when sanitization would change what it matches", () => {
    expect(sanitizeDeviceText("Open\nNow")).toBe("Open Now");
    const [view] = list(mcpCandidateViews([
      {
        key: "0.4",
        sid: "sid-0.4",
        text: "Open\nNow",
        desc: "",
        cls: "android.widget.Button",
        role: "button",
        bounds: [0, 0, 10, 10],
        score: 1,
        suggested: [{ text: "Open\nNow" }],
      },
    ])).map(obj);
    expect(view?.text).toBe("Open Now");
    expect(view?.suggested).toBeUndefined();
  });

  test("ax_auto ambiguity exposes sanitized candidate hints as untrusted", async () => {
    const fake = await bridge();
    fake.state.screen = "dupes";
    const session = await initialized(fake);
    const result = await session.callTool(2, "ax_auto", {
      goal: "click Open",
      maxScroll: 0,
      timeoutMs: 2000,
    });
    expect(result.isError).toBe(true);
    const doc = obj(result.structuredContent);
    expect(doc.code).toBe("ambiguous");
    expect(doc.exitCode).toBe(1);
    expect(list(doc.errors).join(" ")).toContain("ambiguous target");
    const candidates = list(doc.candidates).map(obj);
    expect(candidates).toHaveLength(2);
    for (const candidate of candidates) {
      expect(typeof candidate.role).toBe("string");
      expect(Array.isArray(candidate.path)).toBe(true);
      expect(obj(candidate.unique).text).toBe(false);
      expect(candidate.suggested).toBeUndefined();
    }
    expect(obj(doc.untrusted)).toMatchObject({ provenance: "device-ui" });
    const fields = list(obj(doc.untrusted).fields);
    expect(fields).toContain("candidates");
    expect(fields).toContain("observed");
    const serialized = JSON.stringify(doc.candidates);
    expect(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e]/.test(serialized)).toBe(false);
    expect(obj(doc.observed).pkg).toBe("com.example.app");

    const acted = await session.callTool(3, "ax_act", { action: "click", key: String(candidates[0]?.key) });
    expect(acted.isError).toBe(false);
    expect(obj(acted.structuredContent).ok).toBe(true);
    expect(await session.end()).toBe(0);
  }, 20000);

  test("ax_act target.selector ambiguity needs first and rejects mixed targets", async () => {
    const fake = await bridge();
    fake.state.screen = "dupes";
    const session = await initialized(fake);
    const ambiguous = await session.callTool(2, "ax_act", {
      action: "click",
      target: { selector: [{ text: "Open" }] },
    });
    expect(ambiguous.isError).toBe(true);
    const doc = obj(ambiguous.structuredContent);
    expect(doc.code).toBe("ambiguous");
    expect(list(doc.candidates)).toHaveLength(2);
    for (const candidate of list(doc.candidates).map(obj)) {
      expect(candidate.suggested).toBeUndefined();
    }
    expect(list(obj(doc.untrusted).fields)).toContain("candidates");

    const first = await session.callTool(3, "ax_act", {
      action: "click",
      target: { selector: [{ text: "Open" }] },
      first: true,
    });
    expect(first.isError).toBe(false);

    const mixed = await session.callTool(4, "ax_act", {
      action: "click",
      key: "0.0.1",
      target: { selector: [{ text: "Open" }] },
    });
    expect(mixed.isError).toBe(true);
    const body = obj(JSON.parse(String(obj(list(mixed.content)[0]).text)));
    expect(body.code).toBe("bad_request");

    for (const [id, action] of [[5, "wait"], [6, "key"]] as const) {
      const mixedAction = await session.callTool(id, "ax_act", {
        action,
        key: action === "key" ? "home" : "0.3",
        target: { selector: [{ text: "Open" }] },
      });
      expect(mixedAction.isError).toBe(true);
      const mixedBody = obj(JSON.parse(String(obj(list(mixedAction.content)[0]).text)));
      expect(mixedBody.code).toBe("bad_request");
    }
    expect(await session.end()).toBe(0);
  }, 20000);

  test("ax_act type selector is ambiguous unless first and resolves once", async () => {
    const fake = await bridge();
    fake.state.screen = "dupedit";
    const session = await initialized(fake);
    const before = fake.state.opLog.length;
    const ambiguous = await session.callTool(2, "ax_act", {
      action: "type",
      target: { selector: [{ id: "field" }] },
      text: "zz",
    });
    expect(ambiguous.isError).toBe(true);
    const doc = obj(ambiguous.structuredContent);
    expect(doc.code).toBe("ambiguous");
    expect(list(doc.candidates)).toHaveLength(2);
    expect(list(obj(doc.untrusted).fields)).toContain("candidates");
    expect(fake.state.fields.field).toBeUndefined();
    expect(fake.state.opLog.slice(before)).toEqual(["tree"]);

    const afterAmbiguous = fake.state.opLog.length;
    const first = await session.callTool(3, "ax_act", {
      action: "type",
      target: { selector: [{ id: "field" }] },
      text: "zz",
      first: true,
    });
    expect(first.isError).toBe(false);
    expect(obj(first.structuredContent).ok).toBe(true);
    expect(fake.state.fields.field).toBe("zz");
    expect(fake.state.opLog.slice(afterAmbiguous)).toEqual(["tree", "setText"]);
    expect(await session.end()).toBe(0);
  }, 20000);

  test("ax_act type selector resolves once and fences setText", async () => {
    const fake = await bridge();
    const session = await initialized(fake);
    const before = fake.state.opLog.length;
    const typed = await session.callTool(2, "ax_act", {
      action: "type",
      target: { selector: [{ id: "username" }] },
      text: "bob",
    });
    expect(typed.isError).toBe(false);
    expect(fake.state.fields.username).toBe("bob");
    expect(fake.state.opLog.slice(before)).toEqual(["tree", "setText"]);
    expect(fake.state.lastSetTextExpect).toEqual({
      text: "",
      id: "username",
      cls: "android.widget.EditText",
      bounds: [100, 400, 980, 520],
    });
    expect(await session.end()).toBe(0);
  }, 20000);

  test("ax_act type selector re-resolves after a stale key", async () => {
    const fake = await bridge();
    fake.state.setTextFailures = 1;
    const session = await initialized(fake);
    const before = fake.state.opLog.length;
    const typed = await session.callTool(2, "ax_act", {
      action: "type",
      target: { selector: [{ id: "username" }] },
      text: "bob",
    });
    expect(typed.isError).toBe(false);
    expect(fake.state.fields.username).toBe("bob");
    expect(fake.state.opLog.slice(before)).toEqual(["tree", "setText", "tree", "setText"]);
    expect(await session.end()).toBe(0);
  }, 20000);

  test("destructive actions require confirm:true and expose a retry", async () => {
    const fake = await bridge();
    const session = await initialized(fake);

    const unlock = await session.callTool(2, "ax_service", { op: "unlock" });
    expect(unlock.isError).toBe(true);
    const unlockBody = errorBody(unlock);
    expect(unlockBody.code).toBe("confirmation_required");
    expect(obj(unlockBody.retry)).toMatchObject({ op: "unlock", confirm: true });
    const unlockOk = await session.callTool(3, "ax_service", { op: "unlock", confirm: true });
    expect(unlockOk.isError).toBe(false);

    const auto = await session.callTool(4, "ax_auto", { goal: "delete the account" });
    expect(auto.isError).toBe(true);
    const autoBody = errorBody(auto);
    expect(autoBody.code).toBe("confirmation_required");
    expect(obj(autoBody.retry)).toMatchObject({ goal: "delete the account", confirm: true });

    await session.callTool(5, "ax_act", { action: "type", target: { id: "username" }, text: "Delete" });
    const click = await session.callTool(6, "ax_act", { action: "click", target: { text: "Delete" } });
    expect(click.isError).toBe(true);
    const clickBody = errorBody(click);
    expect(clickBody.code).toBe("confirmation_required");
    expect(obj(clickBody.retry)).toMatchObject({ action: "click", confirm: true });
    const allowed = await session.callTool(7, "ax_act", {
      action: "click",
      target: { text: "Delete" },
      confirm: true,
    });
    expect(allowed.isError).toBe(false);

    const xy = await session.callTool(8, "ax_act", { action: "click", xy: [1, 2] });
    expect(xy.isError).toBe(true);
    expect(errorBody(xy).code).toBe("bad_request");

    const waitFlow = join(mkdtempSync(join(tmpdir(), "axui-mcp-flow-")), "wait.json");
    writeFileSync(
      waitFlow,
      JSON.stringify({ name: "wait", steps: [{ waitFor: { sel: [{ text: "Login" }], timeoutMs: 1000 } }] }),
    );
    const flowWait = await session.callTool(9, "ax_flow", { file: waitFlow });
    expect(flowWait.isError).toBe(false);

    const riskyFlow = join(mkdtempSync(join(tmpdir(), "axui-mcp-flow-")), "risky.json");
    writeFileSync(riskyFlow, JSON.stringify({ name: "risky", steps: [{ click: { sel: [{ text: "Delete" }] } }] }));
    const flowRisky = await session.callTool(10, "ax_flow", { file: riskyFlow });
    expect(flowRisky.isError).toBe(true);
    const riskyBody = errorBody(flowRisky);
    expect(riskyBody.code).toBe("confirmation_required");
    expect(obj(riskyBody.retry)).toMatchObject({ file: riskyFlow, confirm: true });
    const flowAllowed = await session.callTool(11, "ax_flow", { file: riskyFlow, confirm: true });
    expect(flowAllowed.isError).toBe(false);

    // dryRun plans without touching device state, so it skips the confirmation gate.
    const dryDestructive = await session.callTool(12, "ax_auto", {
      steps: [{ action: "click", target: "Delete" }],
      dryRun: true,
    });
    expect(dryDestructive.structuredContent).toBeDefined();

    // A pre-existing lock is not released by ax_auto lock:true.
    const lockOn = await session.callTool(13, "ax_service", { op: "lock" });
    expect(lockOn.isError).toBe(false);
    expect(fake.state.lock).not.toBeNull();
    const lockedAuto = await session.callTool(14, "ax_auto", {
      steps: [{ action: "open", app: PKG }],
      lock: true,
      timeoutMs: 10000,
    });
    expect(lockedAuto.isError).toBe(false);
    expect(fake.state.lock).not.toBeNull();
    const unlockBlocked = await session.callTool(15, "ax_service", { op: "unlock" });
    expect(unlockBlocked.isError).toBe(true);
    expect(errorBody(unlockBlocked).code).toBe("confirmation_required");
    const unlockConfirmed = await session.callTool(16, "ax_service", { op: "unlock", confirm: true });
    expect(unlockConfirmed.isError).toBe(false);
    expect(fake.state.lock).toBeNull();

    expect(await session.end()).toBe(0);
  }, 30000);

  test("ax_service hud updates the overlay and abort cleans up then reports aborted", async () => {
    const fake = await bridge();
    const session = await initialized(fake);
    const tools = obj(await session.request(1, "tools/list"));
    const service = list(obj(tools.result).tools)
      .map(obj)
      .find((tool) => tool.name === "ax_service");
    const controlSchema = obj(service?.outputSchema);

    const hud = await session.callTool(2, "ax_service", { op: "hud", message: "run 1", timeoutMs: 60000 });
    expect(hud.isError).toBe(false);
    const hudDoc = obj(hud.structuredContent);
    expect(hudDoc.op).toBe("hud");
    expect(hudDoc.shown).toBe(true);
    expect(validateAgainst(hudDoc, controlSchema, controlSchema)).toBeNull();
    expect(typeof hudDoc.expiresAt).toBe("number");
    expect(fake.state.hud?.text).toBe("run 1");

    const updated = await session.callTool(3, "ax_service", { op: "hud", message: "step 2" });
    expect(updated.isError).toBe(false);
    expect(fake.state.hud?.text).toBe("step 2");

    await session.callTool(4, "ax_service", { op: "lock" });
    const idle = await session.callTool(5, "ax_service", { op: "abort" });
    expect(idle.isError).toBe(false);
    expect(obj(idle.structuredContent)).toEqual({ op: "abort", ok: true, aborted: false });
    expect(validateAgainst(obj(idle.structuredContent), controlSchema, controlSchema)).toBeNull();
    expect(fake.state.aborted).toBe(false);
    expect(fake.state.lock).toBeNull();
    expect(fake.state.hud).toBeNull();

    await session.callTool(6, "ax_service", { op: "lock" });
    await session.callTool(7, "ax_service", { op: "hud", message: "running" });
    fake.state.aborted = true;
    const aborted = await session.callTool(8, "ax_service", { op: "abort" });
    expect(aborted.isError).toBe(true);
    expect(aborted.structuredContent).toBeUndefined();
    expect(errorBody(aborted)).toMatchObject({
      ok: false,
      code: "aborted",
      exitCode: 1,
      error: "aborted by user",
    });
    expect(fake.state.lock).toBeNull();
    expect(fake.state.hud).toBeNull();
    expect(fake.state.aborted).toBe(false);

    const cleared = await session.callTool(9, "ax_service", { op: "abort" });
    expect(cleared.isError).toBe(false);

    expect(await session.end()).toBe(0);
  }, 20000);

  test("abort still cleans up the HUD, lock and flag when the probe fails", async () => {
    const calls: string[] = [];
    const token = "stub-token";
    const json = (body: unknown, status = 200): Response =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (req.headers.get("x-ax-token") !== token) {
          return json({ ok: false, code: "unauthorized", error: "bad token" }, 401);
        }
        if (url.pathname !== "/cmd" || req.method !== "POST") {
          return json({ ok: false, code: "not_found", error: "not found" }, 404);
        }
        const body = obj(await req.json());
        const op = String(body.op);
        calls.push(op);
        if (op === "abort") return json({ ok: false, code: "device_error", error: "probe failed" }, 500);
        if (op === "hud") return json({ ok: true, value: { shown: false } });
        if (op === "lock") return json({ ok: true, value: { locked: false, overlay: null } });
        return json({ ok: false, code: "bad_request", error: `unexpected ${op}` }, 400);
      },
    });
    const fake = {
      url: `http://127.0.0.1:${server.port}`,
      token,
      stop: () => {
        server.stop(true);
      },
    } as unknown as FakeBridge;
    bridges.push(fake);
    const session = await initialized(fake);

    const failed = await session.callTool(1, "ax_service", { op: "abort" });
    expect(failed.isError).toBe(true);
    expect(errorBody(failed).code).toBe("device_error");
    expect(calls).toEqual(["abort", "hud", "lock", "abort"]);

    expect(await session.end()).toBe(0);
  }, 20000);
});

interface RecordedOp {
  op: string;
  args: Record<string, unknown>;
}

/** Loopback recorder in front of the fake bridge; records every /cmd op and args. */
function recordingBridge(
  fake: FakeBridge,
  opts: { healthFailures?: number } = {},
): { bridge: FakeBridge; ops: RecordedOp[] } {
  const ops: RecordedOp[] = [];
  let healthFailures = opts.healthFailures ?? 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/health" && healthFailures > 0) {
        healthFailures -= 1;
        return new Response("unavailable", { status: 503 });
      }
      const body = req.method === "POST" ? await req.text() : undefined;
      if (body !== undefined && body !== "") {
        const parsed = obj(JSON.parse(body));
        ops.push({ op: String(parsed.op), args: obj(parsed.args ?? {}) });
      }
      const res = await fetch(fake.url + url.pathname + url.search, {
        method: req.method,
        headers: {
          "content-type": req.headers.get("content-type") ?? "application/json",
          "x-ax-token": req.headers.get("x-ax-token") ?? "",
        },
        body,
      });
      return new Response(res.body, {
        status: res.status,
        headers: { "content-type": res.headers.get("content-type") ?? "application/json" },
      });
    },
  });
  proxies.push({ stop: () => server.stop(true) });
  return {
    ops,
    bridge: { ...fake, url: `http://127.0.0.1:${server.port}` } as FakeBridge,
  };
}

describe("ax_act verify placement", () => {
  test("forwards verify on the act call and skips the client polling loop at 0.3.0", async () => {
    const fake = await bridge();
    const recorder = recordingBridge(fake);
    const session = await initialized(recorder.bridge);

    const typed = obj(
      (await session.callTool(1, "ax_act", {
        action: "type",
        target: { id: "username" },
        text: "bob",
      })).structuredContent,
    );
    expect(typed.ok).toBe(true);
    recorder.ops.length = 0;

    const clicked = obj(
      (await session.callTool(2, "ax_act", {
        action: "click",
        target: { text: "Login" },
        verify: { appearText: "Welcome", pkg: PKG },
      })).structuredContent,
    );
    expect(clicked.verified).toBe(true);
    expect(obj(clicked.observed).pkg).toBe(PKG);

    const actIndex = recorder.ops.findIndex((entry) => entry.op === "act");
    expect(actIndex).toBeGreaterThanOrEqual(0);
    expect(recorder.ops[actIndex]?.args.verify).toMatchObject({
      appearText: "Welcome",
      pkg: PKG,
      timeoutMs: 3000,
    });
    // Server-side polling means no tree dump after the act call returns.
    expect(recorder.ops.slice(actIndex + 1)).toEqual([]);

    expect(await session.end()).toBe(0);
  }, 20000);

  test("retries the verify probe after a transient health failure", async () => {
    const fake = await bridge();
    const recorder = recordingBridge(fake, { healthFailures: 1 });
    const session = await initialized(recorder.bridge);

    const first = obj(
      (await session.callTool(1, "ax_act", {
        action: "focus",
        target: { id: "username" },
        verify: { pkg: PKG },
      })).structuredContent,
    );
    expect(first.verified).toBe(true);
    const firstAct = recorder.ops.findIndex((entry) => entry.op === "act");
    expect(firstAct).toBeGreaterThanOrEqual(0);
    expect(recorder.ops[firstAct]?.args.verify).toBeUndefined();
    expect(recorder.ops.slice(firstAct + 1).some((entry) => entry.op === "tree")).toBe(true);

    recorder.ops.length = 0;
    const second = obj(
      (await session.callTool(2, "ax_act", {
        action: "focus",
        target: { id: "username" },
        verify: { pkg: PKG },
      })).structuredContent,
    );
    expect(second.verified).toBe(true);
    const secondAct = recorder.ops.findIndex((entry) => entry.op === "act");
    expect(secondAct).toBeGreaterThanOrEqual(0);
    expect(recorder.ops[secondAct]?.args.verify).toMatchObject({ pkg: PKG, timeoutMs: 3000 });
    expect(recorder.ops.slice(secondAct + 1)).toEqual([]);

    expect(await session.end()).toBe(0);
  }, 20000);

  test("keeps the client loop when the bridge predates 0.3.0", async () => {
    const fake = await bridge({ version: "0.2.9" });
    const recorder = recordingBridge(fake);
    const session = await initialized(recorder.bridge);

    const typed = obj(
      (await session.callTool(1, "ax_act", {
        action: "type",
        target: { id: "username" },
        text: "bob",
      })).structuredContent,
    );
    expect(typed.ok).toBe(true);
    recorder.ops.length = 0;

    const clicked = obj(
      (await session.callTool(2, "ax_act", {
        action: "click",
        target: { text: "Login" },
        verify: { appearText: "Welcome", pkg: PKG },
      })).structuredContent,
    );
    expect(clicked.verified).toBe(true);

    const actIndex = recorder.ops.findIndex((entry) => entry.op === "act");
    expect(actIndex).toBeGreaterThanOrEqual(0);
    expect(recorder.ops[actIndex]?.args.verify).toBeUndefined();
    expect(recorder.ops.slice(actIndex + 1).some((entry) => entry.op === "tree")).toBe(true);

    expect(await session.end()).toBe(0);
  }, 20000);
});

describe("ax_act scrollUntil", () => {
  test("finds an offscreen row and reports scrolls in the output schema", async () => {
    const fake = await bridge();
    const session = await initialized(fake);
    const listed = await session.request(1, "tools/list");
    const schemas = new Map(
      list(obj(listed.result).tools).map((entry) => {
        const tool = obj(entry);
        return [String(tool.name), obj(tool.outputSchema)] as const;
      }),
    );

    const value = obj(
      (await session.callTool(2, "ax_act", {
        action: "scrollUntil",
        target: { textContains: "Hidden" },
        maxScrolls: 2,
      })).structuredContent,
    );
    expect(value).toMatchObject({ ok: true, action: "scrollUntil", verified: true, found: true, scrolls: 1 });
    expect(obj(value.observed).pkg).toBe(PKG);
    expect(typeof value.key).toBe("string");
    expect(fake.state.swipes).toBe(1);
    const schema = obj(schemas.get("ax_act"));
    expect(validateAgainst(value, schema, schema)).toBeNull();

    const missing = await session.callTool(3, "ax_act", {
      action: "scrollUntil",
      target: { descContains: "No such row" },
      maxScrolls: 1,
    });
    expect(missing.isError).toBe(true);
    expect(obj(missing.structuredContent)).toMatchObject({
      ok: false,
      action: "scrollUntil",
      code: "not_found",
    });
    expect(await session.end()).toBe(0);
  }, 20000);

  test("accepts a container key and rejects unsupported targets and budgets", async () => {
    const fake = await bridge();
    const session = await initialized(fake);

    const found = obj(
      (await session.callTool(1, "ax_act", {
        action: "scrollUntil",
        key: "0.4",
        target: { text: "Hidden action" },
        direction: "down",
        maxScrolls: 1,
      })).structuredContent,
    );
    expect(found).toMatchObject({ found: true, scrolls: 1 });
    expect(fake.state.lastAction).toBe("scrollUntil:forward");

    const invalid = [
      { target: { key: "0.4", text: "x" } },
      { target: { gid: "abcdef123456", text: "x" } },
      { target: { cls: "android.widget.TextView", text: "x" } },
      { target: { text: "" } },
      { target: {} },
      { target: { text: "x" }, maxScrolls: 26 },
      { target: { text: "x" }, direction: "sideways" },
    ];
    let id = 2;
    for (const args of invalid) {
      const result = await session.callTool(id++, "ax_act", { action: "scrollUntil", ...args });
      expect(result.isError).toBe(true);
      const body = obj(JSON.parse(String(obj(list(result.content)[0]).text)));
      expect(body.code).toBe("bad_request");
    }
    expect(await session.end()).toBe(0);
  }, 20000);
});

describe("ax_act selector contains clauses", () => {
  test("resolves textContains/descContains and rejects empty values", async () => {
    const fake = await bridge();
    fake.state.fields.username = "bob";
    const session = await initialized(fake);

    const waited = obj(
      (await session.callTool(1, "ax_act", {
        action: "wait",
        target: { descContains: "unicod" },
        timeoutMs: 1000,
      })).structuredContent,
    );
    expect(waited.found).toBe(true);

    const clicked = await session.callTool(2, "ax_act", {
      action: "click",
      target: { textContains: "Logi" },
    });
    expect(clicked.isError).toBe(false);
    expect(obj(clicked.structuredContent).ok).toBe(true);
    expect(fake.state.screen).toBe("welcome");

    const invalidTargets: Record<string, unknown>[] = [
      { textContains: "" },
      { descContains: "" },
      { selector: [{ text: "Login" }], textContains: "L" },
    ];
    let id = 3;
    for (const target of invalidTargets) {
      const result = await session.callTool(id++, "ax_act", { action: "click", target });
      expect(result.isError).toBe(true);
      const body = obj(JSON.parse(String(obj(list(result.content)[0]).text)));
      expect(body.code).toBe("bad_request");
    }
    expect(await session.end()).toBe(0);
  }, 20000);
});

describe("gid targets, single-dump gates, and URI launch", () => {
  function gidAt(screen: FakeState["screen"], index: number): string {
    return buildTree(createFakeState({ screen }), false).root.children[index]?.gid ?? "";
  }

  test("gid ambiguity reports candidates; first acts on the first node", async () => {
    const fake = await bridge();
    fake.state.screen = "dupgids";
    const gid = gidAt("dupgids", 0);
    expect(gid).toMatch(/^[0-9a-f]{12}$/);
    expect(gidAt("dupgids", 1)).toBe(gid);
    const session = await initialized(fake);

    const ambiguous = await session.callTool(1, "ax_act", { action: "click", target: { gid } });
    expect(ambiguous.isError).toBe(true);
    const body = errorBody(ambiguous);
    expect(body.code).toBe("ambiguous");
    expect(list(body.candidates)).toHaveLength(2);
    expect(fake.state.lastAction).toBeNull();

    const first = await session.callTool(2, "ax_act", { action: "click", target: { gid }, first: true });
    expect(first.isError).toBe(false);
    expect(fake.state.lastAction).toBe("click:First");
    expect(await session.end()).toBe(0);
  }, 20000);

  test("selector destructive click fetches exactly one tree", async () => {
    const fake = await bridge();
    fake.state.screen = "destructive";
    const session = await initialized(fake);
    const trees = (): number => fake.state.opLog.filter((op) => op === "tree").length;

    const gate = await session.callTool(1, "ax_act", {
      action: "click",
      target: { selector: [{ id: "confirm-btn" }] },
    });
    expect(gate.isError).toBe(true);
    expect(errorBody(gate).code).toBe("confirmation_required");
    expect(trees()).toBe(1);

    const confirmed = await session.callTool(2, "ax_act", {
      action: "click",
      target: { selector: [{ id: "confirm-btn" }] },
      confirm: true,
    });
    expect(confirmed.isError).toBe(false);
    expect(trees()).toBe(2);
    expect(fake.state.lastAction).toBe("click:Delete account");
    expect(await session.end()).toBe(0);
  }, 20000);

  test("ax_app launch accepts http(s) URIs and rejects other schemes before the bridge", async () => {
    const fake = await bridge();
    const session = await initialized(fake);
    const launched = await session.callTool(1, "ax_app", { op: "launch", uri: "HTTPS://Example.com/path" });
    expect(launched.isError).toBe(false);
    expect(fake.state.pkg).toBe(URI_PKG);

    const launches = fake.state.opLog.filter((op) => op === "launch").length;
    const bad = await session.callTool(2, "ax_app", { op: "launch", uri: "javascript:alert(1)" });
    expect(bad.isError).toBe(true);
    expect(errorBody(bad).code).toBe("bad_request");
    expect(fake.state.opLog.filter((op) => op === "launch").length).toBe(launches);

    const invalidGoneGid = await session.callTool(4, "ax_act", {
      action: "click",
      target: { id: "username" },
      verify: { goneGid: "nope" },
    });
    expect(invalidGoneGid.isError).toBe(true);
    expect(errorBody(invalidGoneGid).code).toBe("bad_request");

    const missing = await session.callTool(3, "ax_app", { op: "launch" });
    expect(missing.isError).toBe(true);
    expect(errorBody(missing).code).toBe("bad_request");
    expect(await session.end()).toBe(0);
  }, 20000);

  test("ax_auto dry-run type without a target uses the focused editable", async () => {
    const fake = await bridge();
    fake.state.focusedKey = "0.1";
    const session = await initialized(fake);
    const planned = await session.callTool(1, "ax_auto", {
      steps: [{ action: "type", text: "bob" }],
      dryRun: true,
    });
    expect(planned.isError).toBe(false);
    const doc = obj(planned.structuredContent);
    expect(obj(list(doc.steps)[0]).selector).toEqual([{ id: "username" }]);
    expect(fake.state.fields.username).toBe("");

    fake.state.focusedKey = "0.2";
    const password = await session.callTool(2, "ax_auto", {
      steps: [{ action: "type", text: "secret" }],
      dryRun: true,
    });
    const passwordDoc = obj(password.structuredContent);
    const passwordStep = obj(list(passwordDoc.steps)[0]);
    expect(passwordStep.selector).toEqual([]);
    expect(list(passwordStep.warnings).join(" ")).toContain("no focused editable");
    expect(fake.state.fields.password).toBe("");
    expect(await session.end()).toBe(0);
  }, 20000);

  test("runDo explores one hidden drawer when the target is not visible", async () => {
    const fake = await bridge();
    fake.state.screen = "drawer";
    const client = new BridgeClient({ url: fake.url, token: fake.token });
    const result = await runDo(client, { goal: "нажми Wi-Fi", explore: true });
    expect(result.ok).toBe(true);
    expect<string>(fake.state.screen).toBe("welcome");
    expect(obj(list(result.steps)[0]).warnings).toEqual([
      'opened hidden container "More options" to find "Wi-Fi"',
    ]);
  });

  test("runDo applies exact phrase aliases before matching", async () => {
    const fake = await bridge();
    fake.state.screen = "welcome";
    const client = new BridgeClient({ url: fake.url, token: fake.token });
    const result = await runDo(client, {
      goal: "нажми Выйти",
      aliases: { "Выйти": "Logout" },
    });
    expect(result.ok).toBe(true);
    expect<string>(fake.state.screen).toBe("login");
    expect(result.warnings.join(" ")).toContain('"Выйти" -> "Logout"');
  });

  test("ax_auto dry-run does not plan a type step without a safe focused field", async () => {
    const fake = await bridge();
    fake.state.screen = "login";
    fake.state.focusedKey = "0.2";
    const client = new BridgeClient({ url: fake.url, token: fake.token });
    const planned = await runDo(client, {
      steps: [{ action: "type", text: "secret" }],
      dryRun: true,
    });
    expect(planned.flow.steps.some((step) => "type" in step)).toBe(false);
    expect(fake.state.fields.password).toBe("");
  }, 20000);
});

describe("ax_graph_path", () => {
  test("returns the shortest verified route by screen id", async () => {
    const fake = await bridge();
    const dir = mkdtempSync(join(tmpdir(), "axui-graph-"));
    saveGraph(graphFixture("device-1", PKG), { dir, persistLabels: true });
    const session = await initialized(fake, { AX_GRAPH_DIR: dir });
    const listed = await session.request(1, "tools/list");
    const schemas = new Map(
      list(obj(listed.result).tools).map((entry) => {
        const tool = obj(entry);
        return [String(tool.name), obj(tool.outputSchema)] as const;
      }),
    );
    const result = await session.callTool(2, "ax_graph_path", {
      app: PKG,
      device: "device-1",
      fromScreenId: "screen-a",
      toScreenId: "screen-b",
    });
    expect(result.isError).toBe(false);
    const value = obj(result.structuredContent);
    const schema = obj(schemas.get("ax_graph_path"));
    expect(validateAgainst(value, schema, schema)).toBeNull();
    expect(value).toMatchObject({
      ok: true,
      pkg: PKG,
      device: "device-1",
      fromScreenId: "screen-a",
      toScreenId: "screen-b",
      found: true,
    });
    const steps = list(value.steps).map(obj);
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ from: "screen-a", to: "screen-b", guards: [] });
    expect(obj(steps[0].action)).toEqual({ kind: "click", gid: "abc123" });
    expect(obj(value.untrusted).provenance).toBe("device-ui");
    expect(list(obj(value.untrusted).fields)).toEqual(["pkg", "device", "steps"]);
    expect(await session.end()).toBe(0);
    rmSync(dir, { recursive: true, force: true });
  }, 20000);

  test("emitFlow attaches the verbatim path flow and marks it untrusted", async () => {
    const fake = await bridge();
    const dir = mkdtempSync(join(tmpdir(), "axui-graph-"));
    const fixture = graphFixture("device-1", PKG);
    fixture.screens[0].nodes = [
      {
        gid: "abc123",
        role: "button",
        cls: "android.widget.Button",
        id: "",
        label: "Save\nDraft",
        clickable: true,
        longClickable: false,
        scrollable: false,
        editable: false,
        depth: 1,
      },
    ];
    saveGraph(fixture, { dir, persistLabels: true });
    const session = await initialized(fake, { AX_GRAPH_DIR: dir });
    const listed = await session.request(1, "tools/list");
    const schemas = new Map(
      list(obj(listed.result).tools).map((entry) => {
        const tool = obj(entry);
        return [String(tool.name), obj(tool.outputSchema)] as const;
      }),
    );

    const result = await session.callTool(2, "ax_graph_path", {
      app: PKG,
      device: "device-1",
      fromScreenId: "screen-a",
      toScreenId: "screen-b",
      emitFlow: true,
    });
    expect(result.isError).toBe(false);
    const value = obj(result.structuredContent);
    const flow = obj(value.flow);
    expect(flow.name).toBe(`graph path ${PKG}`);
    expect(obj(list(flow.steps)[0])).toEqual({ launch: { app: PKG } });
    const click = obj(list(flow.steps)[1]).click;
    const selector = list(obj(click).sel).map(obj);
    // pathToFlow output is verbatim: the control character survives, unlike sanitized device text.
    expect(selector[0]?.text).toBe("Save\nDraft");
    expect(sanitizeDeviceText("Save\nDraft")).toBe("Save Draft");
    expect(list(obj(value.untrusted).fields)).toContain("flow");
    const schema = obj(schemas.get("ax_graph_path"));
    expect(validateAgainst(value, schema, schema)).toBeNull();

    const miss = await session.callTool(3, "ax_graph_path", {
      app: PKG,
      device: "device-1",
      fromScreenId: "screen-a",
      query: "no-such-control",
      emitFlow: true,
    });
    expect(miss.isError).toBe(false);
    const missValue = obj(miss.structuredContent);
    expect(missValue.flow).toBeUndefined();
    expect(list(obj(missValue.untrusted).fields)).not.toContain("flow");
    expect(await session.end()).toBe(0);
    rmSync(dir, { recursive: true, force: true });
  }, 20000);

  test("resolves an app label and query, and reports found:false without a route", async () => {
    const fake = await bridge();
    const dir = mkdtempSync(join(tmpdir(), "axui-graph-"));
    saveGraph(graphFixture("device-1", PKG), { dir, persistLabels: true });
    const session = await initialized(fake, { AX_GRAPH_DIR: dir });

    const hit = await session.callTool(1, "ax_graph_path", {
      app: "Example",
      device: "device-1",
      fromScreenId: "screen-a",
      query: "wi-fi",
    });
    expect(hit.isError).toBe(false);
    const hitValue = obj(hit.structuredContent);
    expect(hitValue).toMatchObject({ pkg: PKG, query: "wi-fi", found: true });
    expect(hitValue.toScreenId).toBeUndefined();
    expect(list(hitValue.steps)).toHaveLength(1);

    const unknownApp = await session.callTool(2, "ax_graph_path", {
      app: "NoSuchAppLabel",
      device: "device-1",
      toScreenId: "screen-b",
    });
    expect(unknownApp.isError).toBe(true);
    const unknownValue = obj(unknownApp.structuredContent);
    expect(unknownValue.code).toBe("not_found");
    expect(obj(unknownValue.untrusted).provenance).toBe("device-ui");
    expect(list(obj(unknownValue.untrusted).fields)).toContain("suggestions");

    const miss = await session.callTool(3, "ax_graph_path", {
      app: PKG,
      device: "device-1",
      fromScreenId: "screen-a",
      query: "no-such-control",
    });
    expect(miss.isError).toBe(false);
    expect(obj(miss.structuredContent)).toMatchObject({ found: false, steps: [] });
    expect(await session.end()).toBe(0);
    rmSync(dir, { recursive: true, force: true });
  }, 20000);

  test("uses the raw device key for lookup and sanitizes only the response", async () => {
    const fake = await bridge();
    const dir = mkdtempSync(join(tmpdir(), "axui-graph-"));
    saveGraph(graphFixture("dev\nice", PKG), { dir, persistLabels: true });
    const session = await initialized(fake, { AX_GRAPH_DIR: dir });

    const result = await session.callTool(1, "ax_graph_path", {
      app: PKG,
      device: "dev\nice",
      fromScreenId: "screen-a",
      toScreenId: "screen-b",
    });
    expect(result.isError).toBe(false);
    const value = obj(result.structuredContent);
    expect(value.device).toBe("dev ice");
    expect(value.found).toBe(true);
    expect(await session.end()).toBe(0);
    rmSync(dir, { recursive: true, force: true });
  }, 20000);

  test("requires toScreenId or query", async () => {
    const fake = await bridge();
    const session = await initialized(fake);
    const missing = await session.callTool(1, "ax_graph_path", {
      app: PKG,
      device: "device-1",
      fromScreenId: "screen-a",
    });
    expect(missing.isError).toBe(true);
    expect(errorBody(missing).code).toBe("bad_request");

    const empty = await session.callTool(2, "ax_graph_path", {
      app: PKG,
      device: "device-1",
      query: "   ",
    });
    expect(empty.isError).toBe(true);
    expect(errorBody(empty).code).toBe("bad_request");
    expect(await session.end()).toBe(0);
  }, 20000);

  test("ax_auto emitFlow returns flow and ax_graph_path reuses the warm graph", async () => {
    const fake = await bridge();
    const dir = mkdtempSync(join(tmpdir(), "axui-graph-"));
    const session = await initialized(fake, { AX_GRAPH_DIR: dir });
    fake.state.screen = "drawer";

    const auto = await session.callTool(1, "ax_auto", {
      goal: "click Wi-Fi",
      emitFlow: true,
      timeoutMs: 8000,
    });
    expect(auto.isError).toBe(false);
    const autoValue = obj(auto.structuredContent);
    const flow = obj(autoValue.flow);
    expect(list(flow.steps).length).toBeGreaterThan(0);
    expect(list(obj(autoValue.untrusted).fields)).toContain("flow");

    const appsBefore = fake.state.opLog.filter((op) => op === "apps").length;
    const path = await session.callTool(2, "ax_graph_path", { app: PKG, query: "button" });
    expect(path.isError).toBe(false);
    const pathValue = obj(path.structuredContent);
    expect(pathValue.ok).toBe(true);
    expect(pathValue.found).toBe(true);
    // Each graph path re-checks the live version; the shared graph itself stays in RAM.
    expect(fake.state.opLog.filter((op) => op === "apps").length).toBe(appsBefore + 1);

    const failed = await session.callTool(3, "ax_auto", {
      goal: "click NoSuchControl",
      emitFlow: true,
      maxScroll: 0,
      captureOnFail: false,
      timeoutMs: 3000,
    });
    expect(failed.isError).toBe(true);
    expect(obj(failed.structuredContent).flow).toBeUndefined();
    expect(await session.end()).toBe(0);
    rmSync(dir, { recursive: true, force: true });
  }, 20000);

  test("ax_auto emitFlow keeps flow text verbatim and marks it untrusted", async () => {
    const fake = await bridge();
    fake.state.focusedKey = "0.1";
    const session = await initialized(fake);
    const result = await session.callTool(1, "ax_auto", {
      steps: [{ action: "type", text: "a  b" }],
      dryRun: true,
      emitFlow: true,
    });
    expect(result.isError).toBe(false);
    const value = obj(result.structuredContent);
    expect(JSON.stringify(value.flow)).toContain("a  b");
    expect(list(obj(value.untrusted).fields)).toContain("flow");
    expect(await session.end()).toBe(0);
  });

  test("defaults fromScreenId with structural, label-aware, and variant resolution", async () => {
    const fake = await bridge();
    const dir = mkdtempSync(join(tmpdir(), "axui-graph-"));
    const liveTree = buildTree(fake.state);
    const graph: GraphFile = {
      schema: 1,
      device: "device-1",
      pkg: PKG,
      appVersion: ":",
      updatedAt: Date.now(),
      screens: [],
      edges: [],
    };
    const stored = recordScreen(graph, liveTree, { persistLabels: true });
    if (stored === undefined) throw new Error("live screen was not recorded");
    const structId = graphScreenIdOf(liveTree, false);
    const labelId = graphScreenIdOf(liveTree, true);
    expect(labelId).not.toBe(structId);
    expect(stored.id).toBe(labelId);
    graph.screens.push({
      id: "screen-b",
      fingerprint: "fp-b",
      pkg: PKG,
      activity: liveTree.activity,
      windowType: 0,
      labels: [],
      nodes: [],
      seen: 1,
      lastSeen: Date.now(),
    });
    graph.edges.push({
      from: stored.id,
      to: "screen-b",
      action: { kind: "click", gid: "abc123" },
      seen: 1,
      ok: 1,
      lastSeen: Date.now(),
    });
    saveGraph(graph, { dir, persistLabels: true });
    const session = await initialized(fake, { AX_GRAPH_DIR: dir });

    const result = await session.callTool(1, "ax_graph_path", {
      app: PKG,
      device: "device-1",
      toScreenId: "screen-b",
    });
    expect(result.isError).toBe(false);
    const value = obj(result.structuredContent);
    expect(value.fromScreenId).toBe(labelId);
    expect(value.found).toBe(true);
    const steps = list(value.steps).map(obj);
    expect(steps[0]).toMatchObject({ from: labelId, to: "screen-b" });
    expect(await session.end()).toBe(0);
    rmSync(dir, { recursive: true, force: true });
  }, 20000);

  test("variant fallback matches only the same package and activity", async () => {
    const fake = await bridge();
    const dir = mkdtempSync(join(tmpdir(), "axui-graph-"));
    const liveTree = buildTree(fake.state);
    const fp = screenFingerprint(liveTree, false);
    const now = Date.now();
    const graph: GraphFile = {
      schema: 1,
      device: "device-1",
      pkg: PKG,
      appVersion: ":",
      updatedAt: now,
      screens: [
        {
          id: "other-activity",
          fingerprint: "drifted",
          pkg: PKG,
          activity: "com.example.other.Main",
          windowType: 0,
          labels: [],
          nodes: [],
          seen: 1,
          lastSeen: now,
          variants: [fp],
        },
        {
          id: "same-activity",
          fingerprint: "drifted",
          pkg: PKG,
          activity: liveTree.activity,
          windowType: 0,
          labels: [],
          nodes: [],
          seen: 1,
          lastSeen: now,
          variants: [fp],
        },
        {
          id: "screen-b",
          fingerprint: "fp-b",
          pkg: PKG,
          activity: liveTree.activity,
          windowType: 0,
          labels: [],
          nodes: [],
          seen: 1,
          lastSeen: now,
        },
      ],
      edges: [
        {
          from: "same-activity",
          to: "screen-b",
          action: { kind: "click", gid: "abc123" },
          seen: 1,
          ok: 1,
          lastSeen: now,
        },
      ],
    };
    saveGraph(graph, { dir, persistLabels: true });
    const session = await initialized(fake, { AX_GRAPH_DIR: dir });

    const result = await session.callTool(1, "ax_graph_path", {
      app: PKG,
      device: "device-1",
      toScreenId: "screen-b",
    });
    expect(result.isError).toBe(false);
    const value = obj(result.structuredContent);
    expect(value.fromScreenId).toBe("same-activity");
    expect(value.found).toBe(true);
    expect(list(value.steps).map(obj)[0]).toMatchObject({ from: "same-activity", to: "screen-b" });
    expect(await session.end()).toBe(0);
    rmSync(dir, { recursive: true, force: true });
  }, 20000);

  test("reports found:true with no steps when already at the target", async () => {
    const fake = await bridge();
    const dir = mkdtempSync(join(tmpdir(), "axui-graph-"));
    saveGraph(graphFixture("device-1", PKG), { dir, persistLabels: true });
    const session = await initialized(fake, { AX_GRAPH_DIR: dir });

    const result = await session.callTool(1, "ax_graph_path", {
      app: PKG,
      device: "device-1",
      fromScreenId: "screen-b",
      toScreenId: "screen-b",
    });
    expect(result.isError).toBe(false);
    expect(obj(result.structuredContent)).toMatchObject({ found: true, steps: [] });
    expect(await session.end()).toBe(0);
    rmSync(dir, { recursive: true, force: true });
  }, 20000);

  test("rejects wrong-typed and oversized string arguments", async () => {
    const fake = await bridge();
    const session = await initialized(fake);
    const base = { app: PKG, fromScreenId: "screen-a", toScreenId: "screen-b" };
    const bad = [{ app: 1 }, { device: true }, { fromScreenId: {} }, { toScreenId: 42 }, { query: null }];
    let id = 1;
    for (const extra of bad) {
      const result = await session.callTool(id++, "ax_graph_path", { ...base, ...extra });
      expect(result.isError).toBe(true);
      const body = errorBody(result);
      expect(body.code).toBe("bad_request");
      expect(obj(body.untrusted).provenance).toBe("device-ui");
      expect(list(obj(body.untrusted).fields)).toEqual(["error"]);
    }
    const longApp = await session.callTool(id, "ax_graph_path", {
      app: "x".repeat(257),
      toScreenId: "screen-b",
    });
    expect(longApp.isError).toBe(true);
    expect(errorBody(longApp).code).toBe("bad_request");
    expect(await session.end()).toBe(0);
  }, 20000);

  test("invalidates a graph recorded for another app version", async () => {
    const fake = await bridge();
    const dir = mkdtempSync(join(tmpdir(), "axui-graph-"));
    const graph = graphFixture("device-1", PKG);
    graph.appVersion = "stale";
    saveGraph(graph, { dir, persistLabels: true });
    const session = await initialized(fake, { AX_GRAPH_DIR: dir });

    const result = await session.callTool(1, "ax_graph_path", {
      app: PKG,
      device: "device-1",
      fromScreenId: "screen-a",
      toScreenId: "screen-b",
    });
    expect(result.isError).toBe(false);
    expect(obj(result.structuredContent)).toMatchObject({ found: false, steps: [] });
    expect(await session.end()).toBe(0);
    rmSync(dir, { recursive: true, force: true });
  }, 20000);

  test("ax_auto and ax_flow declare and accept graph/persistLabels", async () => {
    const fake = await bridge();
    const session = await initialized(fake);
    const listed = await session.request(1, "tools/list");
    const tools = new Map(
      list(obj(listed.result).tools).map((entry) => {
        const tool = obj(entry);
        return [String(tool.name), tool] as const;
      }),
    );
    for (const name of ["ax_auto", "ax_flow"]) {
      const props = obj(obj(tools.get(name)?.inputSchema).properties);
      expect(obj(props.graph).type).toBe("boolean");
      expect(obj(props.persistLabels).type).toBe("boolean");
    }

    const plan = await session.callTool(2, "ax_auto", {
      goal: "click Login",
      dryRun: true,
      graph: false,
      persistLabels: true,
    });
    expect(plan.isError).toBe(false);
    expect(await session.end()).toBe(0);
  }, 20000);
});

describe("ax_auto destructive gates, task mode, and package session", () => {
  test("Russian destructive keywords require confirm:true in ax_act and ax_auto", async () => {
    const fake = await bridge();
    const session = await initialized(fake);
    let id = 2;
    for (const word of ["удалить", "оплатить", "сбросить"]) {
      const act = await session.callTool(id++, "ax_act", { action: "click", target: { text: word } });
      expect(act.isError).toBe(true);
      const actBody = errorBody(act);
      expect(actBody.code).toBe("confirmation_required");
      expect(obj(actBody.retry)).toMatchObject({ action: "click", confirm: true });

      const goal = await session.callTool(id++, "ax_auto", { goal: `click ${word}` });
      expect(goal.isError).toBe(true);
      expect(errorBody(goal).code).toBe("confirmation_required");

      const steps = await session.callTool(id++, "ax_auto", {
        steps: [{ action: "click", target: word }],
      });
      expect(steps.isError).toBe(true);
      expect(errorBody(steps).code).toBe("confirmation_required");
    }
    const guard = await session.callTool(id++, "ax_auto", {
      steps: [{ action: "click", target: "OK" }],
      guards: [{ sel: [{ text: "Удалить" }], action: "click" }],
    });
    expect(guard.isError).toBe(true);
    expect(errorBody(guard).code).toBe("confirmation_required");
    expect(fake.state.lastAction).toBeNull();
    expect(await session.end()).toBe(0);
  }, 20000);

  test("an id-selected Russian button is gated by its on-screen label", async () => {
    const fake = await bridge();
    fake.state.screen = "destructive";
    const session = await initialized(fake);
    const target = { selector: [{ id: "ru-confirm-btn" }] };

    const gated = await session.callTool(2, "ax_act", { action: "click", target });
    expect(gated.isError).toBe(true);
    expect(errorBody(gated).code).toBe("confirmation_required");
    expect(fake.state.lastAction).toBeNull();

    const allowed = await session.callTool(3, "ax_act", { action: "click", target, confirm: true });
    expect(allowed.isError).toBe(false);
    expect(fake.state.lastAction).toBe("click:Удалить");
    expect(await session.end()).toBe(0);
  }, 20000);

  test("ax_auto beforeAct catches a resolved Russian label when the step target is innocent", async () => {
    const fake = await bridge();
    fake.state.screen = "destructive";
    const session = await initialized(fake);
    const result = await session.callTool(2, "ax_auto", {
      steps: [{ action: "click", target: "item" }],
      aliases: { item: "Удалить" },
      captureOnFail: false,
      maxScroll: 0,
    });
    expect(result.isError).toBe(true);
    const body = errorBody(result);
    expect(body.code).toBe("confirmation_required");
    expect(String(body.error)).toContain("Удалить");
    expect(fake.state.lastAction).toBeNull();
    expect(await session.end()).toBe(0);
  }, 20000);

  test("task mode returns done and its structured result passes DO_SCHEMA", async () => {
    const fake = await bridge();
    const session = await initialized(fake);
    const listed = await session.request(2, "tools/list", {});
    const autoTool = list(obj(listed.result).tools)
      .map(obj)
      .find((tool) => tool.name === "ax_auto");
    const schema = obj(autoTool?.outputSchema);
    expect(schema.type).toBe("object");

    fake.state.screen = "welcome";
    const result = await session.callTool(3, "ax_auto", {
      goal: "click Logout",
      until: { text: "Login" },
      maxAttempts: 2,
      guards: [{ sel: [{ text: "Logout" }], action: "click" }],
      inspect: true,
      captureOnFail: false,
    });
    expect(result.isError).toBe(false);
    const doc = obj(result.structuredContent);
    expect(doc.ok).toBe(true);
    expect(doc.done).toBe(true);
    expect(obj(doc.snapshot).pkg).toBe(PKG);
    expect(list(obj(doc.untrusted).fields)).toContain("snapshot");
    expect(validateAgainst(doc, schema, schema)).toBeNull();
    expect<string>(fake.state.screen).toBe("login");
    expect(await session.end()).toBe(0);
  }, 20000);

  test("explore defaults to true and explore:false disables the drawer probe", async () => {
    const fake = await bridge();
    const session = await initialized(fake);

    fake.state.screen = "drawer";
    const byDefault = await session.callTool(2, "ax_auto", { goal: "click Wi-Fi" });
    expect(byDefault.isError).toBe(false);
    const doc = obj(byDefault.structuredContent);
    expect(doc.ok).toBe(true);
    expect(list(obj(list(doc.steps)[0]).warnings).join(" ")).toContain(
      'opened hidden container "More options" to find "Wi-Fi"',
    );
    expect<string>(fake.state.screen).toBe("welcome");

    fake.state.screen = "drawer";
    fake.state.lastAction = null;
    const disabled = await session.callTool(3, "ax_auto", {
      goal: "click Wi-Fi",
      explore: false,
      maxScroll: 0,
      captureOnFail: false,
      timeoutMs: 8000,
    });
    expect(disabled.isError).toBe(true);
    expect<string>(fake.state.screen).toBe("drawer");
    expect(fake.state.lastAction).not.toBe("click:More options");
    expect(await session.end()).toBe(0);
  }, 20000);

  test("session cache reuses aliases for the same package and isolates them", async () => {
    const fake = await bridge();
    const session = await initialized(fake);
    await session.callTool(2, "ax_inspect", {});

    fake.state.screen = "welcome";
    const first = await session.callTool(3, "ax_auto", {
      goal: "click выйти",
      aliases: { выйти: "Logout" },
    });
    expect(first.isError).toBe(false);
    expect<string>(fake.state.screen).toBe("login");

    fake.state.screen = "welcome";
    const reused = await session.callTool(4, "ax_auto", { goal: "click выйти" });
    expect(reused.isError).toBe(false);
    expect<string>(fake.state.screen).toBe("login");

    const isolated = await session.callTool(5, "ax_auto", {
      app: "com.other.app",
      goal: "click выйти",
      maxScroll: 0,
      captureOnFail: false,
      timeoutMs: 8000,
    });
    expect(isolated.isError).toBe(true);
    expect(await session.end()).toBe(0);
  }, 20000);
});

describe("ax_auto review hardening", () => {
  test("an app label never reuses another package's aliases or poisons its cache", async () => {
    const fake = await bridge();
    const session = await initialized(fake);
    fake.state.screen = "draweropen";
    await session.callTool(2, "ax_inspect", {});
    const seeded = await session.callTool(3, "ax_auto", {
      goal: "click go",
      aliases: { go: "Wi-Fi" },
    });
    expect(seeded.isError).toBe(false);
    expect<string>(fake.state.screen).toBe("welcome");

    fake.state.screen = "settings";
    fake.state.lastAction = null;
    const settings = await session.callTool(4, "ax_auto", {
      app: "Settings",
      goal: "click go",
      maxScroll: 0,
      captureOnFail: false,
    });
    expect(settings.isError).toBe(true);
    expect(fake.state.lastAction).not.toBe("click:Wi-Fi");

    fake.state.pkg = PKG;
    fake.state.screen = "draweropen";
    fake.state.lastAction = null;
    await session.callTool(5, "ax_inspect", {});
    const reused = await session.callTool(6, "ax_auto", { goal: "click go" });
    expect(reused.isError).toBe(false);
    expect<string>(fake.state.screen).toBe("welcome");
    expect(await session.end()).toBe(0);
  }, 20000);

  test("a goal that opens an app updates lastPkg and caches fresh-session aliases", async () => {
    const fake = await bridge();
    const session = await initialized(fake);
    fake.state.screen = "login";
    fake.state.launchScreen = "welcome";
    const opened = await session.callTool(2, "ax_auto", {
      goal: "open com.android.settings; click выйти",
      aliases: { выйти: "Logout" },
    });
    expect(opened.isError).toBe(false);
    expect<string>(fake.state.pkg).toBe(SETTINGS);

    fake.state.screen = "welcome";
    const reused = await session.callTool(3, "ax_auto", { goal: "click выйти" });
    expect(reused.isError).toBe(false);
    expect<string>(fake.state.screen).toBe("login");
    expect(await session.end()).toBe(0);
  }, 20000);

  test("unknown until fields and unknown condition keys are bad_request", async () => {
    const fake = await bridge();
    const session = await initialized(fake);
    const unknownField = await session.callTool(2, "ax_auto", {
      goal: "click Wi-Fi",
      until: { text: "Login", pakage: "com.example.app" },
    });
    expect(unknownField.isError).toBe(true);
    expect(errorBody(unknownField).code).toBe("bad_request");

    const unknownCondition = await session.callTool(3, "ax_auto", {
      goal: "click Wi-Fi",
      until: { sel: [{ txet: "Login" }] },
    });
    expect(unknownCondition.isError).toBe(true);
    expect(errorBody(unknownCondition).code).toBe("bad_request");

    const unknownGuard = await session.callTool(4, "ax_auto", {
      steps: [{ action: "click", target: "OK" }],
      guards: [{ sel: [{ bogus: true }], action: "click" }],
    });
    expect(unknownGuard.isError).toBe(true);
    expect(errorBody(unknownGuard).code).toBe("bad_request");
    expect(await session.end()).toBe(0);
  }, 20000);

  test("until_not_met failure output passes DO_SCHEMA", async () => {
    const fake = await bridge();
    const session = await initialized(fake);
    const listed = await session.request(2, "tools/list", {});
    const autoTool = list(obj(listed.result).tools)
      .map(obj)
      .find((tool) => tool.name === "ax_auto");
    const schema = obj(autoTool?.outputSchema);

    fake.state.screen = "welcome";
    const failed = await session.callTool(3, "ax_auto", {
      goal: "wait 10",
      until: { text: "Never" },
      maxAttempts: 1,
      captureOnFail: false,
    });
    expect(failed.isError).toBe(true);
    const doc = obj(failed.structuredContent);
    expect(doc.ok).toBe(false);
    expect(doc.done).toBe(false);
    expect(doc.code).toBe("until_not_met");
    expect(validateAgainst(doc, schema, schema)).toBeNull();
    expect(await session.end()).toBe(0);
  }, 20000);

  test("nested destructive selector strings are caught pre-flight", async () => {
    const fake = await bridge();
    const session = await initialized(fake);
    let id = 2;
    for (const sel of [[{ not: { text: "Удалить" } }], [{ hasChild: { text: "Оплатить" } }]]) {
      const res = await session.callTool(id++, "ax_act", {
        action: "click",
        target: { selector: sel },
      });
      expect(res.isError).toBe(true);
      expect(errorBody(res).code).toBe("confirmation_required");
    }
    const guard = await session.callTool(id++, "ax_auto", {
      steps: [{ action: "click", target: "OK" }],
      guards: [{ sel: [{ within: { hasChild: { text: "Сбросить" } } }], action: "click" }],
    });
    expect(guard.isError).toBe(true);
    expect(errorBody(guard).code).toBe("confirmation_required");
    expect(fake.state.lastAction).toBeNull();
    expect(await session.end()).toBe(0);
  }, 20000);
});

describe("ax_auto mid-goal app opens", () => {
  test("opening an app mid-goal neither leaks prior aliases nor caches under the old package", async () => {
    const fake = await bridge();
    const session = await initialized(fake);
    fake.state.screen = "welcome";
    await session.callTool(2, "ax_inspect", {});
    const seeded = await session.callTool(3, "ax_auto", {
      goal: "click выйти",
      aliases: { выйти: "Logout" },
    });
    expect(seeded.isError).toBe(false);
    expect<string>(fake.state.screen).toBe("login");

    fake.state.pkg = PKG;
    fake.state.screen = "welcome";
    fake.state.launchScreen = "welcome";
    fake.state.lastAction = null;
    const leaked = await session.callTool(4, "ax_auto", {
      goal: "wait 10; open com.android.settings; click выйти",
      maxScroll: 0,
      captureOnFail: false,
    });
    expect(leaked.isError).toBe(true);
    expect(fake.state.lastAction).not.toBe("click:Logout");

    fake.state.pkg = PKG;
    fake.state.screen = "welcome";
    await session.callTool(5, "ax_inspect", {});
    const opened = await session.callTool(6, "ax_auto", {
      goal: "wait 10; open com.android.settings; click выйти",
      aliases: { выйти: "Logout" },
    });
    expect(opened.isError).toBe(false);
    expect<string>(fake.state.pkg).toBe(SETTINGS);

    fake.state.screen = "welcome";
    const reused = await session.callTool(7, "ax_auto", { goal: "click выйти" });
    expect(reused.isError).toBe(false);
    expect<string>(fake.state.screen).toBe("login");
    expect(await session.end()).toBe(0);
  }, 20000);
});

describe("ax_auto alias cache coexistence and early failure", () => {
  test("an explicit app plus a goal open does not reuse the app's cached aliases", async () => {
    const fake = await bridge();
    const session = await initialized(fake);
    fake.state.pkg = SETTINGS;
    fake.state.screen = "welcome";
    await session.callTool(2, "ax_inspect", {});
    const seeded = await session.callTool(3, "ax_auto", {
      goal: "click выйти",
      aliases: { выйти: "Logout" },
    });
    expect(seeded.isError).toBe(false);

    fake.state.launchScreen = "welcome";
    fake.state.pkg = SETTINGS;
    fake.state.screen = "welcome";
    fake.state.lastAction = null;
    const coexisting = await session.callTool(4, "ax_auto", {
      app: "com.android.settings",
      goal: "open com.example.app; click выйти",
      maxScroll: 0,
      captureOnFail: false,
    });
    expect(coexisting.isError).toBe(true);
    expect(fake.state.lastAction).not.toBe("click:Logout");
    expect<string>(fake.state.pkg).toBe(PKG);
    expect(await session.end()).toBe(0);
  }, 20000);

  test("an early failure before the open never caches aliases under the prior package", async () => {
    const fake = await bridge();
    const session = await initialized(fake);
    fake.state.pkg = PKG;
    fake.state.screen = "welcome";
    await session.callTool(2, "ax_inspect", {});
    const failed = await session.callTool(3, "ax_auto", {
      goal: "click zzzz-not-a-widget; open com.android.settings; click выйти",
      aliases: { выйти: "Logout" },
      maxScroll: 0,
      captureOnFail: false,
    });
    expect(failed.isError).toBe(true);
    expect(fake.state.lastAction).not.toBe("click:Logout");

    fake.state.screen = "welcome";
    fake.state.lastAction = null;
    const polluted = await session.callTool(4, "ax_auto", {
      goal: "click выйти",
      maxScroll: 0,
      captureOnFail: false,
    });
    expect(polluted.isError).toBe(true);
    expect(fake.state.lastAction).not.toBe("click:Logout");
    expect(await session.end()).toBe(0);
  }, 20000);
});

describe("ax_auto until short-circuit before open", () => {
  test("a pre-satisfied until does not cache aliases for an unopened app", async () => {
    const fake = await bridge();
    const session = await initialized(fake);
    fake.state.pkg = PKG;
    fake.state.screen = "login";
    await session.callTool(2, "ax_inspect", {});
    const short = await session.callTool(3, "ax_auto", {
      goal: "open com.android.settings; click выйти",
      aliases: { выйти: "Logout" },
      until: { text: "Login" },
      maxAttempts: 1,
    });
    expect(short.isError).toBe(false);
    const doc = obj(short.structuredContent);
    expect(doc.done).toBe(true);
    expect(list(doc.steps)).toHaveLength(0);

    fake.state.screen = "welcome";
    fake.state.lastAction = null;
    const reused = await session.callTool(4, "ax_auto", {
      goal: "click выйти",
      maxScroll: 0,
      captureOnFail: false,
    });
    expect(reused.isError).toBe(true);
    expect(fake.state.lastAction).not.toBe("click:Logout");
    expect(await session.end()).toBe(0);
  }, 20000);
});

describe("ax_auto initial app launch is not a segment open", () => {
  test("until satisfied after the app launch does not cache aliases for the unopened goal app", async () => {
    const fake = await bridge();
    const session = await initialized(fake);
    fake.state.pkg = PKG;
    fake.state.screen = "welcome";
    fake.state.launchScreen = "login";
    const run = await session.callTool(2, "ax_auto", {
      app: "com.android.settings",
      goal: "wait 10; open com.example.app; click выйти",
      aliases: { выйти: "Logout" },
      until: { text: "Login" },
      maxAttempts: 1,
    });
    expect(run.isError).toBe(false);
    const doc = obj(run.structuredContent);
    expect(doc.done).toBe(true);
    const steps = list(doc.steps).map(obj);
    expect(steps.map((step) => step.action)).toEqual(["open"]);
    expect(steps[0]?.target).toBe(SETTINGS);

    fake.state.screen = "welcome";
    fake.state.lastAction = null;
    const reused = await session.callTool(3, "ax_auto", {
      goal: "click выйти",
      maxScroll: 0,
      captureOnFail: false,
    });
    expect(reused.isError).toBe(true);
    expect(fake.state.lastAction).not.toBe("click:Logout");
    expect(await session.end()).toBe(0);
  }, 20000);
});
