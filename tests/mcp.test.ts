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
  test("handshake, tools/list, tools/call, and unknown tool", async () => {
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
    const callTool = async (id: number, name: string, args: Record<string, unknown>): Promise<unknown> => {
      const response = await request(id, "tools/call", { name, arguments: args });
      const result = obj(response.result);
      expect(result.isError).toBe(false);
      const content = list(result.content);
      const text = obj(content[0]).text;
      if (typeof text !== "string") throw new Error("tool content is not text");
      return JSON.parse(text) as unknown;
    };

    const init = await request(1, "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test", version: "0" },
    });
    const initResult = obj(init.result);
    expect(initResult.protocolVersion).toBe("2024-11-05");
    const serverInfo = obj(initResult.serverInfo);
    expect(serverInfo.name).toBe("axui");
    expect(serverInfo.version).toBe("0.1.0");

    // notifications/initialized produces no response; a following ping does.
    await send({ jsonrpc: "2.0", method: "notifications/initialized" });
    const ping = await request(2, "ping");
    expect(ping.result).toEqual({});

    const tools = await request(3, "tools/list");
    const names = list(obj(tools.result).tools).map((tool) => String(obj(tool).name));
    expect(names).toHaveLength(12);
    for (const name of ["ax_screen", "ax_tree", "ax_find", "ax_click", "ax_type", "ax_wait", "ax_screenshot"]) {
      expect(names).toContain(name);
    }

    const screen = obj(await callTool(4, "ax_screen", {}));
    expect(screen.pkg).toBe(PKG);
    const nodes = list(screen.nodes).map(obj);
    expect(nodes.length).toBeGreaterThan(0);
    expect(nodes.some((node) => node.key === "0.3" && node.label === "Login")).toBe(true);

    const found = list(await callTool(5, "ax_find", { text: "Sign in" })).map(obj);
    expect(found).toHaveLength(1);
    expect(found[0]?.key).toBe("0.0");

    const clicked = obj(await callTool(6, "ax_click", { text: "Login" }));
    expect(clicked).toMatchObject({ ok: true, action: "click", key: "0.3", text: "Login" });

    const unknown = await request(7, "tools/call", { name: "nope", arguments: {} });
    expect(obj(unknown.error).code).toBe(-32602);

    const badMethod = await request(8, "does/not/exist");
    expect(obj(badMethod.error).code).toBe(-32601);

    const toolError = async (id: number, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const response = await request(id, "tools/call", { name, arguments: args });
      const result = obj(response.result);
      expect(result.isError).toBe(true);
      const text = obj(list(result.content)[0]).text;
      if (typeof text !== "string") throw new Error("tool error content is not text");
      const body = obj(JSON.parse(text));
      expect(body.ok).toBe(false);
      return body;
    };

    const emptyFind = await toolError(9, "ax_find", {});
    expect(emptyFind.code).toBe("bad_request");

    const mixedClick = await toolError(10, "ax_click", { key: "0.3", xy: [10, 20] });
    expect(mixedClick.code).toBe("bad_request");

    const selectorClick = await toolError(11, "ax_click", { key: "0.3", text: "Login" });
    expect(selectorClick.code).toBe("bad_request");

    const badMax = await toolError(12, "ax_screen", { max: -1 });
    expect(badMax.code).toBe("bad_request");

    const missingText = await toolError(13, "ax_type", {});
    expect(missingText.code).toBe("bad_request");

    await sendRaw("not json\n");
    const parseFailure = obj(JSON.parse(await nextLine()));
    expect(obj(parseFailure.error).code).toBe(-32700);

    await send({ jsonrpc: "2.0", id: 14 });
    const invalid = obj(JSON.parse(await nextLine()));
    expect(obj(invalid.error).code).toBe(-32600);

    const badArgs = await request(15, "tools/call", { name: "ax_screen", arguments: [] });
    expect(obj(badArgs.error).code).toBe(-32602);

    proc.stdin.end();
    const code = await proc.exited;
    expect(code).toBe(0);
  }, 20000);
});
