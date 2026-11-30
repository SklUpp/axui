import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BridgeClient } from "../src/client.ts";
import { runFlow } from "../src/flow.ts";
import { PKG, SETTINGS, startFakeBridge, type FakeBridge } from "./fake-device.ts";

const dir = mkdtempSync(join(tmpdir(), "axui-flow-"));
let bridges: FakeBridge[] = [];
let seq = 0;

function makeClient(): { client: BridgeClient; bridge: FakeBridge } {
  const bridge = startFakeBridge();
  bridges.push(bridge);
  return { client: new BridgeClient({ url: bridge.url, token: bridge.token }), bridge };
}

function writeFlow(flow: unknown): string {
  const file = join(dir, `flow-${seq++}.json`);
  writeFileSync(file, JSON.stringify(flow));
  return file;
}

async function withStdout<T>(fn: () => Promise<T>): Promise<{ result: T; output: string }> {
  const chunks: string[] = [];
  const original = process.stdout.write;
  process.stdout.write = ((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stdout.write;
  try {
    return { result: await fn(), output: chunks.join("") };
  } finally {
    process.stdout.write = original;
  }
}

afterEach(() => {
  for (const bridge of bridges) bridge.stop();
  bridges = [];
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("ax flow", () => {
  test("launches, types, clicks, asserts and screenshots", async () => {
    const { client, bridge } = makeClient();
    const png = join(dir, "artifacts", "login.png");
    const flow = {
      name: "login",
      app: PKG,
      vars: { user: "bob" },
      steps: [
        { launch: { app: PKG } },
        { waitFor: { sel: [{ text: "Sign in" }], timeoutMs: 3000 } },
        { type: { sel: [{ id: "username" }], text: "${user}" } },
        { click: { sel: [{ text: "Login" }] } },
        { assert: { sel: [{ textContains: "Welcome" }], exists: true, timeoutMs: 3000 } },
        { screenshot: { path: png } },
        { sleep: 20 },
        { toast: "done" },
        { log: "flow ok" },
      ],
    };
    expect(await runFlow(client, writeFlow(flow), {})).toBe(0);
    expect(bridge.state.screen).toBe("welcome");
    expect(bridge.state.fields.username).toBe("bob");

    const bytes = readFileSync(png);
    expect(bytes.length).toBeGreaterThan(50);
    expect([...bytes.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(bytes.readUInt32BE(16)).toBe(1);
    expect(bytes.readUInt32BE(20)).toBe(1);
  });

  test("types into the focused input when sel/key are omitted", async () => {
    const { client, bridge } = makeClient();
    const flow = {
      name: "focused",
      app: PKG,
      steps: [
        { click: { sel: [{ id: "username" }] } },
        { type: { text: "focused" } },
      ],
    };
    expect(await runFlow(client, writeFlow(flow), {})).toBe(0);
    expect(bridge.state.fields.username).toBe("focused");
    expect(bridge.state.focusedKey).toBe("0.1");
  });

  test("--json keeps stdout pure JSONL when a log step runs", async () => {
    const { client } = makeClient();
    const flow = {
      name: "logs",
      steps: [{ log: "hello" }, { log: "world" }],
    };
    const { result, output } = await withStdout(() => runFlow(client, writeFlow(flow), { json: true }));
    expect(result).toBe(0);
    const lines = output.trim().split("\n");
    expect(lines.length).toBe(2);
    const records = lines.map((line) => JSON.parse(line) as unknown);
    for (const record of records) expect(record).toMatchObject({ ok: true });
    expect(records[0]).toMatchObject({ step: "log", value: { text: "hello" } });
    expect(records[1]).toMatchObject({ step: "log", value: { text: "world" } });
  });

  test("returns 4 when waitFor times out", async () => {
    const { client } = makeClient();
    const flow = {
      name: "timeout",
      steps: [{ waitFor: { sel: [{ text: "Nope" }], timeoutMs: 50 } }],
    };
    expect(await runFlow(client, writeFlow(flow), {})).toBe(4);
  });

  test("returns 5 when an assertion fails", async () => {
    const { client } = makeClient();
    const flow = {
      name: "fails",
      steps: [{ assert: { sel: [{ text: "Nope" }], timeoutMs: 50 } }],
    };
    expect(await runFlow(client, writeFlow(flow), {})).toBe(5);
  });

  test("supports exists:false assertions", async () => {
    const { client } = makeClient();
    const flow = {
      name: "absent",
      steps: [{ assert: { sel: [{ textContains: "Welcome" }], exists: false, timeoutMs: 100 } }],
    };
    expect(await runFlow(client, writeFlow(flow), {})).toBe(0);
  });

  test("--var overrides flow vars and --json emits one line per step", async () => {
    const { client, bridge } = makeClient();
    const flow = {
      name: "vars",
      app: PKG,
      vars: { user: "bob" },
      steps: [
        { type: { sel: [{ id: "username" }], text: "${user}" } },
        { click: { sel: [{ text: "Login" }] } },
        { assert: { sel: [{ textContains: "Welcome, alice" }], timeoutMs: 2000 } },
      ],
    };
    const { result, output } = await withStdout(() =>
      runFlow(client, writeFlow(flow), { json: true, vars: { user: "alice" } }),
    );
    expect(result).toBe(0);
    expect(bridge.state.fields.username).toBe("alice");

    const records = output
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as unknown);
    expect(records.length).toBe(3);
    for (const record of records) expect(record).toMatchObject({ ok: true });
    expect(records[0]).toMatchObject({ index: 1, step: "type" });
  });

  test("uses the flow-level app when a launch step omits it", async () => {
    const { client, bridge } = makeClient();
    const flow = {
      name: "settings",
      app: SETTINGS,
      steps: [
        { launch: {} },
        { assert: { sel: [{ text: "Settings" }], timeoutMs: 2000 } },
      ],
    };
    expect(await runFlow(client, writeFlow(flow), {})).toBe(0);
    expect(bridge.state.pkg).toBe(SETTINGS);
    expect(bridge.state.screen).toBe("settings");
  });

  test("onFail continue keeps running but keeps the failure exit code", async () => {
    const { client, bridge } = makeClient();
    const flow = {
      name: "continue",
      app: PKG,
      steps: [
        { type: { sel: [{ id: "username" }], text: "bob" } },
        { click: { sel: [{ text: "Missing" }] }, onFail: "continue" },
        { click: { sel: [{ text: "Login" }] } },
        { assert: { sel: [{ textContains: "Welcome" }], timeoutMs: 2000 } },
      ],
    };
    expect(await runFlow(client, writeFlow(flow), {})).toBe(1);
    expect(bridge.state.screen).toBe("welcome");
  });

  test("rejects a step with two action keys", async () => {
    const { client } = makeClient();
    const flow = {
      name: "bad",
      steps: [{ sleep: 1, toast: "x" }],
    };
    expect(await runFlow(client, writeFlow(flow), {})).toBe(2);
  });
});
