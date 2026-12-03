import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BridgeClient, BridgeError } from "../src/client.ts";
import { runScript } from "../src/run.ts";
import type { CommandResult, OpArgs, OpName } from "../src/types.ts";
import { SETTINGS, startFakeBridge, type FakeBridge } from "./fake-device.ts";

const dir = mkdtempSync(join(tmpdir(), "axui-runner-"));
let bridges: FakeBridge[] = [];
let seq = 0;

function makeClient(): { client: BridgeClient; bridge: FakeBridge } {
  const bridge = startFakeBridge();
  bridges.push(bridge);
  return { client: new BridgeClient({ url: bridge.url, token: bridge.token }), bridge };
}

function writeScript(source: string): string {
  const file = join(dir, `script-${seq++}.js`);
  writeFileSync(file, source);
  return file;
}

async function withStderr<T>(fn: () => Promise<T>): Promise<{ result: T; output: string }> {
  const chunks: string[] = [];
  const original = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stderr.write;
  try {
    return { result: await fn(), output: chunks.join("") };
  } finally {
    process.stderr.write = original;
  }
}

class RecordingClient extends BridgeClient {
  readonly calls: Array<{ op: OpName; timeoutMs: number | undefined }> = [];

  override async call<O extends OpName>(
    op: O,
    args?: OpArgs[O],
    timeoutMs?: number,
  ): Promise<CommandResult> {
    this.calls.push({ op, timeoutMs });
    return super.call(op, args, timeoutMs);
  }
}

class FailingClient extends BridgeClient {
  constructor(private readonly failure: Error) {
    super({ url: "http://127.0.0.1:1", token: "0000000000000000" });
  }

  override async call<O extends OpName>(): Promise<CommandResult> {
    throw this.failure;
  }
}

afterEach(() => {
  for (const bridge of bridges) bridge.stop();
  bridges = [];
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("ax script", () => {
  test("logs in through the injected async API", async () => {
    const { client, bridge } = makeClient();
    const file = writeScript(`
      const user = await id("username").findOne();
      if (!user) throw new Error("username missing");
      await user.setText("bob");
      await id("password").setText("secret");
      const hit = await text("Login").click();
      if (!Array.isArray(hit.bounds) || hit.bounds.length !== 4) throw new Error("bad click value");
      const welcome = await textContains("Welcome").waitFor(3000);
      if (!welcome.text().includes("bob")) throw new Error("bad welcome: " + welcome.text());
      if ((await currentPackage()) !== "com.example.app") throw new Error("wrong package");
      exit(0);
    `);
    expect(await runScript(client, file, [])).toBe(0);
    expect(bridge.state.screen).toBe("welcome");
    expect(bridge.state.fields.username).toBe("bob");
    expect(bridge.state.fields.password).toBe("secret");
  });

  test("returns the exit(code) value", async () => {
    const { client } = makeClient();
    expect(await runScript(client, writeScript("exit(7);"), [])).toBe(7);
  });

  test("does not collide with a script's own const declaration", async () => {
    const { client } = makeClient();
    expect(await runScript(client, writeScript('const text = "hello"; log(text); exit(0);'), [])).toBe(0);
  });

  test("does not collide with a script function named like a global", async () => {
    const { client } = makeClient();
    expect(await runScript(client, writeScript('function click() { log("local"); } click(); exit(0);'), [])).toBe(
      0,
    );
  });

  test("restores previous globals after the run", async () => {
    const { client } = makeClient();
    const priorText = Object.getOwnPropertyDescriptor(globalThis, "text");
    const priorArgv = Object.getOwnPropertyDescriptor(globalThis, "argv");
    Object.defineProperty(globalThis, "text", { value: "sentinel", writable: true, configurable: true });
    try {
      expect(await runScript(client, writeScript("exit(0);"), [])).toBe(0);
      expect((globalThis as Record<string, unknown>).text).toBe("sentinel");
      expect(Object.getOwnPropertyDescriptor(globalThis, "argv")).toEqual(priorArgv);
    } finally {
      if (priorText) Object.defineProperty(globalThis, "text", priorText);
      else delete (globalThis as Record<string, unknown>).text;
    }
  });

  test("returns 3 when the bridge rejects the token", async () => {
    const bridge = startFakeBridge();
    bridges.push(bridge);
    const client = new BridgeClient({ url: bridge.url, token: "wrong-token" });
    const { result, output } = await withStderr(() =>
      runScript(client, writeScript("await tree();"), []),
    );
    expect(result).toBe(3);
    expect(output).toContain("token");
  });

  test("defaults launch to 20s and passes explicit timeouts through", async () => {
    const bridge = startFakeBridge();
    bridges.push(bridge);
    const client = new RecordingClient({ url: bridge.url, token: bridge.token });
    const file = writeScript('await launch("com.example.app"); await launch("com.example.app", 5000);');
    expect(await runScript(client, file, [])).toBe(0);
    const launches = client.calls.filter((call) => call.op === "launch");
    expect(launches.map((call) => call.timeoutMs)).toEqual([22000, 15000]);
  });

  test("returns 1 and reports thrown errors on stderr", async () => {
    const { client } = makeClient();
    const { result, output } = await withStderr(() =>
      runScript(client, writeScript('throw new Error("boom");'), []),
    );
    expect(result).toBe(1);
    expect(output).toContain("boom");
  });

  test("launches by app label and suggests close labels on a miss", async () => {
    const { client, bridge } = makeClient();
    const file = writeScript(`
      await launch("settings");
      if ((await currentPackage()) !== "com.android.settings") throw new Error("label launch failed");
      try {
        await launch("settingsx");
        throw new Error("expected unknown label to fail");
      } catch (err) {
        if (err.code !== "not_found") throw new Error("wrong code: " + err.code);
        if (!String(err.message).includes("Settings")) throw new Error("no suggestions: " + err.message);
      }
    `);
    expect(await runScript(client, file, [])).toBe(0);
    expect(bridge.state.pkg).toBe(SETTINGS);
    expect(bridge.state.screen).toBe("settings");
  });

  test("an aborted request exits 1 with an abort message, not a timeout", async () => {
    for (const [code, message] of [
      ["aborted", "aborted by user"],
      ["cancelled", "cancelled"],
      ["unreachable", "aborted by user"],
    ] as const) {
      const client = new FailingClient(new BridgeError(message, code, 0));
      const { result, output } = await withStderr(() =>
        runScript(client, writeScript("await tree();"), []),
      );
      expect(result).toBe(1);
      expect(output).toContain("aborted by user");
    }
  });

  test("an unreachable bridge exits 3", async () => {
    const client = new BridgeClient({ url: "http://127.0.0.1:1", token: "0000000000000000" });
    const { result, output } = await withStderr(() =>
      runScript(client, writeScript("await tree();"), []),
    );
    expect(result).toBe(3);
    expect(output).toContain("cannot reach axbridge");
  });

  test("returns 4 when waitFor times out", async () => {
    const { client } = makeClient();
    const { result, output } = await withStderr(() =>
      runScript(client, writeScript('await text("Nope").waitFor(80);'), []),
    );
    expect(result).toBe(4);
    expect(output).toContain("80ms");
  });

  test("passes argv and console through", async () => {
    const { client } = makeClient();
    const lines: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    try {
      const file = writeScript(`
        if (argv.join(",") !== "a,b") throw new Error("argv mismatch: " + argv.join(","));
        console.log("argv ok");
        exit(3);
      `);
      expect(await runScript(client, file, ["a", "b"])).toBe(3);
    } finally {
      console.log = original;
    }
    expect(lines).toContain("argv ok");
  });

  test("re-dumps and retries once after a stale key", async () => {
    const { client, bridge } = makeClient();
    const file = writeScript(`
      await id("username").setText("bob");
      const button = await text("Login").findOne();
      if (!button) throw new Error("login button missing");
      button.node.key = "0.9.9"; // pretend the tree predates a screen change
      await button.click();
      await textContains("Welcome").waitFor(3000);
    `);
    expect(await runScript(client, file, [])).toBe(0);
    expect(bridge.state.screen).toBe("welcome");
    expect(bridge.state.lastAction).toBe("click:Login");
  });

  test("explains that require/import are unsupported", async () => {
    const { client } = makeClient();
    const { result, output } = await withStderr(() =>
      runScript(client, writeScript('require("node:fs");'), []),
    );
    expect(result).toBe(1);
    expect(output).toContain("not available");
  });
});
