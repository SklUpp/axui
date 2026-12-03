import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BridgeClient, BridgeError } from "../src/client.ts";
import { runFlow } from "../src/flow.ts";
import { runDo } from "../src/do.ts";
import { graphScreenIdOf, listGraphs } from "../src/graph.ts";
import type { CommandResult, GraphFile, OpArgs, OpName, TreeInfo, UiNode } from "../src/types.ts";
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

class FailingClient extends BridgeClient {
  constructor(private readonly failure: Error) {
    super({ url: "http://127.0.0.1:1", token: "0000000000000000" });
  }

  override async call<O extends OpName>(
    _op: O,
    _args?: OpArgs[O],
    _timeoutMs?: number,
  ): Promise<CommandResult> {
    throw this.failure;
  }
}

const CLI_FILE = join(import.meta.dir, "..", "src", "cli.ts");

async function runCli(
  args: string[],
  bridge: { url: string; token: string },
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([process.execPath, CLI_FILE, ...args], {
    env: {
      ...process.env,
      AX_URL: bridge.url,
      AX_TOKEN: bridge.token,
      AX_CONFIG_DIR: join(dir, "cfg"),
    } as Record<string, string>,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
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
    expect(bytes.readUInt32BE(16)).toBe(bridge.state.display.width);
    expect(bytes.readUInt32BE(20)).toBe(bridge.state.display.height);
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

  test("maps bridge failure codes through the shared exit table", async () => {
    for (const [code, exit] of [
      ["bad_response", 1],
      ["aborted", 1],
      ["cancelled", 1],
      ["timeout", 4],
    ] as const) {
      const client = new FailingClient(new BridgeError(code, code, 0));
      const flow = { steps: [{ click: { sel: [{ text: "Login" }] }, recover: false }] };
      expect(await runFlow(client, writeFlow(flow), {})).toBe(exit);
    }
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

  test("rejects a type step with an empty selector", async () => {
    const { client } = makeClient();
    const flow = {
      name: "bad-type",
      steps: [{ type: { sel: [], text: "secret" } }],
    };
    expect(await runFlow(client, writeFlow(flow), {})).toBe(2);
  });

  test("rejects a step with two action keys", async () => {
    const { client } = makeClient();
    const flow = {
      name: "bad",
      steps: [{ sleep: 1, toast: "x" }],
    };
    expect(await runFlow(client, writeFlow(flow), {})).toBe(2);
  });

  test("waitGone succeeds when absent and exits 4 with 'selector still present'", async () => {
    const { client } = makeClient();
    const ok = {
      name: "gone",
      steps: [{ waitGone: { sel: [{ text: "Nope" }], timeoutMs: 50 } }],
    };
    expect(await runFlow(client, writeFlow(ok), {})).toBe(0);

    const present = {
      name: "gone-fail",
      app: PKG,
      steps: [
        { launch: { app: PKG } },
        { waitGone: { sel: [{ text: "Sign in" }], timeoutMs: 60 } },
      ],
    };
    const { result, output } = await withStderr(() => runFlow(client, writeFlow(present), {}));
    expect(result).toBe(4);
    expect(output).toContain("selector still present");
  });

  test("assertApp passes on the foreground package and exits 5 otherwise", async () => {
    const { client } = makeClient();
    const good = {
      name: "app-ok",
      app: PKG,
      steps: [{ launch: { app: PKG } }, { assertApp: { pkg: PKG } }],
    };
    expect(await runFlow(client, writeFlow(good), {})).toBe(0);

    const bad = {
      name: "app-fail",
      app: PKG,
      steps: [{ launch: { app: PKG } }, { assertApp: { pkg: SETTINGS } }],
    };
    expect(await runFlow(client, writeFlow(bad), {})).toBe(5);
  });

  test("assert supports gone and pkg conditions", async () => {
    const { client } = makeClient();
    const flow = {
      name: "assert-v2",
      app: PKG,
      steps: [
        { launch: { app: PKG } },
        { assert: { sel: [{ text: "Nope" }], gone: true, timeoutMs: 100 } },
        { assert: { pkg: PKG } },
      ],
    };
    expect(await runFlow(client, writeFlow(flow), {})).toBe(0);

    const present = {
      name: "assert-gone-fail",
      app: PKG,
      steps: [
        { launch: { app: PKG } },
        { assert: { sel: [{ text: "Sign in" }], gone: true, timeoutMs: 60 } },
      ],
    };
    expect(await runFlow(client, writeFlow(present), {})).toBe(5);

    const wrongPkg = {
      name: "assert-pkg-fail",
      app: PKG,
      steps: [{ launch: { app: PKG } }, { assert: { pkg: SETTINGS } }],
    };
    expect(await runFlow(client, writeFlow(wrongPkg), {})).toBe(5);
  });

  test("retry re-runs nested steps and reports the successful attempt", async () => {
    const { client, bridge } = makeClient();
    const flow = {
      name: "retry",
      app: PKG,
      steps: [
        { click: { sel: [{ id: "username" }] } },
        { type: { text: "bob" } },
        {
          retry: {
            attempts: 2,
            steps: [
              { click: { sel: [{ text: "Login" }, { text: "Logout" }] } },
              { waitFor: { sel: [{ text: "Sign in" }], timeoutMs: 100 } },
            ],
          },
        },
      ],
    };
    const { result, output } = await withStdout(() => runFlow(client, writeFlow(flow), { json: true }));
    expect(result).toBe(0);
    expect(bridge.state.screen).toBe("login");
    const records = output
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as unknown);
    expect(records[2]).toMatchObject({ step: "retry", ok: true, value: { attempts: 2 } });
  });

  test("setVar inside a retry group is visible to later nested steps", async () => {
    const { client } = makeClient();
    const flow = {
      name: "retry-vars",
      app: PKG,
      vars: { who: "old" },
      steps: [
        {
          retry: {
            attempts: 1,
            steps: [
              { setVar: { name: "who", value: "new" } },
              { setVar: { name: "echo", value: "${who}" } },
            ],
          },
        },
        { log: "who=${who} echo=${echo}" },
      ],
    };
    const { result, output } = await withStdout(() => runFlow(client, writeFlow(flow), { json: true }));
    expect(result).toBe(0);
    const records = output
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as unknown);
    expect(records[1]).toMatchObject({ step: "log", ok: true, value: { text: "who=new echo=new" } });
  });

  test("rejects invalid attempts and nested retry", async () => {
    const { client } = makeClient();
    const tooMany = {
      name: "attempts",
      steps: [{ retry: { attempts: 6, steps: [{ sleep: 1 }] } }],
    };
    expect(await runFlow(client, writeFlow(tooMany), {})).toBe(2);

    const nested = {
      name: "nested",
      steps: [
        {
          retry: {
            attempts: 2,
            steps: [{ retry: { attempts: 2, steps: [{ sleep: 1 }] } }],
          },
        },
      ],
    };
    expect(await runFlow(client, writeFlow(nested), {})).toBe(2);
  });

  test("setVar stores a literal and a node field for later ${} use", async () => {
    const { client, bridge } = makeClient();
    const flow = {
      name: "setvar",
      app: PKG,
      steps: [
        { setVar: { name: "user", value: "carol" } },
        { type: { sel: [{ id: "username" }], text: "${user}" } },
        { setVar: { name: "title", sel: [{ text: "Sign in" }], field: "text" } },
        { waitFor: { sel: [{ text: "${title}" }], timeoutMs: 1000 } },
      ],
    };
    expect(await runFlow(client, writeFlow(flow), {})).toBe(0);
    expect(bridge.state.fields.username).toBe("carol");
  });

  test("screenshot stores the saved path in a variable", async () => {
    const { client } = makeClient();
    const png = join(dir, "artifacts", "var-shot.png");
    const flow = {
      name: "shot-var",
      steps: [
        { screenshot: { path: png, var: "shot" } },
        { log: "saved ${shot}" },
      ],
    };
    const { result, output } = await withStdout(() => runFlow(client, writeFlow(flow), { json: true }));
    expect(result).toBe(0);
    const records = output
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as unknown);
    expect(records[1]).toMatchObject({ step: "log", value: { text: `saved ${png}` } });
  });

  test("click verifies text and exits 5 when verification fails", async () => {
    const first = makeClient();
    const good = {
      name: "verify-ok",
      app: PKG,
      steps: [
        { launch: { app: PKG } },
        { type: { sel: [{ id: "username" }], text: "bob" } },
        {
          click: {
            sel: [{ text: "Login" }],
            verifyGone: [{ text: "Login" }],
            verifyPkg: PKG,
            timeoutMs: 500,
          },
        },
        { assert: { sel: [{ textContains: "Welcome, bob" }], timeoutMs: 500 } },
      ],
    };
    expect(await runFlow(first.client, writeFlow(good), {})).toBe(0);
    expect(first.bridge.state.screen).toBe("welcome");

    const second = makeClient();
    const bad = {
      name: "verify-fail",
      app: PKG,
      steps: [
        { launch: { app: PKG } },
        { click: { sel: [{ text: "Login" }], verifyText: "Welcome", timeoutMs: 100 } },
      ],
    };
    const { result, output } = await withStderr(() => runFlow(second.client, writeFlow(bad), {}));
    expect(result).toBe(5);
    expect(output).toContain("verification failed");
  });

  test("guards dismiss a matching node once per cooldown", async () => {
    const { client } = makeClient();
    const flow = {
      name: "guard",
      app: PKG,
      guards: [{ sel: [{ text: "OK" }], action: "click" }],
      steps: [
        { launch: { app: "com.other.app" } },
        { waitFor: { sel: [{ text: "OK" }], timeoutMs: 1000 } },
        { waitFor: { sel: [{ text: "OK" }], timeoutMs: 1000 } },
      ],
    };
    const { result, output } = await withStderr(() => runFlow(client, writeFlow(flow), {}));
    expect(result).toBe(0);
    expect(output.split("guard: click OK").length - 1).toBe(1);

    const zeroCooldown = {
      name: "guard-zero",
      app: PKG,
      guards: [{ sel: [{ text: "OK" }], action: "click", cooldownMs: 0 }],
      steps: [
        { launch: { app: "com.other.app" } },
        { waitFor: { sel: [{ text: "OK" }], timeoutMs: 1000 } },
        { waitFor: { sel: [{ text: "OK" }], timeoutMs: 1000 } },
      ],
    };
    const fresh = makeClient();
    const zeroRun = await withStderr(() => runFlow(fresh.client, writeFlow(zeroCooldown), {}));
    expect(zeroRun.result).toBe(0);
    expect(zeroRun.output.split("guard: click OK").length - 1).toBe(2);
  });

  test("scaffold prints a flow skeleton and writes it with -o", async () => {
    const { bridge } = makeClient();
    const printed = await runCli(["flow", "scaffold", "--json"], bridge);
    expect(printed.code).toBe(0);
    expect(printed.stderr).toBe("");
    const flow = JSON.parse(printed.stdout) as {
      app?: string;
      steps?: unknown[];
    };
    expect(flow.app).toBe(PKG);
    const steps = flow.steps ?? [];
    expect(steps[0]).toEqual({ launch: { app: PKG } });
    expect(steps[steps.length - 1]).toEqual({ log: "TODO" });
    const waitSteps = steps.filter((step) => typeof step === "object" && step !== null && "waitFor" in step);
    expect(waitSteps.length).toBeGreaterThan(0);
    expect(waitSteps.length).toBeLessThanOrEqual(8);
    for (const step of waitSteps) {
      expect(step).toMatchObject({ waitFor: { timeoutMs: 5000 } });
    }

    const file = join(dir, "scaffold.json");
    const written = await runCli(["flow", "scaffold", "-o", file, "--json"], bridge);
    expect(written.code).toBe(0);
    const doc = JSON.parse(written.stdout) as { ok?: boolean; path?: string };
    expect(doc).toMatchObject({ ok: true, path: file });
    const fromDisk = JSON.parse(readFileSync(file, "utf8")) as { app?: string; steps?: unknown[] };
    expect(fromDisk.app).toBe(PKG);
    expect(fromDisk.steps?.at(-1)).toEqual({ log: "TODO" });
  });

  test("setVar overrides flow vars and --var values at runtime", async () => {
    const { client, bridge } = makeClient();
    const flow = {
      name: "override",
      app: PKG,
      vars: { user: "bob" },
      steps: [
        { log: "before ${user}" },
        { setVar: { name: "user", value: "dave" } },
        { log: "after ${user}" },
        { setVar: { name: "empty", value: "" } },
        { type: { sel: [{ id: "username" }], text: "${empty}" } },
      ],
    };
    const { result, output } = await withStdout(() =>
      runFlow(client, writeFlow(flow), { json: true, vars: { user: "alice" } }),
    );
    expect(result).toBe(0);
    const records = output
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { value?: { text?: string } });
    expect(records[0]?.value?.text).toBe("before alice");
    expect(records[2]?.value?.text).toBe("after dave");
    expect(bridge.state.fields.username).toBe("");
  });

  test("screenshot with only var stores a usable path for later steps", async () => {
    const { client } = makeClient();
    const flow = {
      name: "shot-only-var",
      steps: [{ screenshot: { var: "shot" } }, { log: "saved ${shot}" }],
    };
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      const { result, output } = await withStdout(() => runFlow(client, writeFlow(flow), { json: true }));
      expect(result).toBe(0);
      const records = output
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { value?: { text?: string } });
      const saved = records[1]?.value?.text ?? "";
      expect(saved).toContain("axshot-");
      const path = saved.replace("saved ", "");
      expect(existsSync(path)).toBe(true);
    } finally {
      process.chdir(cwd);
    }
  });

  test("click accepts a large verify timeout; a failed verify stays exit 5", async () => {
    const { client, bridge } = makeClient();
    const flow = {
      name: "big-timeout",
      app: PKG,
      steps: [
        { launch: { app: PKG } },
        { type: { sel: [{ id: "username" }], text: "bob" } },
        { click: { sel: [{ text: "Login" }], verifyText: "Welcome", timeoutMs: 60000 } },
      ],
    };
    expect(await runFlow(client, writeFlow(flow), {})).toBe(0);
    expect(bridge.state.screen).toBe("welcome");

    const fail = makeClient();
    const timedOut = {
      name: "verify-timeout",
      app: PKG,
      steps: [
        { launch: { app: PKG } },
        { click: { sel: [{ text: "Login" }], verifyText: "Welcome", timeoutMs: 60000 } },
      ],
    };
    expect(await runFlow(fail.client, writeFlow(timedOut), {})).toBe(5);
  });

  test("click verifyGone tolerates a selector that is already absent", async () => {
    const { client, bridge } = makeClient();
    const flow = {
      name: "gone-absent",
      app: PKG,
      steps: [
        { launch: { app: PKG } },
        { type: { sel: [{ id: "username" }], text: "bob" } },
        { click: { sel: [{ text: "Login" }], verifyGone: [{ text: "NotOnThisScreen" }], timeoutMs: 500 } },
      ],
    };
    expect(await runFlow(client, writeFlow(flow), {})).toBe(0);
    expect(bridge.state.screen).toBe("welcome");
  });

  test("guards run back and home key actions", async () => {
    const backCase = makeClient();
    const backFlow = {
      name: "guard-back",
      app: PKG,
      guards: [{ sel: [{ text: "Logout" }], action: "back" }],
      steps: [
        { launch: { app: PKG } },
        { type: { sel: [{ id: "username" }], text: "bob" } },
        { click: { sel: [{ text: "Login" }] } },
        { waitFor: { sel: [{ text: "Sign in" }], timeoutMs: 1000 } },
      ],
    };
    const backRun = await withStderr(() => runFlow(backCase.client, writeFlow(backFlow), {}));
    expect(backRun.result).toBe(0);
    expect(backCase.bridge.state.screen).toBe("login");
    expect(backCase.bridge.state.lastAction).toBe("key:back");
    expect(backRun.output).toContain("guard: back Logout");

    const homeCase = makeClient();
    const homeFlow = {
      name: "guard-home",
      app: PKG,
      guards: [{ sel: [{ text: "OK" }], action: "home" }],
      steps: [
        { launch: { app: "com.other.app" } },
        { waitFor: { sel: [{ text: "OK" }], timeoutMs: 1000 } },
      ],
    };
    const homeRun = await withStderr(() => runFlow(homeCase.client, writeFlow(homeFlow), {}));
    expect(homeRun.result).toBe(0);
    expect(homeCase.bridge.state.lastAction).toBe("key:home");
    expect(homeRun.output).toContain("guard: home OK");
  });

  test("setVar reads desc, id and cls fields", async () => {
    const { client } = makeClient();
    const flow = {
      name: "setvar-fields",
      app: PKG,
      steps: [
        { launch: { app: PKG } },
        { setVar: { name: "d", sel: [{ desc: "unicode" }], field: "desc" } },
        { waitFor: { sel: [{ desc: "${d}" }], timeoutMs: 1000 } },
        { setVar: { name: "uid", sel: [{ id: "username" }], field: "id" } },
        { waitFor: { sel: [{ id: "${uid}" }], timeoutMs: 1000 } },
        { setVar: { name: "button", sel: [{ text: "Login" }], field: "cls" } },
        { waitFor: { sel: [{ cls: "${button}" }], timeoutMs: 1000 } },
      ],
    };
    expect(await runFlow(client, writeFlow(flow), {})).toBe(0);
  });

  test("retry rejects a negative delayMs", async () => {
    const { client } = makeClient();
    const flow = {
      name: "negative-delay",
      steps: [{ retry: { attempts: 2, delayMs: -1, steps: [{ sleep: 1 }] } }],
    };
    expect(await runFlow(client, writeFlow(flow), {})).toBe(2);
  });

  test("scrollUntil maps down to forward and finds a scrolled row", async () => {
    const { client, bridge } = makeClient();
    const flow = {
      name: "scroll",
      app: PKG,
      steps: [
        { launch: { app: PKG } },
        { scrollUntil: { direction: "down", maxScrolls: 2, text: "Hidden action" } },
      ],
    };
    expect(await runFlow(client, writeFlow(flow), {})).toBe(0);
    expect(bridge.state.swipes).toBe(1);
    expect(bridge.state.lastAction).toBe("scrollUntil:forward");
  });

  test("scrollUntil accepts sel predicates and an explicit container", async () => {
    const { client, bridge } = makeClient();
    const flow = {
      name: "scroll-sel",
      app: PKG,
      steps: [
        { launch: { app: PKG } },
        {
          scrollUntil: {
            sel: [{ textContains: "Hidden" }],
            container: [{ cls: "android.widget.ListView" }],
            direction: "up",
          },
        },
      ],
    };
    expect(await runFlow(client, writeFlow(flow), {})).toBe(0);
    expect(bridge.state.swipes).toBe(1);
    expect(bridge.state.lastAction).toBe("scrollUntil:backward");
  });

  test("scrollUntil fails with not_found when the target never appears", async () => {
    const { client } = makeClient();
    const flow = {
      name: "scroll-miss",
      app: PKG,
      steps: [
        { launch: { app: PKG } },
        { scrollUntil: { maxScrolls: 1, text: "Missing row" } },
      ],
    };
    const { result, output } = await withStderr(() => runFlow(client, writeFlow(flow), {}));
    expect(result).toBe(1);
    expect(output).toContain("scrollUntil target not found");
  });

  test("scrollUntil rejects a predicate emptied by substitution", async () => {
    const { client } = makeClient();
    const flow = {
      name: "scroll-empty",
      app: PKG,
      vars: { q: "" },
      steps: [
        { launch: { app: PKG } },
        { scrollUntil: { text: "${q}" } },
      ],
    };
    const { result, output } = await withStderr(() => runFlow(client, writeFlow(flow), {}));
    expect(result).toBe(1);
    expect(output).toContain("scrollUntil predicate is empty after substitution");
  });

  test("scrollUntil rejects bad directions, budgets, and selector clauses", async () => {
    const { client } = makeClient();
    const cases = [
      { scrollUntil: { direction: "sideways", text: "Login" } },
      { scrollUntil: { maxScrolls: 26, text: "Login" } },
      { scrollUntil: { sel: [{ cls: "android.widget.ListView" }] } },
      { scrollUntil: { sel: [{ text: "Login" }, { text: "Item 1" }] } },
      { scrollUntil: { maxScrolls: 1 } },
      { scrollUntil: { text: "Login", sel: [{ text: "Item 1" }] } },
    ];
    for (const step of cases) {
      expect(await runFlow(client, writeFlow({ steps: [step] }), {})).toBe(2);
    }
  });

  test("scaffold prefers own text/desc/id fields and refuses unsafe overwrite", async () => {
    const tree = {
      pkg: "com.stub.app",
      hash: "deadbeefdeadbeef",
      root: {
        cls: "android.widget.FrameLayout",
        text: "",
        desc: "",
        id: "",
        pkg: "com.stub.app",
        bounds: [0, 0, 1080, 2400],
        clickable: false,
        children: [
          {
            cls: "android.widget.Button",
            text: "",
            desc: "Dismiss banner",
            id: "",
            pkg: "com.stub.app",
            bounds: [0, 0, 100, 100],
            clickable: true,
            children: [],
          },
          {
            cls: "android.widget.EditText",
            text: "",
            desc: "",
            id: "search-field",
            pkg: "com.stub.app",
            bounds: [0, 200, 100, 300],
            editable: true,
            children: [],
          },
        ],
      },
    };
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/cmd" && req.method === "POST") return Response.json({ ok: true, value: tree, ms: 1 });
        return new Response("not found", { status: 404 });
      },
    });
    const stub = { url: `http://127.0.0.1:${server.port}`, token: "stub-token" };
    try {
      const printed = await runCli(["flow", "scaffold", "--json"], stub);
      expect(printed.code).toBe(0);
      const flow = JSON.parse(printed.stdout) as { steps: { waitFor?: { sel: unknown[] } }[] };
      const selectors = flow.steps.filter((step) => step.waitFor).map((step) => step.waitFor?.sel[0]);
      expect(selectors).toContainEqual({ desc: "Dismiss banner" });
      expect(selectors).toContainEqual({ id: "search-field" });

      const file = join(dir, "overwrite.json");
      writeFileSync(file, "keep me");
      const refused = await runCli(["flow", "scaffold", "-o", file, "--json"], stub);
      expect(refused.code).toBe(2);
      expect(readFileSync(file, "utf8")).toBe("keep me");
      const forced = await runCli(["flow", "scaffold", "-o", file, "--force", "--json"], stub);
      expect(forced.code).toBe(0);
      const written = JSON.parse(readFileSync(file, "utf8")) as { app?: string };
      expect(written.app).toBe("com.stub.app");

      const empty = await runCli(["flow", "scaffold", "-o", "", "--json"], stub);
      expect(empty.code).toBe(2);
    } finally {
      server.stop(true);
    }
  });
});

describe("flow allowPermissions", () => {
  const dialogNode = (key: string, text: string, clickable: boolean): UiNode => ({
    key,
    idx: Number(key.split(".").at(-1) ?? 0),
    depth: key.split(".").length - 1,
    sid: `sid-${key}`,
    gid: `gid-${key}`,
    cls: "android.widget.Button",
    id: "",
    text,
    desc: "",
    pkg: "com.android.permissioncontroller",
    bounds: [0, 0, 10, 10],
    clickable,
    longClickable: false,
    scrollable: false,
    editable: false,
    checkable: false,
    checked: false,
    selected: false,
    enabled: true,
    visible: true,
    focused: false,
    children: [],
  });

  const permissionDialogTree = (): TreeInfo => ({
    pkg: "com.android.permissioncontroller",
    activity: "com.android.permissioncontroller/.GrantPermissionsActivity",
    screen: { width: 1080, height: 2400 },
    rotation: 0,
    density: 1,
    ts: 1,
    hash: "flow-permission",
    root: {
      ...dialogNode("0", "", false),
      cls: "android.widget.FrameLayout",
      children: [dialogNode("0.0", "Allow", true), dialogNode("0.1", "Don't allow", true)],
    },
  });

  /** Grants once, then reports the user abort flag on the next HUD poll. */
  class GrantThenAbortClient extends BridgeClient {
    aborted = false;

    constructor() {
      super({ url: "http://127.0.0.1:1", token: "0123456789abcdef" });
    }

    override async call<O extends OpName>(op: O, args?: OpArgs[O]): Promise<CommandResult> {
      if (op === "tree") return { ok: true, value: permissionDialogTree(), ms: 1 };
      if (op === "idle") return { ok: true, value: { stable: true, hash: "idle", waitedMs: 0 }, ms: 1 };
      if (op === "click") {
        this.aborted = true;
        const key = String((args as Record<string, unknown> | undefined)?.key ?? "");
        return {
          ok: true,
          value: { clicked: { key, text: "Allow", bounds: [0, 0, 10, 10], byCoord: false } },
          ms: 1,
        };
      }
      if (op === "hud") {
        return { ok: true, value: { shown: true, expiresAt: Date.now() + 60_000 }, ms: 1 };
      }
      if (op === "abort") {
        if ((args as Record<string, unknown> | undefined)?.clear === true) this.aborted = false;
        return { ok: true, value: { aborted: this.aborted }, ms: 1 };
      }
      return { ok: false, code: "unsupported", error: `unexpected op ${op}`, ms: 0 };
    }
  }

  test("taps the permission allow control and records the grant", async () => {
    const { client, bridge } = makeClient();
    bridge.state.pkg = "com.android.permissioncontroller";
    bridge.state.screen = "dialog";
    const file = writeFlow({ steps: [{ click: { sel: [{ text: "Target row" }] } }] });
    const { result, output } = await withStdout(() =>
      runFlow(client, file, { json: true, allowPermissions: true }),
    );
    expect(result).toBe(1);
    const records = output.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    const last = records[records.length - 1];
    expect(String((last?.warnings as unknown[] | undefined)?.join(" "))).toContain(
      'permission: granted com.android.permissioncontroller "Allow"',
    );
    expect(bridge.state.lastAction).toBe("click:Allow");
  });

  test("abort keeps pending grant warnings", async () => {
    const client = new GrantThenAbortClient();
    const file = writeFlow({ steps: [{ click: { sel: [{ text: "Missing" }] } }] });
    const { result, output } = await withStdout(() =>
      runFlow(client, file, { json: true, hud: true, allowPermissions: true }),
    );
    expect(result).toBe(1);
    const doc = JSON.parse(output.trim().split("\n").pop() ?? "{}") as Record<string, unknown>;
    expect(doc.code).toBe("aborted");
    expect(String((doc.warnings as unknown[] | undefined)?.join(" "))).toContain(
      'permission: granted com.android.permissioncontroller "Allow"',
    );
  });

  test("launch grants a permission dialog before the next step", async () => {
    const appTree = (): TreeInfo => ({
      ...permissionDialogTree(),
      pkg: "com.termux",
      hash: "flow-app-ready",
      root: {
        ...dialogNode("0", "", false),
        children: [dialogNode("0.0", "Ready", true)],
      },
    });
    class LaunchGrantClient extends BridgeClient {
      granted = false;

      constructor() {
        super({ url: "http://127.0.0.1:1", token: "0123456789abcdef" });
      }

      override async call<O extends OpName>(op: O, args?: OpArgs[O]): Promise<CommandResult> {
        if (op === "launch") return { ok: true, value: { pkg: "com.termux", ms: 1 }, ms: 1 };
        if (op === "tree") return { ok: true, value: this.granted ? appTree() : permissionDialogTree(), ms: 1 };
        if (op === "click") {
          this.granted = true;
          const key = String((args as Record<string, unknown> | undefined)?.key ?? "");
          return {
            ok: true,
            value: { clicked: { key, text: "Allow", bounds: [0, 0, 10, 10], byCoord: false } },
            ms: 1,
          };
        }
        return { ok: false, code: "unsupported", error: `unexpected op ${op}`, ms: 0 };
      }
    }
    const client = new LaunchGrantClient();
    const file = writeFlow({
      steps: [
        { launch: { app: "com.termux" } },
        { waitFor: { sel: [{ text: "Ready" }], timeoutMs: 1000 } },
      ],
    });
    const { result, output } = await withStdout(() =>
      runFlow(client, file, { json: true, allowPermissions: true }),
    );
    expect(result).toBe(0);
    expect(client.granted).toBe(true);
    const records = output.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(String((records[0]?.warnings as unknown[] | undefined)?.join(" "))).toContain(
      'permission: granted com.android.permissioncontroller "Allow"',
    );
  });

  test("launch dismisses an allowlisted system dialog", async () => {
    const appTree = (): TreeInfo => ({
      ...permissionDialogTree(),
      pkg: "com.termux",
      hash: "flow-app-ready",
      root: {
        ...dialogNode("0", "", false),
        children: [dialogNode("0.0", "Ready", true)],
      },
    });
    const systemTree = (): TreeInfo => ({
      ...permissionDialogTree(),
      pkg: "com.android.systemui",
      hash: "flow-system-dialog",
      root: {
        ...dialogNode("0", "", false),
        children: [dialogNode("0.0", "Not now", true)],
      },
    });
    class LaunchDismissClient extends BridgeClient {
      dismissed = false;

      constructor() {
        super({ url: "http://127.0.0.1:1", token: "0123456789abcdef" });
      }

      override async call<O extends OpName>(op: O, args?: OpArgs[O]): Promise<CommandResult> {
        if (op === "launch") return { ok: true, value: { pkg: "com.termux", ms: 1 }, ms: 1 };
        if (op === "tree") return { ok: true, value: this.dismissed ? appTree() : systemTree(), ms: 1 };
        if (op === "click") {
          this.dismissed = true;
          const key = String((args as Record<string, unknown> | undefined)?.key ?? "");
          return {
            ok: true,
            value: { clicked: { key, text: "Not now", bounds: [0, 0, 10, 10], byCoord: false } },
            ms: 1,
          };
        }
        return { ok: false, code: "unsupported", error: `unexpected op ${op}`, ms: 0 };
      }
    }

    const client = new LaunchDismissClient();
    const file = writeFlow({
      steps: [
        { launch: { app: "com.termux" } },
        { waitFor: { sel: [{ text: "Ready" }], timeoutMs: 1000 } },
      ],
    });
    const { result } = await withStdout(() => runFlow(client, file, { json: true }));
    expect(result).toBe(0);
    expect(client.dismissed).toBe(true);

    const kept = new LaunchDismissClient();
    const noDismiss = writeFlow({
      steps: [
        { launch: { app: "com.termux", timeoutMs: 150 }, recover: false },
        { waitFor: { sel: [{ text: "Ready" }], timeoutMs: 1000 } },
      ],
    });
    const blocked = await withStdout(() => runFlow(kept, noDismiss, { json: true, allowDismiss: false }));
    expect(blocked.result).toBe(1);
    expect(kept.dismissed).toBe(false);
  });

  test("launch onWait stops before tapping when the HUD aborts", async () => {
    class AbortedForeignClient extends BridgeClient {
      taps = 0;

      constructor() {
        super({ url: "http://127.0.0.1:1", token: "0123456789abcdef" });
      }

      override async call<O extends OpName>(op: O, args?: OpArgs[O]): Promise<CommandResult> {
        if (op === "abort") return { ok: true, value: { aborted: true }, ms: 1 };
        if (op === "hud") return { ok: true, value: { shown: true, expiresAt: Date.now() + 60_000 }, ms: 1 };
        if (op === "launch") return { ok: true, value: { pkg: "com.termux", ms: 1 }, ms: 1 };
        if (op === "tree") return { ok: true, value: permissionDialogTree(), ms: 1 };
        if (op === "click") {
          this.taps++;
          const key = String((args as Record<string, unknown> | undefined)?.key ?? "");
          return {
            ok: true,
            value: { clicked: { key, text: "Allow", bounds: [0, 0, 10, 10], byCoord: false } },
            ms: 1,
          };
        }
        return { ok: false, code: "unsupported", error: `unexpected op ${op}`, ms: 0 };
      }
    }
    const client = new AbortedForeignClient();
    const file = writeFlow({
      steps: [
        { launch: { app: "com.termux" } },
        { log: "after" },
      ],
    });
    const { result, output } = await withStdout(() =>
      runFlow(client, file, { json: true, hud: true, allowPermissions: true }),
    );
    expect(result).toBe(1);
    expect(client.taps).toBe(0);
    const doc = JSON.parse(output.trim().split("\n").pop() ?? "{}") as Record<string, unknown>;
    expect(doc.code).toBe("aborted");
  });

  test("wrong-package launch stops without retrying", async () => {
    class WrongPkgClient extends BridgeClient {
      launches = 0;

      constructor() {
        super({ url: "http://127.0.0.1:1", token: "0123456789abcdef" });
      }

      override async call<O extends OpName>(op: O, args?: OpArgs[O]): Promise<CommandResult> {
        if (op === "launch") {
          this.launches++;
          return { ok: true, value: { pkg: "com.termux", ms: 1 }, ms: 1 };
        }
        if (op === "tree") {
          return { ok: true, value: { ...permissionDialogTree(), pkg: "com.other.app", hash: "wrong-pkg" }, ms: 1 };
        }
        return { ok: false, code: "unsupported", error: `unexpected op ${op}`, ms: 0 };
      }
    }
    const client = new WrongPkgClient();
    const file = writeFlow({
      steps: [
        { launch: { app: "com.termux", timeoutMs: 150 } },
        { log: "after" },
      ],
    });
    const { result, output } = await withStdout(() =>
      runFlow(client, file, { json: true, allowDismiss: false }),
    );
    expect(result).toBe(1);
    expect(client.launches).toBe(1);
    const doc = JSON.parse(output.trim().split("\n").pop() ?? "{}") as Record<string, unknown>;
    expect(doc.code).toBe("landed_other_pkg");
  });
});

test("guard failures surface as step warnings", async () => {
  const { client: fakeClient, bridge } = makeClient();
  bridge.state.screen = "welcome";
  class GuardClickFailClient extends BridgeClient {
    failures = 1;

    override async call<O extends OpName>(op: O, args?: OpArgs[O]): Promise<CommandResult> {
      if (op === "click" && this.failures > 0) {
        this.failures--;
        return { ok: false, code: "device_error", error: "guard click failed", ms: 1 };
      }
      return fakeClient.call(op, args);
    }
  }
  const client = new GuardClickFailClient({ url: "http://127.0.0.1:1", token: "0123456789abcdef" });
  const file = writeFlow({
    guards: [{ sel: [{ text: "Logout" }], action: "click" }],
    steps: [{ log: "after" }],
  });
  const { result, output } = await withStdout(() => runFlow(client, file, { json: true }));
  expect(result).toBe(0);
  const records = output.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  const warnings = String((records[0]?.warnings as unknown[] | undefined)?.join(" "));
  expect(warnings).toContain("guard: click");
  expect(warnings).toContain("failed");
});

test("retry does not retry an AssertionError", async () => {
  const { client: fakeClient, bridge } = makeClient();
  class CurrentAppCounter extends BridgeClient {
    calls = 0;

    override async call<O extends OpName>(op: O, args?: OpArgs[O]): Promise<CommandResult> {
      if (op === "currentApp") this.calls++;
      return fakeClient.call(op, args);
    }
  }
  const client = new CurrentAppCounter({ url: bridge.url, token: bridge.token });
  const file = writeFlow({
    steps: [
      {
        retry: {
          attempts: 3,
          steps: [{ assert: { pkg: SETTINGS } }],
        },
      },
    ],
  });
  const { result } = await withStdout(() => runFlow(client, file, { json: true }));
  expect(result).toBe(5);
  expect(client.calls).toBe(1);
});

test("flow launch clamps its step timeout to the whole-run deadline", async () => {
  const seen: number[] = [];
  class RecordingLaunchClient extends BridgeClient {
    override async call<O extends OpName>(op: O, args?: OpArgs[O]): Promise<CommandResult> {
      if (op === "launch") {
        const timeout = (args as Record<string, unknown> | undefined)?.timeoutMs;
        seen.push(typeof timeout === "number" ? timeout : -1);
        return { ok: false, code: "timeout", error: "stop", ms: 1 };
      }
      return { ok: false, code: "unsupported", error: `unexpected op ${op}`, ms: 0 };
    }
  }
  const client = new RecordingLaunchClient({ url: "http://127.0.0.1:1", token: "0123456789abcdef" });
  const file = writeFlow({ steps: [{ launch: { app: "com.termux", timeoutMs: 58_000 } }] });
  const { result } = await withStdout(() => runFlow(client, file, { json: true, timeoutMs: 100 }));
  expect(result).toBe(4);
  expect(seen).toHaveLength(1);
  expect(seen[0]).toBeGreaterThan(0);
  expect(seen[0]).toBeLessThanOrEqual(100);
});

test("whole-run timeout aborts with exit 4 and cleans up", async () => {
  const { client } = makeClient();
  const file = writeFlow({ steps: [{ sleep: 5000 }] });
  const { result, output } = await withStdout(() =>
    runFlow(client, file, { json: true, timeoutMs: 50 }),
  );
  expect(result).toBe(4);
  const lines = output.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(lines.some((entry) => entry.code === "timeout")).toBe(true);
});

test("flow rejects an out-of-range timeout before running", async () => {
  const { client } = makeClient();
  const file = writeFlow({ steps: [{ sleep: 1 }] });
  const { result } = await withStderr(() => runFlow(client, file, { timeoutMs: 0 }));
  expect(result).toBe(2);
});

test("guards are bounded by the remaining whole-run deadline", async () => {
  const { client } = makeClient();
  const calls: { op: string; timeout?: number }[] = [];
  const slow = {
    call: async (op: string, args: unknown, timeout?: number) => {
      calls.push({ op, timeout });
      if (op === "click") {
        const { promise, resolve } = Promise.withResolvers<void>();
        setTimeout(resolve, 120);
        await promise;
      }
      return client.call(op as never, args as never, timeout as never);
    },
  } as unknown as BridgeClient;
  const flow = {
    name: "guarded",
    guards: [{ sel: [{ text: "Login" }], action: "click" }],
    steps: [{ log: "after guard" }],
  };
  const result = await runFlow(slow, writeFlow(flow), { timeoutMs: 50 });
  expect(result).toBe(4);
  const click = calls.find((entry) => entry.op === "click");
  expect(click?.timeout).toBeGreaterThan(0);
  expect(click?.timeout).toBeLessThanOrEqual(50);
});

test("relaunch landing on the wrong package stops even under onFail continue", async () => {
  let launches = 0;
  class ReplayWrongPkgClient extends BridgeClient {
    constructor() {
      super({ url: "http://127.0.0.1:1", token: "0123456789abcdef" });
    }
    override async call<O extends OpName>(op: O, args?: OpArgs[O]): Promise<CommandResult> {
      if (op === "launch") {
        launches++;
        return { ok: true, value: { pkg: "com.termux", ms: 1 }, ms: 1 };
      }
      if (op === "tree") {
        return {
          ok: true,
          value: {
            pkg: launches >= 2 ? "com.other.app" : "com.termux",
            activity: "com.termux/.Main",
            screen: { width: 1080, height: 2400 },
            rotation: 0,
            density: 2,
            ts: Date.now(),
            hash: launches >= 2 ? "wrong" : "empty",
            root: {
              key: "0",
              idx: 0,
              depth: 0,
              sid: "root",
              gid: "000000000000",
              cls: "android.widget.FrameLayout",
              id: "",
              text: "",
              desc: "",
              pkg: launches >= 2 ? "com.other.app" : "com.termux",
              bounds: [0, 0, 1080, 2400],
              clickable: false,
              longClickable: false,
              scrollable: false,
              editable: false,
              checkable: false,
              checked: false,
              selected: false,
              enabled: true,
              visible: true,
              focused: false,
              children: [],
            },
          },
          ms: 1,
        };
      }
      return { ok: false, code: "unsupported", error: `unexpected op ${op}`, ms: 0 };
    }
  }
  const client = new ReplayWrongPkgClient();
  const file = writeFlow({
    app: "com.termux",
    restart: true,
    steps: [
      { launch: { app: "com.termux", timeoutMs: 20 } },
      { click: { sel: [{ text: "Missing" }], timeoutMs: 20 }, onFail: "continue", recover: { relaunch: true, back: false } },
      { log: "must-not-run" },
    ],
  });
  const { result, output } = await withStdout(() =>
    runFlow(client, file, { json: true, allowDismiss: false }),
  );
  expect(result).toBe(1);
  expect(output).not.toContain("must-not-run");
  const last = JSON.parse(output.trim().split("\n").pop() ?? "{}") as Record<string, unknown>;
  expect(last.code).toBe("landed_other_pkg");
});

test("allowDismiss: false blocks recovery dialog dismissal", async () => {
  let dismissed = false;
  class DialogClient extends BridgeClient {
    constructor() {
      super({ url: "http://127.0.0.1:1", token: "0123456789abcdef" });
    }
    override async call<O extends OpName>(op: O): Promise<CommandResult> {
      if (op === "click") {
        dismissed = true;
        return { ok: true, value: {}, ms: 1 };
      }
      if (op === "tree") {
        return {
          ok: true,
          value: {
            pkg: "com.android.systemui",
            activity: "com.termux/.Main",
            screen: { width: 1080, height: 2400 },
            rotation: 0,
            density: 2,
            ts: Date.now(),
            hash: "dlg",
            root: {
              key: "0",
              idx: 0,
              depth: 0,
              sid: "root",
              gid: "000000000000",
              cls: "android.widget.FrameLayout",
              id: "",
              text: "",
              desc: "",
              pkg: "com.android.systemui",
              bounds: [0, 0, 1080, 2400],
              clickable: false,
              longClickable: false,
              scrollable: false,
              editable: false,
              checkable: false,
              checked: false,
              selected: false,
              enabled: true,
              visible: true,
              focused: false,
              children: [
                {
                  key: "0.0",
                  idx: 0,
                  depth: 1,
                  sid: "ok",
                  gid: "111111111111",
                  cls: "android.widget.Button",
                  id: "android:id/button1",
                  text: "Close",
                  desc: "",
                  pkg: "com.android.systemui",
                  bounds: [100, 100, 300, 180],
                  clickable: true,
                  longClickable: false,
                  scrollable: false,
                  editable: false,
                  checkable: false,
                  checked: false,
                  selected: false,
                  enabled: true,
                  visible: true,
                  focused: false,
                  children: [],
                },
              ],
            },
          },
          ms: 1,
        };
      }
      return { ok: false, code: "unsupported", error: `unexpected op ${op}`, ms: 0 };
    }
  }
  const file = writeFlow({
    steps: [{ click: { sel: [{ text: "Missing" }], timeoutMs: 20 }, recover: { back: false } }],
  });
  const { result } = await withStdout(() =>
    runFlow(new DialogClient(), file, { json: true, allowDismiss: false }),
  );
  expect(result).toBe(1);
  expect(dismissed).toBe(false);
  await withStdout(() => runFlow(new DialogClient(), file, { json: true }));
  expect(dismissed).toBe(true);
});

describe("runFlow structural graph recording", () => {
  const loginFlow = () => ({
    name: "recorded",
    app: PKG,
    steps: [
      { launch: { app: PKG } },
      { waitFor: { sel: [{ text: "Sign in" }], timeoutMs: 3000 } },
      { type: { sel: [{ id: "username" }], text: "bob" } },
      { click: { sel: [{ text: "Login" }] } },
      { assert: { sel: [{ textContains: "Welcome" }], exists: true, timeoutMs: 3000 } },
    ],
  });

  test("records screens and a verified click edge by default", async () => {
    const { client } = makeClient();
    const dir = mkdtempSync(join(tmpdir(), "axui-graph-flow-"));
    try {
      const result = await withStdout(() => runFlow(client, writeFlow(loginFlow()), { graphDir: dir }));
      expect(result.result).toBe(0);
      const entries = listGraphs(dir);
      expect(entries).toHaveLength(1);
      const graph = JSON.parse(readFileSync(entries[0]!.path, "utf8")) as GraphFile;
      expect(graph.pkg).toBe(PKG);
      expect(graph.screens.length).toBeGreaterThanOrEqual(2);
      expect(graph.edges.some((edge) => edge.action.kind === "click")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20000);

  test("graph:false and AX_GRAPH=0 skip recording", async () => {
    const offDir = mkdtempSync(join(tmpdir(), "axui-graph-flow-off-"));
    const envDir = mkdtempSync(join(tmpdir(), "axui-graph-flow-env-"));
    const saved = process.env.AX_GRAPH;
    try {
      const disabled = await withStdout(() =>
        runFlow(makeClient().client, writeFlow(loginFlow()), { graphDir: offDir, graph: false }),
      );
      expect(disabled.result).toBe(0);
      expect(listGraphs(offDir)).toEqual([]);

      process.env.AX_GRAPH = "0";
      const envDisabled = await withStdout(() =>
        runFlow(makeClient().client, writeFlow(loginFlow()), { graphDir: envDir }),
      );
      expect(envDisabled.result).toBe(0);
      expect(listGraphs(envDir)).toEqual([]);
    } finally {
      if (saved === undefined) delete process.env.AX_GRAPH;
      else process.env.AX_GRAPH = saved;
      rmSync(offDir, { recursive: true, force: true });
      rmSync(envDir, { recursive: true, force: true });
    }
  }, 30000);

  test("a symlinked graphDir never fails the flow", async () => {
    const { client } = makeClient();
    const dir = mkdtempSync(join(tmpdir(), "axui-graph-flow-link-"));
    try {
      const real = join(dir, "real");
      const link = join(dir, "link");
      mkdirSync(real, { mode: 0o700 });
      symlinkSync(real, link);
      const result = await withStderr(() =>
        withStdout(() => runFlow(client, writeFlow(loginFlow()), { graphDir: link })),
      );
      expect(result.result.result).toBe(0);
      expect(listGraphs(link)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20000);
});

describe("flow graph edge accuracy and privacy", () => {
  function graphNode(spec: Partial<UiNode> & { cls: string }, children: UiNode[] = []): UiNode {
    return {
      key: "",
      idx: 0,
      depth: 0,
      sid: "",
      gid: "",
      id: "",
      text: "",
      desc: "",
      pkg: PKG,
      clickable: false,
      longClickable: false,
      scrollable: false,
      editable: false,
      checkable: false,
      checked: false,
      selected: false,
      enabled: true,
      visible: true,
      focused: false,
      bounds: [0, 0, 0, 0],
      ...spec,
      children,
    };
  }

  function graphTree(hash: string, children: UiNode[]): TreeInfo {
    return {
      pkg: PKG,
      activity: ".Main",
      screen: { width: 1080, height: 2400 },
      rotation: 0,
      density: 1,
      ts: 1,
      hash,
      root: graphNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, children),
    };
  }

  class KeyGraphClient extends BridgeClient {
    index = 0;
    constructor() {
      super({ url: "http://127.0.0.1:1", token: "0123456789abcdef" });
    }
    private treeFor(index: number): TreeInfo {
      if (index === 0) return graphTree("k0", [graphNode({ cls: "android.widget.Button", text: "Start", clickable: true, bounds: [0, 0, 100, 100] })]);
      if (index === 1) return graphTree("k1", [graphNode({ cls: "android.widget.EditText", id: "mid", editable: true, bounds: [0, 0, 100, 100] })]);
      return graphTree("k2", [graphNode({ cls: "android.widget.TextView", text: "End", bounds: [0, 0, 100, 100] })]);
    }
    override async call<O extends OpName>(op: O, args?: OpArgs[O]): Promise<CommandResult> {
      if (op === "apps") return { ok: true, value: { apps: [{ pkg: PKG, label: "Example" }] }, ms: 1 };
      if (op === "launch") return { ok: true, value: { pkg: PKG, ms: 1 }, ms: 1 };
      if (op === "idle") {
        const tree = this.treeFor(this.index);
        return { ok: true, value: { stable: true, hash: tree.hash, waitedMs: 0 }, ms: 1 };
      }
      if (op === "tree") return { ok: true, value: this.treeFor(this.index), ms: 1 };
      if (op === "key") {
        const name = String((args as Record<string, unknown> | undefined)?.name ?? "");
        if (name === "back" || name === "home") this.index = Math.min(this.index + 1, 2);
        return { ok: true, value: { name }, ms: 1 };
      }
      return { ok: false, code: "unsupported", error: `unexpected op ${op}`, ms: 0 };
    }
  }

  test("records back/home key edges but never maps recents to back", async () => {
    const backDir = mkdtempSync(join(tmpdir(), "axui-graph-flow-key-"));
    const recentsDir = mkdtempSync(join(tmpdir(), "axui-graph-flow-recents-"));
    try {
      const back = await withStdout(() =>
        runFlow(
          new KeyGraphClient(),
          writeFlow({
            app: PKG,
            steps: [
              { launch: { app: PKG } },
              { key: { name: "back" } },
              { waitFor: { sel: [{ id: "mid" }], timeoutMs: 1000 } },
              { key: { name: "home" } },
              { waitFor: { sel: [{ text: "End" }], timeoutMs: 1000 } },
            ],
          }),
          { graphDir: backDir },
        ),
      );
      expect(back.result).toBe(0);
      const backGraph = JSON.parse(readFileSync(listGraphs(backDir)[0]!.path, "utf8")) as GraphFile;
      const names = backGraph.edges.flatMap((edge) => (edge.action.kind === "key" ? [edge.action.name] : []));
      expect(names).toContain("back");
      expect(names).toContain("home");

      const recents = await withStdout(() =>
        runFlow(
          new KeyGraphClient(),
          writeFlow({ app: PKG, steps: [{ launch: { app: PKG } }, { key: { name: "recents" } }] }),
          { graphDir: recentsDir },
        ),
      );
      expect(recents.result).toBe(0);
      const recentsGraph = JSON.parse(readFileSync(listGraphs(recentsDir)[0]!.path, "utf8")) as GraphFile;
      expect(recentsGraph.edges).toEqual([]);
    } finally {
      rmSync(backDir, { recursive: true, force: true });
      rmSync(recentsDir, { recursive: true, force: true });
    }
  }, 20000);

  test("records the relocated source screen after a stale_key click", async () => {
    const dir = mkdtempSync(join(tmpdir(), "axui-graph-flow-relocate-"));
    const go = (gid: string) => graphNode({ cls: "android.widget.Button", text: "Go", id: "go", gid, clickable: true, bounds: [0, 0, 100, 100] });
    const first = graphTree("s1", [go("gid-before")]);
    const relocated = graphTree("s2", [graphNode({ cls: "android.widget.TextView", text: "Moved", id: "moved", bounds: [0, 0, 100, 100] }), go("gid-relocated")]);
    const after = graphTree("s3", [graphNode({ cls: "android.widget.TextView", text: "Done", id: "done", bounds: [0, 0, 100, 100] })]);
    class RelocatedClickClient extends BridgeClient {
      dumps = 0;
      clicks = 0;
      constructor() {
        super({ url: "http://127.0.0.1:1", token: "0123456789abcdef" });
      }
      override async call<O extends OpName>(op: O, _args?: OpArgs[O]): Promise<CommandResult> {
        if (op === "tree") {
          this.dumps += 1;
          const tree = this.clicks >= 2 ? after : this.dumps >= 2 ? relocated : first;
          return { ok: true, value: tree, ms: 1 };
        }
        if (op === "click") {
          this.clicks += 1;
          if (this.clicks === 1) return { ok: false, code: "stale_key", error: "node is stale", ms: 1 };
          return { ok: true, value: { clicked: { key: "0.1", text: "Go", bounds: [0, 0, 100, 100], byCoord: false } }, ms: 1 };
        }
        return { ok: false, code: "unsupported", error: `unexpected op ${op}`, ms: 0 };
      }
    }
    try {
      const result = await withStdout(() =>
        runFlow(
          new RelocatedClickClient(),
          writeFlow({ steps: [{ click: { sel: [{ text: "Go" }] } }] }),
          { graphDir: dir },
        ),
      );
      expect(result.result).toBe(0);
      const graph = JSON.parse(readFileSync(listGraphs(dir)[0]!.path, "utf8")) as GraphFile;
      const clickEdge = graph.edges.find((edge) => edge.action.kind === "click");
      expect(clickEdge?.from).toBe(graphScreenIdOf(relocated));
      expect(clickEdge?.to).toBe(graphScreenIdOf(after));
      expect(clickEdge?.from).not.toBe(graphScreenIdOf(first));
      expect(clickEdge?.action).toEqual({ kind: "click", gid: "gid-relocated" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20000);

  test("a failed verified click with onFail continue records no edge", async () => {
    const dir = mkdtempSync(join(tmpdir(), "axui-graph-flow-failed-click-"));
    const screen = graphTree("f1", [
      graphNode(
        { cls: "android.widget.FrameLayout", id: "panel", bounds: [0, 0, 200, 200] },
        [graphNode({ cls: "android.widget.Button", text: "Go", id: "go", gid: "gid-go", clickable: true, bounds: [0, 0, 100, 100] })],
      ),
    ]);
    class VerifyFailClient extends BridgeClient {
      constructor() {
        super({ url: "http://127.0.0.1:1", token: "0123456789abcdef" });
      }
      override async call<O extends OpName>(op: O): Promise<CommandResult> {
        if (op === "launch") return { ok: true, value: { pkg: PKG, ms: 1 }, ms: 1 };
        if (op === "idle") return { ok: true, value: { stable: true, hash: screen.hash, waitedMs: 0 }, ms: 1 };
        if (op === "tree") return { ok: true, value: screen, ms: 1 };
        if (op === "click") return { ok: true, value: { clicked: { key: "0.0", text: "Go", bounds: [0, 0, 100, 100], byCoord: false } }, ms: 1 };
        if (op === "key") return { ok: true, value: { name: "back" }, ms: 1 };
        return { ok: false, code: "unsupported", error: `unexpected op ${op}`, ms: 0 };
      }
    }
    try {
      const result = await withStdout(() =>
        runFlow(
          new VerifyFailClient(),
          writeFlow({
            app: PKG,
            steps: [
              { launch: { app: PKG } },
              {
                click: {
                  sel: [{ text: "Go" }],
                  verifyText: "Missing",
                  timeoutMs: 20,
                },
                onFail: "continue",
                recover: false,
              },
              { key: { name: "back" } },
              { waitFor: { sel: [{ text: "Go" }], timeoutMs: 200 } },
            ],
          }),
          { graphDir: dir, within: [{ id: "panel" }] },
        ),
      );
      expect(result.result).toBe(5);
      const graph = JSON.parse(readFileSync(listGraphs(dir)[0]!.path, "utf8")) as GraphFile;
      expect(graph.edges).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20000);

  test("sleep between a click and an assert prevents a stale edge", async () => {
    const dir = mkdtempSync(join(tmpdir(), "axui-graph-flow-sleep-barrier-"));
    const screen = graphTree("b1", [graphNode({ cls: "android.widget.Button", text: "Go", id: "go", gid: "gid-go", clickable: true, bounds: [0, 0, 100, 100] })]);
    class SleepBarrierClient extends BridgeClient {
      constructor() {
        super({ url: "http://127.0.0.1:1", token: "0123456789abcdef" });
      }
      override async call<O extends OpName>(op: O): Promise<CommandResult> {
        if (op === "launch") return { ok: true, value: { pkg: PKG, ms: 1 }, ms: 1 };
        if (op === "idle") return { ok: true, value: { stable: true, hash: screen.hash, waitedMs: 0 }, ms: 1 };
        if (op === "tree") return { ok: true, value: screen, ms: 1 };
        if (op === "click") return { ok: true, value: { clicked: { key: "0.0", text: "Go", bounds: [0, 0, 100, 100], byCoord: false } }, ms: 1 };
        return { ok: false, code: "unsupported", error: `unexpected op ${op}`, ms: 0 };
      }
    }
    try {
      const result = await withStdout(() =>
        runFlow(
          new SleepBarrierClient(),
          writeFlow({
            app: PKG,
            steps: [
              { launch: { app: PKG } },
              { click: { sel: [{ text: "Go" }] } },
              { sleep: 10 },
              { assert: { sel: [{ text: "Go" }], exists: true, timeoutMs: 200 } },
            ],
          }),
          { graphDir: dir },
        ),
      );
      expect(result.result).toBe(0);
      const graph = JSON.parse(readFileSync(listGraphs(dir)[0]!.path, "utf8")) as GraphFile;
      expect(graph.edges.some((edge) => edge.action.kind === "click")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20000);

  test("focused typing records the editable gid without typed text or a value hash", async () => {
    const dir = mkdtempSync(join(tmpdir(), "axui-graph-flow-type-"));
    const secret = "hunter2-flow-secret";
    let field: UiNode;
    let root: TreeInfo;
    field = graphNode({
      cls: "android.widget.EditText",
      id: "secret-field",
      gid: "gid-secret-field",
      editable: true,
      focused: true,
      bounds: [100, 400, 980, 520],
    });
    root = graphTree("t1", [field]);
    class FocusedTypeClient extends BridgeClient {
      constructor() {
        super({ url: "http://127.0.0.1:1", token: "0123456789abcdef" });
      }
      override async call<O extends OpName>(op: O, args?: OpArgs[O]): Promise<CommandResult> {
        if (op === "tree") return { ok: true, value: structuredClone(root), ms: 1 };
        if (op === "setText") {
          field.text = String((args as Record<string, unknown> | undefined)?.text ?? "");
          root.hash = "t2";
          return { ok: true, value: { key: "0.0", text: field.text }, ms: 1 };
        }
        return { ok: false, code: "unsupported", error: `unexpected op ${op}`, ms: 0 };
      }
    }
    try {
      const result = await withStdout(() =>
        runFlow(
          new FocusedTypeClient(),
          writeFlow({
            steps: [{ waitFor: { sel: [{ id: "secret-field" }], timeoutMs: 1000 } }, { type: { text: secret } }],
          }),
          { graphDir: dir },
        ),
      );
      expect(result.result).toBe(0);
      const entries = listGraphs(dir);
      expect(entries).toHaveLength(1);
      const raw = readFileSync(entries[0]!.path, "utf8");
      const graph = JSON.parse(raw) as GraphFile;
      const typeEdge = graph.edges.find((edge) => edge.action.kind === "type");
      expect(typeEdge?.action).toEqual({ kind: "type", gid: "gid-secret-field" });
      expect(raw).not.toContain(secret);
      expect(raw).not.toContain("valueHash");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20000);
});

describe("graph capture isolation", () => {
  function node(spec: Partial<UiNode> & { cls: string }, children: UiNode[] = []): UiNode {
    return {
      key: "",
      idx: 0,
      depth: 0,
      sid: "",
      gid: "",
      id: "",
      text: "",
      desc: "",
      pkg: PKG,
      clickable: false,
      longClickable: false,
      scrollable: false,
      editable: false,
      checkable: false,
      checked: false,
      selected: false,
      enabled: true,
      visible: true,
      focused: false,
      bounds: [0, 0, 0, 0],
      ...spec,
      children,
    };
  }

  function tree(hash: string, children: UiNode[]): TreeInfo {
    return {
      pkg: PKG,
      activity: ".Main",
      screen: { width: 1080, height: 2400 },
      rotation: 0,
      density: 1,
      ts: 1,
      hash,
      root: node({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, children),
    };
  }

  test("a stalled post-action tree clears the cached screen and never blocks the flow", async () => {
    const dir = mkdtempSync(join(tmpdir(), "axui-graph-stall-"));
    const first = tree("c1", [node({ cls: "android.widget.Button", text: "Go", id: "go", clickable: true, bounds: [0, 0, 100, 100] })]);
    const second = tree("c2", [node({ cls: "android.widget.TextView", text: "Next", id: "next", bounds: [0, 0, 100, 100] })]);
    class StalledCaptureClient extends BridgeClient {
      stallNextTree = false;
      current = first;
      constructor() {
        super({ url: "http://127.0.0.1:1", token: "0123456789abcdef" });
      }
      override async call<O extends OpName>(op: O): Promise<CommandResult> {
        if (op === "tree") {
          if (this.stallNextTree) {
            this.stallNextTree = false;
            return new Promise<never>(() => {});
          }
          return { ok: true, value: this.current, ms: 1 };
        }
        if (op === "click") {
          this.stallNextTree = true;
          return { ok: true, value: { clicked: { key: "0.0", text: "Go", bounds: [0, 0, 100, 100], byCoord: false } }, ms: 1 };
        }
        if (op === "key") {
          this.current = second;
          return { ok: true, value: { name: "back" }, ms: 1 };
        }
        return { ok: false, code: "unsupported", error: `unexpected op ${op}`, ms: 0 };
      }
    }
    try {
      const started = Date.now();
      const result = await withStdout(() =>
        runFlow(
          new StalledCaptureClient(),
          writeFlow({ steps: [{ click: { sel: [{ text: "Go" }] } }] }),
          { graphDir: dir, timeoutMs: 1000 },
        ),
      );
      expect(result.result).toBe(0);
      expect(Date.now() - started).toBeLessThan(1000);
      // The stalled closing capture was skipped/failed cleanly: no graph was written.
      expect(listGraphs(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20000);

  test("slow health/apps probes never consume do or flow action budget", async () => {
    const flowDir = mkdtempSync(join(tmpdir(), "axui-graph-probe-flow-"));
    const doDir = mkdtempSync(join(tmpdir(), "axui-graph-probe-do-"));
    class SlowProbeClient extends BridgeClient {
      private readonly current = tree("p1", [node({ cls: "android.widget.TextView", text: "Ready", bounds: [0, 0, 100, 100] })]);
      constructor() {
        super({ url: "http://127.0.0.1:1", token: "0123456789abcdef" });
      }
      override health(): Promise<never> {
        return new Promise<never>(() => {});
      }
      override async call<O extends OpName>(op: O): Promise<CommandResult> {
        if (op === "apps") return new Promise<never>(() => {});
        if (op === "launch") return { ok: true, value: { pkg: PKG, ms: 1 }, ms: 1 };
        if (op === "idle") return { ok: true, value: { stable: true, hash: this.current.hash, waitedMs: 0 }, ms: 1 };
        if (op === "tree") return { ok: true, value: this.current, ms: 1 };
        return { ok: false, code: "unsupported", error: `unexpected op ${op}`, ms: 0 };
      }
    }
    try {
      const flowStarted = Date.now();
      const flow = await withStdout(() =>
        runFlow(
          new SlowProbeClient(),
          writeFlow({ steps: [{ launch: { app: PKG } }, { sleep: 10 }] }),
          { graphDir: flowDir, timeoutMs: 1200 },
        ),
      );
      expect(flow.result).toBe(0);
      expect(Date.now() - flowStarted).toBeLessThan(1500);

      const doStarted = Date.now();
      const done = await runDo(new SlowProbeClient(), {
        steps: [{ action: "open", app: PKG }],
        graphDir: doDir,
        timeoutMs: 1200,
      });
      expect(done.ok).toBe(true);
      expect(Date.now() - doStarted).toBeLessThan(1500);
    } finally {
      rmSync(flowDir, { recursive: true, force: true });
      rmSync(doDir, { recursive: true, force: true });
    }
  }, 30000);

  test("a tight timeout is not consumed by slow capture or health/apps probes", async () => {
    const captureDir = mkdtempSync(join(tmpdir(), "axui-graph-tight-capture-"));
    const probeDir = mkdtempSync(join(tmpdir(), "axui-graph-tight-probe-"));
    const doDir = mkdtempSync(join(tmpdir(), "axui-graph-tight-do-"));
    const first = tree("t1", [node({ cls: "android.widget.Button", text: "Go", id: "go", clickable: true, bounds: [0, 0, 100, 100] })]);
    class StalledCaptureClient extends BridgeClient {
      stallNextTree = false;
      constructor() {
        super({ url: "http://127.0.0.1:1", token: "0123456789abcdef" });
      }
      override async call<O extends OpName>(op: O): Promise<CommandResult> {
        if (op === "tree") {
          if (this.stallNextTree) {
            this.stallNextTree = false;
            return new Promise<never>(() => {});
          }
          return { ok: true, value: first, ms: 1 };
        }
        if (op === "click") {
          this.stallNextTree = true;
          return { ok: true, value: { clicked: { key: "0.0", text: "Go", bounds: [0, 0, 100, 100], byCoord: false } }, ms: 1 };
        }
        return { ok: false, code: "unsupported", error: `unexpected op ${op}`, ms: 0 };
      }
    }
    const empty = tree("", []);
    class TightProbeClient extends BridgeClient {
      constructor() {
        super({ url: "http://127.0.0.1:1", token: "0123456789abcdef" });
      }
      override health(): Promise<never> {
        return new Promise<never>(() => {});
      }
      override async call<O extends OpName>(op: O): Promise<CommandResult> {
        if (op === "apps") return new Promise<never>(() => {});
        if (op === "launch") return { ok: true, value: { pkg: PKG, ms: 1 }, ms: 1 };
        if (op === "idle") return { ok: true, value: { stable: true, hash: "", waitedMs: 0 }, ms: 1 };
        if (op === "tree") return { ok: true, value: empty, ms: 1 };
        return { ok: false, code: "unsupported", error: `unexpected op ${op}`, ms: 0 };
      }
    }
    try {
      const captureStarted = Date.now();
      const capture = await withStdout(() =>
        runFlow(
          new StalledCaptureClient(),
          writeFlow({ steps: [{ click: { sel: [{ text: "Go" }] } }] }),
          { graphDir: captureDir, timeoutMs: 500 },
        ),
      );
      expect(capture.result).toBe(0);
      expect(Date.now() - captureStarted).toBeLessThan(500);

      const probe = await withStdout(() =>
        runFlow(
          new TightProbeClient(),
          writeFlow({ steps: [{ launch: { app: PKG } }, { sleep: 10 }] }),
          { graphDir: probeDir, timeoutMs: 250 },
        ),
      );
      expect(probe.result).toBe(0);

      const done = await runDo(new TightProbeClient(), {
        steps: [{ action: "open", app: PKG }],
        graphDir: doDir,
        timeoutMs: 250,
      });
      expect(done.ok).toBe(true);
    } finally {
      rmSync(captureDir, { recursive: true, force: true });
      rmSync(probeDir, { recursive: true, force: true });
      rmSync(doDir, { recursive: true, force: true });
    }
  }, 20000);

  test("requests no tree after the last step under a tight deadline", async () => {
    const dir = mkdtempSync(join(tmpdir(), "axui-graph-noextra-"));
    const screen = tree("n1", [node({ cls: "android.widget.TextView", text: "Ready", bounds: [0, 0, 100, 100] })]);
    class CountingClient extends BridgeClient {
      treeCalls = 0;
      constructor() {
        super({ url: "http://127.0.0.1:1", token: "0123456789abcdef" });
      }
      override async call<O extends OpName>(op: O): Promise<CommandResult> {
        if (op === "tree") {
          this.treeCalls += 1;
          return { ok: true, value: screen, ms: 1 };
        }
        return { ok: false, code: "unsupported", error: `unexpected op ${op}`, ms: 0 };
      }
    }
    try {
      const client = new CountingClient();
      const result = await withStdout(() =>
        runFlow(client, writeFlow({ steps: [{ waitFor: { sel: [{ text: "Ready" }], timeoutMs: 100 } }] }), {
          graphDir: dir,
          timeoutMs: 250,
        }),
      );
      expect(result.result).toBe(0);
      // One recovery snapshot plus the step lookup; the graph must add none.
      expect(client.treeCalls).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20000);
});
