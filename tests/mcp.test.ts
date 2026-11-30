import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
    const nextLine = lineReader(proc.stdout);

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
      expect(result.isError).toBe(false);
      return result;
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
    expect(names).toHaveLength(15);
    for (const name of [
      "ax_screen",
      "ax_tree",
      "ax_find",
      "ax_click",
      "ax_type",
      "ax_wait",
      "ax_screenshot",
      "ax_idle",
      "ax_act",
      "ax_windows",
    ]) {
      expect(names).toContain(name);
    }

    const screenResult = await callToolResult(4, "ax_screen", {});
    const screen = obj(JSON.parse(String(obj(list(screenResult.content)[0]).text)));
    expect(screen.pkg).toBe(PKG);
    expect(obj(screenResult.structuredContent)).toEqual(screen);
    const nodes = list(screen.nodes).map(obj);
    expect(nodes.length).toBeGreaterThan(0);
    expect(nodes.some((node) => node.key === "0.3" && node.label === "Login")).toBe(true);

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

    proc.stdin.end();
    const code = await proc.exited;
    expect(code).toBe(0);
  }, 30000);
});
