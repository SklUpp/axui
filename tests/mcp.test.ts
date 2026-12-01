import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PKG, startFakeBridge, type FakeBridge } from "./fake-device.ts";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const BASE_ENV = process.env as Record<string, string | undefined>;

function envFor(bridge: FakeBridge): Record<string, string | undefined> {
  return {
    ...BASE_ENV,
    AX_URL: bridge.url,
    AX_TOKEN: bridge.token,
    AX_CONFIG_DIR: mkdtempSync(join(tmpdir(), "axui-mcp-")),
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
interface SpawnedProcess {
  kill(): void;
}
const procs: SpawnedProcess[] = [];

async function bridge(): Promise<FakeBridge> {
  const fake = startFakeBridge();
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
  for (const fake of bridges.splice(0)) fake.stop();
});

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
  test("handshake, tools, structured results, images, cancellation, and errors", async () => {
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
    const callTool = async (id: number, name: string, args: Record<string, unknown>): Promise<unknown> => {
      const result = await callToolResult(id, name, args);
      const first = obj(list(result.content)[0]);
      if (typeof first.text !== "string") throw new Error("tool content is not text");
      return JSON.parse(first.text) as unknown;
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
    expect(typeof initResult.instructions).toBe("string");
    expect((initResult.instructions as string).length).toBeGreaterThan(0);
    const serverInfo = obj(initResult.serverInfo);
    expect(serverInfo.name).toBe("axui");
    expect(serverInfo.version).toBe("0.1.0");

    // notifications/initialized produces no response; a following ping does.
    await send({ jsonrpc: "2.0", method: "notifications/initialized" });
    const ping = await request(2, "ping");
    expect(ping.result).toEqual({});

    const tools = await request(3, "tools/list");
    const toolDefs = list(obj(tools.result).tools).map(obj);
    const names = toolDefs.map((tool) => String(tool.name));
    expect(names).toHaveLength(19);
    for (const name of [
      "ax_screen",
      "ax_analyze",
      "ax_do",
      "ax_tree",
      "ax_find",
      "ax_click",
      "ax_type",
      "ax_wait",
      "ax_screenshot",
      "ax_idle",
      "ax_act",
      "ax_windows",
      "ax_off",
      "ax_lock",
    ]) {
      expect(names).toContain(name);
    }
    for (const tool of toolDefs) {
      expect(typeof tool.title).toBe("string");
      expect((tool.title as string).length).toBeGreaterThan(0);
      const ann = obj(tool.annotations);
      expect(typeof ann.readOnlyHint).toBe("boolean");
      expect(typeof ann.destructiveHint).toBe("boolean");
      expect(typeof ann.idempotentHint).toBe("boolean");
      expect(typeof ann.openWorldHint).toBe("boolean");
      expect(obj(tool.outputSchema).type).toBe("object");
    }
    const byName = new Map(toolDefs.map((tool) => [String(tool.name), tool]));
    for (const tool of toolDefs) schemas.set(String(tool.name), obj(tool.outputSchema));
    expect(obj(byName.get("ax_screen")?.annotations).readOnlyHint).toBe(true);
    expect(obj(byName.get("ax_act")?.annotations).destructiveHint).toBe(true);
    expect(obj(byName.get("ax_act")?.annotations).idempotentHint).toBe(false);
    expect(obj(byName.get("ax_launch")?.annotations).destructiveHint).toBe(false);
    expect(obj(byName.get("ax_launch")?.annotations).idempotentHint).toBe(false);
    expect(obj(byName.get("ax_screenshot")?.annotations).readOnlyHint).toBe(false);
    expect(obj(byName.get("ax_screenshot")?.annotations).destructiveHint).toBe(true);
    expect(obj(byName.get("ax_off")?.annotations)).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(obj(byName.get("ax_lock")?.annotations)).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
    for (const name of ["ax_status", "ax_windows", "ax_idle"]) {
      expect(obj(byName.get(name)?.annotations).openWorldHint).toBe(false);
    }
    expect(obj(byName.get("ax_screen")?.annotations).openWorldHint).toBe(true);

    const screenResult = await callToolResult(4, "ax_screen", {});
    const screen = obj(JSON.parse(String(obj(list(screenResult.content)[0]).text)));
    expect(screen.pkg).toBe(PKG);
    expect(obj(screenResult.structuredContent)).toEqual(screen);
    const nodes = list(screen.nodes).map(obj);
    expect(nodes.length).toBeGreaterThan(0);
    expect(nodes.some((node) => node.key === "0.3" && node.label === "Login")).toBe(true);

    const analyzeResult = await callToolResult(60, "ax_analyze", { query: "Login" });
    const analysis = obj(analyzeResult.structuredContent);
    expect(analysis.mode).toBe("analyze");
    expect(list(analysis.matches).length).toBeGreaterThan(0);
    expect(obj(list(analysis.matches)[0]).recommendedKind).toBe("text");

    const dryOut = await callToolResult(61, "ax_do", {
      steps: [
        { action: "open", app: PKG },
        { action: "click", target: "Login" },
      ],
      dryRun: true,
    });
    const dry = obj(dryOut.structuredContent);
    expect(dry.ok).toBe(true);
    expect(list(dry.steps)).toHaveLength(2);
    expect(typeof obj(list(dryOut.content)[0]).text).toBe("string");
    expect(obj(list(dryOut.content)[0]).text).not.toStartWith("{");

    const ranOut = await callToolResult(62, "ax_do", {
      steps: [
        { action: "open", app: PKG },
        { action: "type", target: "username", text: "bob" },
        { action: "click", target: "Login" },
      ],
      timeoutMs: 30000,
    });
    const ran = obj(ranOut.structuredContent);
    expect(ran.ok).toBe(true);
    expect(list(ran.steps)).toHaveLength(3);
    for (const step of list(ran.steps).map(obj)) expect(step.verified).toBe(true);
    await callToolResult(66, "ax_launch", { app: PKG });
    fake.state.fields = { username: "", password: "" };

    const planBad = await toolError(63, "ax_do", { steps: [{ action: "explode" }] });
    expect(planBad.code).toBe("bad_request");
    const focusedDry = await callToolResult(67, "ax_do", { steps: [{ action: "type", text: "hello" }], dryRun: true });
    expect(obj(focusedDry.structuredContent).ok).toBe(true);
    const kept = await callToolResult(68, "ax_do", {
      steps: [{ action: "open", app: PKG }],
      dryRun: true,
      keep: true,
    });
    const keptPath = String(obj(kept.structuredContent).flowPath ?? "");
    expect(keptPath).not.toBe("");
    expect(existsSync(keptPath)).toBe(true);
    expect(obj(list(obj(kept.structuredContent).steps)[0]).verified).toBe(true);
    expect(String(obj(list(kept.content)[0]).text)).toContain(keptPath);
    rmSync(dirname(keptPath), { recursive: true, force: true });
    const doFailed = await toolError(69, "ax_do", { goal: "click absent", maxScroll: 0, timeoutMs: 2000 });
    expect(doFailed.code).toBe("not_found");
    const doBoth = await toolError(64, "ax_do", { goal: "click Login", steps: [{ action: "click", target: "Login" }] });
    expect(doBoth.code).toBe("bad_request");

    const lockOn = await callToolResult(70, "ax_lock", { on: true, message: "mcp", timeoutMs: 60000 });
    expect(obj(lockOn.structuredContent)).toMatchObject({ locked: true, overlay: "accessibility" });
    const lockOff = await callToolResult(71, "ax_lock", { on: false });
    expect(obj(lockOff.structuredContent)).toEqual({ locked: false, overlay: null });
    const doLocked = await callToolResult(72, "ax_do", {
      steps: [{ action: "open", app: PKG }],
      lock: true,
    });
    expect(obj(doLocked.structuredContent).ok).toBe(true);
    expect(fake.state.lock).toBeNull();
    const lockBad = await toolError(73, "ax_lock", { message: "missing on" });
    expect(lockBad.code).toBe("bad_request");

    const analyzeBad = await toolError(65, "ax_analyze", { query: "  " });
    expect(analyzeBad.code).toBe("bad_request");

    const findResult = await callToolResult(5, "ax_find", { text: "Sign in" });
    const found = list(JSON.parse(String(obj(list(findResult.content)[0]).text))).map(obj);
    expect(found).toHaveLength(1);
    expect(found[0]?.key).toBe("0.0");
    // Array payloads stay arrays in text content and are wrapped in structuredContent.
    expect(list(obj(findResult.structuredContent).items)).toHaveLength(1);

    const clicked = obj(await callTool(6, "ax_click", { text: "Login" }));
    expect(clicked).toMatchObject({ ok: true, action: "click", key: "0.3", text: "Login" });

    const idle = obj(await callTool(7, "ax_idle", { timeoutMs: 500, quietMs: 100 }));
    expect(idle.stable).toBe(true);
    expect(String(idle.hash)).toHaveLength(16);

    const winResult = await callToolResult(8, "ax_windows", {});
    const win = obj(winResult.structuredContent);
    expect(win.activeId).toBe(1);
    expect(list(win.windows).length).toBeGreaterThan(0);

    const acted = obj(await callTool(9, "ax_act", { action: "click", key: "0.3" }));
    expect(obj(acted.acted).key).toBe("0.3");
    expect(acted.verified).toBe(true);

    const actedBySelector = obj(
      await callTool(10, "ax_act", { action: "click", text: "Login", verifyPkg: PKG }),
    );
    expect(obj(actedBySelector.acted).key).toBe("0.3");
    expect(actedBySelector.verified).toBe(true);

    const actConflict = await toolError(11, "ax_act", { action: "click", key: "0.3", text: "Login" });
    expect(actConflict.code).toBe("bad_request");
    const actMissingTarget = await toolError(12, "ax_act", { action: "click" });
    expect(actMissingTarget.code).toBe("bad_request");
    const actBadAction = await toolError(13, "ax_act", { action: "explode", key: "0.3" });
    expect(actBadAction.code).toBe("bad_request");

    const shot = await callToolResult(14, "ax_screenshot", {});
    const shotContent = list(shot.content).map(obj);
    expect(shotContent[0]?.type).toBe("image");
    expect(shotContent[0]?.mimeType).toBe("image/png");
    expect(String(shotContent[0]?.data)).toStartWith("iVBORw0KGgo");
    expect(shotContent[1]?.type).toBe("text");
    const shotMeta = obj(shot.structuredContent);
    expect(typeof shotMeta.bytes).toBe("number");
    expect(shotMeta.path).toBeUndefined();
    expect(JSON.parse(String(shotContent[1]?.text))).toEqual(shotMeta);

    const shotPath = join(mkdtempSync(join(tmpdir(), "axui-mcp-shot-")), "shot.png");
    const shotSaved = await callToolResult(15, "ax_screenshot", { path: shotPath });
    const savedMeta = obj(shotSaved.structuredContent);
    expect(savedMeta.path).toBe(shotPath);
    const png = new Uint8Array(await Bun.file(shotPath).arrayBuffer());
    expect(png[0]).toBe(0x89);
    expect(png.length).toBe(savedMeta.bytes as number);

    const unknown = await request(16, "tools/call", { name: "nope", arguments: {} });
    expect(obj(unknown.error).code).toBe(-32602);

    const badMethod = await request(17, "does/not/exist");
    expect(obj(badMethod.error).code).toBe(-32601);

    const emptyFind = await toolError(18, "ax_find", {});
    expect(emptyFind.code).toBe("bad_request");

    const mixedClick = await toolError(19, "ax_click", { key: "0.3", xy: [10, 20] });
    expect(mixedClick.code).toBe("bad_request");

    const selectorClick = await toolError(20, "ax_click", { key: "0.3", text: "Login" });
    expect(selectorClick.code).toBe("bad_request");

    const badMax = await toolError(21, "ax_screen", { max: -1 });
    expect(badMax.code).toBe("bad_request");

    const missingText = await toolError(22, "ax_type", {});
    expect(missingText.code).toBe("bad_request");

    const treeFullResult = await callToolResult(40, "ax_tree", {});
    const treeFull = obj(treeFullResult.structuredContent);
    expect(treeFull.pkg).toBe(PKG);
    expect(typeof obj(treeFull.root).sid).toBe("string");
    expect(JSON.parse(String(obj(list(treeFullResult.content)[0]).text))).toEqual(treeFull);

    const treeBriefResult = await callToolResult(41, "ax_tree", { brief: true });
    const treeBriefText = list(JSON.parse(String(obj(list(treeBriefResult.content)[0]).text)));
    const treeBriefItems = list(obj(treeBriefResult.structuredContent).items);
    expect(treeBriefItems.length).toBeGreaterThan(0);
    expect(treeBriefItems.length).toBe(treeBriefText.length);
    expect(typeof obj(treeBriefItems[0]).label).toBe("string");

    const findBriefResult = await callToolResult(42, "ax_find", { text: "Login", brief: true });
    const findBrief = list(obj(findBriefResult.structuredContent).items).map(obj);
    expect(findBrief).toHaveLength(1);
    expect(findBrief[0]?.label).toBe("Login");

    const appsResult = await callToolResult(43, "ax_apps", {});
    const appsText = list(JSON.parse(String(obj(list(appsResult.content)[0]).text))).map(obj);
    const appsStructured = list(obj(appsResult.structuredContent).items).map(obj);
    expect(appsStructured).toHaveLength(2);
    expect(appsStructured.map((app) => app.pkg)).toEqual(appsText.map((app) => app.pkg));
    expect(appsStructured.some((app) => app.label === "Settings")).toBe(true);

    const statusResult = await callToolResult(44, "ax_status", {});
    const status = obj(statusResult.structuredContent);
    expect(status.ok).toBe(true);
    expect(obj(status.service).connected).toBe(true);
    expect(JSON.parse(String(obj(list(statusResult.content)[0]).text))).toEqual(status);

    const keyed = obj(await callTool(45, "ax_key", { name: "home" }));
    expect(keyed).toEqual({ ok: true, action: "key", name: "home" });

    const swiped = obj(await callTool(46, "ax_swipe", { x1: 1, y1: 2, x2: 3, y2: 4, ms: 50 }));
    expect(swiped).toMatchObject({ ok: true, action: "swipe" });
    expect(typeof swiped.ms).toBe("number");

    const unverified = obj(
      await callTool(47, "ax_act", { action: "click", key: "0.3", verifyText: "definitely-absent" }),
    );
    expect(unverified.verified).toBe(false);

    const firstIdem = obj(await callTool(48, "ax_act", { action: "click", key: "0.3", idem: "idem-x" }));
    expect(firstIdem.deduped).toBeUndefined();
    const secondIdem = obj(await callTool(49, "ax_act", { action: "click", key: "0.3", idem: "idem-x" }));
    expect(secondIdem.deduped).toBe(true);

    const typed = obj(await callTool(50, "ax_type", { id: "username", text: "bob" }));
    expect(typed).toMatchObject({ ok: true, action: "type", text: "bob" });

    await callToolResult(55, "ax_click", { key: "0.1" });
    const focusedTypedResult = await callToolResult(56, "ax_type", { text: "focused text" });
    const focusedTyped = obj(focusedTypedResult.structuredContent);
    expect(focusedTyped).toMatchObject({ ok: true, action: "type", text: "focused text" });
    expect(focusedTyped.key === undefined || typeof focusedTyped.key === "string").toBe(true);

    const treeSchema = obj(byName.get("ax_tree")?.outputSchema);
    const normalTree = {
      pkg: PKG,
      activity: "com.example.app/.Main",
      screen: { width: 1080, height: 2400 },
      rotation: 0,
      ts: 1,
      hash: "0123456789abcdef",
      root: { key: "", sid: "", cls: "android.widget.FrameLayout", text: "", desc: "", bounds: [0, 0, 0, 0], children: [] },
    };
    expect(validateAgainst(normalTree, treeSchema, treeSchema)).toBeNull();
    expect(validateAgainst({ ...normalTree, root: {} }, treeSchema, treeSchema)).toBeNull();
    expect(validateAgainst({ pkg: PKG }, treeSchema, treeSchema)).not.toBeNull();
    expect(validateAgainst({ ...normalTree, root: { junk: 1 } }, treeSchema, treeSchema)).not.toBeNull();
    const findSchema = obj(byName.get("ax_find")?.outputSchema);
    expect(validateAgainst({ items: [{}] }, findSchema, findSchema)).not.toBeNull();

    // ax_type.key is optional but must be a string: the old `key: null` shape fails.
    const typeSchema = obj(byName.get("ax_type")?.outputSchema);
    const typeBase = { ok: true, action: "type", text: "x", ms: 1 };
    expect(validateAgainst(typeBase, typeSchema, typeSchema)).toBeNull();
    expect(validateAgainst({ ...typeBase, key: "0.1" }, typeSchema, typeSchema)).toBeNull();
    expect(validateAgainst({ ...typeBase, key: null }, typeSchema, typeSchema)).not.toBeNull();

    const hugeMax = await toolError(57, "ax_screen", { max: 1000001 });
    expect(hugeMax.code).toBe("bad_request");
    const deepTree = await toolError(58, "ax_tree", { depth: 1001 });
    expect(deepTree.code).toBe("bad_request");

    const waitedOk = await callToolResult(59, "ax_wait", { text: "Login", timeoutMs: 2000, intervalMs: 50 });
    expect(obj(waitedOk.structuredContent)).toMatchObject({ found: true });
    expect(obj(obj(waitedOk.structuredContent).node).label).toBe("Login");

    const launched = obj(await callTool(51, "ax_launch", { app: "com.android.settings" }));
    expect(launched).toMatchObject({ ok: true, action: "launch", pkg: "com.android.settings" });

    const scaled = await callToolResult(52, "ax_screenshot", { scale: 0.5 });
    expect(obj(list(scaled.content)[0]).type).toBe("image");
    const badScale = await toolError(53, "ax_screenshot", { scale: 1.5 });
    expect(badScale.code).toBe("bad_request");

    const longTimeout = await toolError(54, "ax_wait", { text: "Login", timeoutMs: 600001 });
    expect(longTimeout.code).toBe("bad_request");

    // Cancelling an unknown requestId is ignored: the server keeps answering.
    await send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 999 } });
    const pingAfterUnknownCancel = await request(23, "ping");
    expect(pingAfterUnknownCancel.result).toEqual({});

    // Cancellation suppresses the JSON-RPC response for the in-flight id and the
    // serial queue continues with the next request.
    await send({
      jsonrpc: "2.0",
      id: 30,
      method: "tools/call",
      params: {
        name: "ax_wait",
        arguments: { text: "definitely-not-on-screen", timeoutMs: 1200, intervalMs: 100 },
      },
    });
    await Bun.sleep(150); // let the server start the call
    await send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 30 } });
    await send({ jsonrpc: "2.0", id: 31, method: "ping" });
    const afterCancel = obj(JSON.parse(await nextLine()));
    expect(afterCancel.id).toBe(31);
    expect(afterCancel.result).toEqual({});

    await sendRaw("not json\n");
    const parseFailure = obj(JSON.parse(await nextLine()));
    expect(obj(parseFailure.error).code).toBe(-32700);

    await send({ jsonrpc: "2.0", id: 32 });
    const invalid = obj(JSON.parse(await nextLine()));
    expect(obj(invalid.error).code).toBe(-32600);

    const badArgs = await request(33, "tools/call", { name: "ax_screen", arguments: [] });
    expect(obj(badArgs.error).code).toBe(-32602);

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
  }, 30000);

  test("ax_off stops the bridge and reports {off:true}", async () => {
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
    await send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "ax_off", arguments: {} } });
    const response = obj(JSON.parse(await nextLine()));
    const result = obj(response.result);
    expect(result.isError).toBe(false);
    expect(obj(result.structuredContent)).toEqual({ off: true });
    expect(fake.state.off).toBe(true);
    proc.stdin.end();
    expect(await proc.exited).toBe(0);
  }, 15000);
});
