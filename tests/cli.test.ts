import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveGraph } from "../src/graph.ts";
import type { GraphFile } from "../src/types.ts";
import {
  PKG,
  SERVICE_PKG,
  SETTINGS,
  URI_PKG,
  startFakeBridge,
  writeFakeAdb,
  writeFakeAm,
  type FakeBridge,
  type FakeBridgeOptions,
} from "./fake-device.ts";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const BASE_ENV = process.env as Record<string, string | undefined>;

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

function envFor(bridge: FakeBridge, token = bridge.token): Record<string, string | undefined> {
  return {
    ...BASE_ENV,
    AX_URL: bridge.url,
    AX_TOKEN: token,
    AX_CONFIG_DIR: mkdtempSync(join(tmpdir(), "axui-test-")),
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

function pngSize(bytes: Buffer): { width: number; height: number } {
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

async function runCli(args: string[], env: Record<string, string | undefined>): Promise<CliResult> {
  const proc = Bun.spawn([process.execPath, CLI, ...args], { env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

async function readUntil(stream: ReadableStream<Uint8Array>, needle: string, timeoutMs = 5000): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  let text = "";
  const timer = setTimeout(() => {
    reject(new Error(`timed out waiting for ${JSON.stringify(needle)}; saw: ${text}`));
  }, timeoutMs);
  const pump = async (): Promise<void> => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        reject(new Error(`stream ended before ${JSON.stringify(needle)}; saw: ${text}`));
        return;
      }
      text += decoder.decode(value, { stream: true });
      if (text.includes(needle)) {
        clearTimeout(timer);
        resolve(text);
        return;
      }
    }
  };
  void pump().catch((err: unknown) => {
    clearTimeout(timer);
    reject(err);
  });
  return promise;
}

const bridges: FakeBridge[] = [];

// Integration tests use a real loopback server; wait for it to accept
// connections instead of guessing a startup delay.
async function bridge(token?: string, opts: FakeBridgeOptions = {}): Promise<FakeBridge> {
  const fake = startFakeBridge({ ...opts, ...(token === undefined ? {} : { token }) });
  bridges.push(fake);
  const deadline = Date.now() + 2000;
  for (;;) {
    try {
      const res = await fetch(fake.url + "/health", { headers: { "x-ax-token": fake.token } });
      if (res.ok) return fake;
    } catch {
      // server has not bound its socket yet
    }
    if (Date.now() >= deadline) throw new Error(`fake bridge at ${fake.url} did not start`);
    await Bun.sleep(10);
  }
}

afterEach(() => {
  for (const fake of bridges.splice(0)) fake.stop();
});

describe("ax CLI", () => {
  test("tree --json emits the dump on stdout", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const result = await runCli(["inspect", "--full", "--json"], env);
    expect(result.code).toBe(0);
    const tree = obj(JSON.parse(result.stdout));
    const root = obj(tree.root);
    expect(tree.pkg).toBe(PKG);
    expect(root.key).toBe("0");
    expect(Array.isArray(root.children)).toBe(true);
    expect(result.stderr).toBe("");
  });

  test("tree default renders human output only on stderr", async () => {
    const fake = await bridge();
    const result = await runCli(["inspect", "--full"], envFor(fake));
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Sign in");
  });

  test("inspect --query finds word matches with selector advice", async () => {
    const fake = await bridge();
    const result = await runCli(["inspect", "--query", "Sign in", "--json"], envFor(fake));
    expect(result.code).toBe(0);
    const doc = obj(JSON.parse(result.stdout));
    expect(doc.matched).toBeGreaterThan(0);
    const matches = list(doc.matches).map(obj);
    expect(matches.some((match) => match.text === "Sign in")).toBe(true);
    expect(matches[0]?.recommendedKind).toBeDefined();
  });

  test("inspect --query reports an empty match set for an unknown word", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const missing = await runCli(["inspect", "--query", "nope", "--json"], env);
    expect(missing.code).toBe(0);
    const doc = obj(JSON.parse(missing.stdout));
    expect(doc.matched).toBe(0);
    expect(list(doc.matches)).toHaveLength(0);
  });

  test("type into #username then click Login transitions to Welcome", async () => {
    const fake = await bridge();
    const env = envFor(fake);

    const typed = await runCli(["act", "type", "--id", "username", "--value", "bob"], env);
    expect(typed.code).toBe(0);
    expect(fake.state.fields.username).toBe("bob");

    const clicked = await runCli(["act", "click", "--text", "Login"], env);
    expect(clicked.code).toBe(0);
    expect(fake.state.screen).toBe("welcome");

    const welcome = await runCli(["inspect", "--query", "Welcome, bob", "--json"], env);
    expect(welcome.code).toBe(0);
    const matches = list(obj(JSON.parse(welcome.stdout)).matches).map(obj);
    expect(matches.some((match) => match.text === "Welcome, bob")).toBe(true);
  });

  test("selector click resolves the node with one tree dump", async () => {
    const fake = await bridge();
    fake.state.fields.username = "bob";
    const env = envFor(fake);
    const before = fake.state.opLog.length;
    const clicked = await runCli(["act", "click", "--text", "Login", "--json"], env);
    expect(clicked.code).toBe(0);
    expect(fake.state.screen).toBe("welcome");
    const ops = fake.state.opLog.slice(before);
    expect(ops.filter((op) => op === "tree")).toHaveLength(1);
    expect(ops).toEqual(["tree", "act"]);
    const doc = obj(JSON.parse(clicked.stdout));
    expect(doc.ok).toBe(true);
    expect(doc.action).toBe("click");
  });

  test("act rejects an empty selector value without acting", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const result = await runCli(["act", "click", "--text", "", "--json"], env);
    expect(result.code).toBe(2);
    expect(fake.state.lastAction).toBeNull();
  });

  test("act scrollUntil finds a row revealed by scrolling", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const result = await runCli(
      ["act", "scrollUntil", "--node", "0.4", "--text-contains", "Hidden", "--direction", "down", "--max-scrolls", "2", "--json"],
      env,
    );
    expect(result.code).toBe(0);
    const doc = obj(JSON.parse(result.stdout));
    expect(doc).toMatchObject({ ok: true, action: "scrollUntil", found: true, scrolls: 1 });
    expect(obj(doc.node).text).toBe("Hidden action");
    expect(obj(doc.observed).pkg).toBe(PKG);
    expect(fake.state.swipes).toBe(1);
    expect(fake.state.lastAction).toBe("scrollUntil:forward");
  });

  test("act scrollUntil reports not_found and gates its flags to the action", async () => {
    const fake = await bridge();
    const env = envFor(fake);

    const missing = await runCli(
      ["act", "scrollUntil", "--text", "No such row", "--max-scrolls", "1", "--json"],
      env,
    );
    expect(missing.code).toBe(1);
    expect(obj(JSON.parse(missing.stdout)).code).toBe("not_found");

    const forbidden = await runCli(["act", "click", "--text", "Login", "--desc-contains", "x"], env);
    expect(forbidden.code).toBe(2);
    expect(forbidden.stderr).toContain("only valid for scrollUntil");

    const noPredicate = await runCli(["act", "scrollUntil", "--sid", "abc"], env);
    expect(noPredicate.code).toBe(2);
    expect(noPredicate.stderr).toContain("at least one");
  });

  test("act scrollUntil honors --appear verification", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const failed = await runCli(
      [
        "act",
        "scrollUntil",
        "--text-contains",
        "Hidden",
        "--appear",
        "definitely-absent",
        "--timeout",
        "200",
        "--json",
      ],
      env,
    );
    expect(failed.code).toBe(5);
    const doc = obj(JSON.parse(failed.stdout));
    expect(doc).toMatchObject({
      ok: false,
      action: "scrollUntil",
      found: true,
      scrolls: 1,
      verified: false,
      code: "assertion",
    });
  });

  test("type --key targets an editable node directly", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const tree = await runCli(["inspect", "--full", "--json"], env);
    const children = list(obj(obj(JSON.parse(tree.stdout)).root).children).map(obj);
    const field = children.find((child) => child.id === "username");
    expect(field).toBeDefined();
    if (!field) throw new Error("username field missing from tree");

    const typed = await runCli(["act", "type", "--node", String(field.key), "--value", "alice", "--clear"], env);
    expect(typed.code).toBe(0);
    expect(fake.state.fields.username).toBe("alice");
  });

  test("type selector re-resolves after a stale key", async () => {
    const fake = await bridge();
    fake.state.setTextFailures = 1;
    const env = envFor(fake);
    const before = fake.state.opLog.length;
    const typed = await runCli(["act", "type", "--id", "username", "--value", "bob", "--json"], env);
    expect(typed.code).toBe(0);
    expect(fake.state.fields.username).toBe("bob");
    expect(fake.state.opLog.slice(before)).toEqual(["tree", "tree", "setText", "tree", "setText"]);
    const doc = obj(JSON.parse(typed.stdout));
    expect(doc.ok).toBe(true);
    expect(doc.key).toBe("0.1");
  });

  test("type selector is ambiguous unless --first", async () => {
    const fake = await bridge();
    fake.state.screen = "dupedit";
    const env = envFor(fake);
    const ambiguous = await runCli(["act", "type", "--id", "field", "--value", "zz", "--json"], env);
    expect(ambiguous.code).toBe(1);
    const doc = obj(JSON.parse(ambiguous.stdout));
    expect(doc.code).toBe("ambiguous");
    expect(list(doc.candidates)).toHaveLength(2);
    expect(fake.state.fields.field).toBeUndefined();

    const first = await runCli(["act", "type", "--id", "field", "--value", "zz", "--first", "--json"], env);
    expect(first.code).toBe(0);
    expect(fake.state.fields.field).toBe("zz");
  });

  test("type rejects a selector mixed with --node or --sid", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    for (const args of [
      ["act", "type", "--id", "username", "--node", "0.1", "--value", "bob"],
      ["act", "type", "--text", "Sign in", "--sid", "abc", "--value", "bob"],
    ]) {
      const before = fake.state.opLog.length;
      const result = await runCli(args, env);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain("not both");
      expect(fake.state.opLog.slice(before)).toEqual([]);
    }
    expect(fake.state.fields.username).toBe("");
  });

  test("init refuses to erase a saved token without --force", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const path = join(String(env.AX_CONFIG_DIR), "config.json");
    writeFileSync(path, JSON.stringify({ url: "http://127.0.0.1:1111", token: "saved-token" }));
    const refused = await runCli(["init"], env);
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain("--force");
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      url: "http://127.0.0.1:1111",
      token: "saved-token",
    });

    const forced = await runCli(["init", "--force"], env);
    expect(forced.code).toBe(0);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      url: "http://127.0.0.1:9318",
      token: "",
    });
  });

  test("init rewrites the URL when no token is saved and creates a missing config", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const path = join(String(env.AX_CONFIG_DIR), "config.json");
    writeFileSync(path, JSON.stringify({ url: "http://127.0.0.1:1111", token: "" }));
    const rewrite = await runCli(["init"], env);
    expect(rewrite.code).toBe(0);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      url: "http://127.0.0.1:9318",
      token: "",
    });

    const freshEnv = envFor(fake);
    const freshPath = join(String(freshEnv.AX_CONFIG_DIR), "config.json");
    const created = await runCli(["init"], freshEnv);
    expect(created.code).toBe(0);
    expect(JSON.parse(readFileSync(freshPath, "utf8"))).toEqual({
      url: "http://127.0.0.1:9318",
      token: "",
    });
  });

  test("launch by package switches the active package", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const launched = await runCli(["open", SETTINGS], env);
    expect(launched.code).toBe(0);

    const tree = await runCli(["inspect", "--full", "--json"], env);
    expect(obj(JSON.parse(tree.stdout)).pkg).toBe(SETTINGS);
  });

  test("launch by label resolves through apps", async () => {
    const fake = await bridge();
    const launched = await runCli(["open", "Settings"], envFor(fake));
    expect(launched.code).toBe(0);
    expect(fake.state.pkg).toBe(SETTINGS);
  });

  test("apps --json lists packages", async () => {
    const fake = await bridge();
    const result = await runCli(["apps", "--json"], envFor(fake));
    expect(result.code).toBe(0);
    const apps = list(JSON.parse(result.stdout)).map(obj);
    expect(apps.map((app) => app.pkg)).toContain(SETTINGS);
  });

  test("shot decodes the screenshot to the requested file", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const target = join(String(env.AX_CONFIG_DIR), "shot.png");
    const result = await runCli(["screenshot", "-o", target], env);
    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe(target);
    expect(readFileSync(target).length).toBeGreaterThan(0);
  });

  test("watch --json --count 1 reports the click event", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const typed = await runCli(["act", "type", "--id", "username", "--value", "bob"], env);
    expect(typed.code).toBe(0);

    const proc = Bun.spawn([process.execPath, CLI, "watch", "--json", "--count", "1"], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      const stdoutText = new Response(proc.stdout).text();
      await readUntil(proc.stderr, "watching");

      const clicked = await runCli(["act", "click", "--text", "Login"], env);
      expect(clicked.code).toBe(0);

      // Real subprocess against the real clock: the timer is only a hang guard.
      const code = await Promise.race([
        proc.exited,
        new Promise<number>((_, reject) => {
          setTimeout(() => {
            proc.kill();
            reject(new Error("watch did not exit after one change"));
          }, 8000);
        }),
      ]);
      expect(code).toBe(0);
      const stdout = await stdoutText;
      const lines = stdout.trim().split("\n").filter(Boolean);
      expect(lines).toHaveLength(1);
      const record = obj(JSON.parse(lines[0] ?? ""));
      expect(record.kind).toBe("click");
      expect(obj(record.event).kind).toBe("click");
      expect(obj(obj(record.event).data).text).toBe("Login");
    } finally {
      proc.kill();
    }
  });

  test("current reports the foreground package and activity", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const json = await runCli(["inspect", "--json"], env);
    expect(json.code).toBe(0);
    const doc = obj(JSON.parse(json.stdout));
    expect(doc.pkg).toBe(PKG);
    expect(doc.activity).toBe(`${PKG}/.Main`);

    const human = await runCli(["inspect"], env);
    expect(human.code).toBe(0);
    expect(human.stdout).toBe("");
    expect(human.stderr).toContain(PKG);
  });

  test("clipboard set then get round-trips through the device", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const set = await runCli(["clipboard", "set", "hello clipboard", "--json"], env);
    expect(set.code).toBe(0);
    expect(obj(JSON.parse(set.stdout)).text).toBe("hello clipboard");
    expect(fake.state.clipboard).toBe("hello clipboard");

    const get = await runCli(["clipboard", "--json"], env);
    expect(get.code).toBe(0);
    expect(obj(JSON.parse(get.stdout)).text).toBe("hello clipboard");
  });

  test("gesture validates its path and sends integer points", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const ok = await runCli(["act", "gesture", "--path", "10,20;30,40;50,60", "--ms", "250", "--json"], env);
    expect(ok.code).toBe(0);
    const doc = obj(JSON.parse(ok.stdout));
    expect(doc.action).toBe("gesture");
    expect(list(doc.points)).toEqual([[10, 20], [30, 40], [50, 60]]);
    expect(fake.state.lastGesture).toEqual([[10, 20], [30, 40], [50, 60]]);

    const onePoint = await runCli(["act", "gesture", "--path", "10,20"], env);
    expect(onePoint.code).toBe(2);
    const fractional = await runCli(["act", "gesture", "--path", "10.5,20;30,40"], env);
    expect(fractional.code).toBe(2);
    const badMs = await runCli(["act", "gesture", "--path", "10,20;30,40", "--ms", "0"], env);
    expect(badMs.code).toBe(2);
  });

  test("batch aliases setText and click through act", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const tree = await runCli(["inspect", "--full", "--json"], env);
    const root = obj(obj(JSON.parse(tree.stdout)).root);
    const children = list(root.children).map(obj);
    const username = children.find((child) => child.id === "username");
    const login = children.find((child) => child.text === "Login");
    expect(username).toBeDefined();
    expect(login).toBeDefined();
    if (!username || !login) throw new Error("login screen nodes missing");

    const steps = [
      { op: "setText", args: { key: String(username.key), text: "carol" } },
      { op: "click", args: { key: String(login.key) } },
    ];
    const result = await runCli(["act", "--json", "--steps", JSON.stringify(steps)], env);
    expect(result.code).toBe(0);
    expect(obj(JSON.parse(result.stdout)).ok).toBe(true);
    expect(fake.state.fields.username).toBe("carol");
    expect(fake.state.screen).toBe("welcome");
  });

  test("recorded type+click flow replays on a fresh bridge", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const file = join(String(env.AX_CONFIG_DIR), "rec-flow.json");
    const proc = Bun.spawn(
      [process.execPath, CLI, "flow", "record", "--duration", "3000", "-o", file],
      { env, stdout: "pipe", stderr: "pipe" },
    );
    try {
      await readUntil(proc.stderr, "recording for");
      const typed = await runCli(["act", "type", "--id", "username", "--value", "bob"], env);
      expect(typed.code).toBe(0);
      const clicked = await runCli(["act", "click", "--text", "Login"], env);
      expect(clicked.code).toBe(0);
      const code = await Promise.race([
        proc.exited,
        new Promise<number>((_, reject) => {
          setTimeout(() => {
            proc.kill();
            reject(new Error("record did not exit"));
          }, 8000);
        }),
      ]);
      expect(code).toBe(0);

      const flow = obj(JSON.parse(readFileSync(file, "utf8")));
      const steps = list(flow.steps).map(obj);
      expect(steps[0]).toEqual({ launch: { app: PKG } });
      expect(
        steps.some((step) => {
          if (step.click === undefined) return false;
          const click = obj(step.click);
          return click.long === undefined && click.sel !== undefined;
        }),
      ).toBe(true);
      const typedStep = steps.find((step) => step.type !== undefined);
      expect(typedStep).toBeDefined();
      if (!typedStep) throw new Error("recorded flow has no type step");
      const typeValue = obj(typedStep.type);
      expect(typeValue.text).toBe("bob");
      const typeSel = list(typeValue.sel).map(obj);
      expect(typeSel.every((condition) => condition.text === undefined)).toBe(true);

      // The regression: replay the recorded flow against a clean device state.
      const fresh = await bridge();
      const replay = await runCli(["flow", "run", file, "--json"], envFor(fresh));
      expect(replay.code).toBe(0);
      expect(fresh.state.screen).toBe("welcome");
      expect(fresh.state.fields.username).toBe("bob");
    } finally {
      proc.kill();
    }
  }, 20000);

  test("record keeps an event emitted right after subscription", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const file = join(String(env.AX_CONFIG_DIR), "rec-late.json");
    const proc = Bun.spawn(
      [process.execPath, CLI, "flow", "record", "--duration", "2500", "-o", file, "--json"],
      { env, stdout: "pipe", stderr: "pipe" },
    );
    try {
      const stdoutText = new Response(proc.stdout).text();
      await readUntil(proc.stderr, "recording for");
      const typed = await runCli(["act", "type", "--id", "username", "--value", "zed"], env);
      expect(typed.code).toBe(0);
      const code = await Promise.race([
        proc.exited,
        new Promise<number>((_, reject) => {
          setTimeout(() => {
            proc.kill();
            reject(new Error("record did not exit"));
          }, 8000);
        }),
      ]);
      expect(code).toBe(0);
      const doc = obj(JSON.parse(await stdoutText));
      expect(doc.steps).toBeGreaterThanOrEqual(2);
      const flow = obj(JSON.parse(readFileSync(file, "utf8")));
      const typedSteps = list(flow.steps).map(obj).filter((step) => step.type !== undefined);
      expect(typedSteps.length).toBe(1);
      const typeValue = obj(typedSteps[0]?.type);
      expect(typeValue.text).toBe("zed");
    } finally {
      proc.kill();
    }
  }, 20000);

  test("record ignores system UI and IME app switches", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const file = join(String(env.AX_CONFIG_DIR), "rec-systemui.json");
    const proc = Bun.spawn(
      [process.execPath, CLI, "flow", "record", "--duration", "1500", "-o", file],
      { env, stdout: "pipe", stderr: "pipe" },
    );
    try {
      await readUntil(proc.stderr, "recording for");
      const sys = await runCli(["open", "com.android.systemui"], env);
      expect(sys.code).toBe(0);
      const ime = await runCli(["open", "com.google.android.inputmethod.latin"], env);
      expect(ime.code).toBe(0);
      const code = await Promise.race([
        proc.exited,
        new Promise<number>((_, reject) => {
          setTimeout(() => {
            proc.kill();
            reject(new Error("record did not exit"));
          }, 8000);
        }),
      ]);
      expect(code).toBe(0);
      const flow = obj(JSON.parse(readFileSync(file, "utf8")));
      const apps = list(flow.steps)
        .map(obj)
        .filter((step) => step.launch !== undefined)
        .map((step) => obj(step.launch).app);
      expect(apps).toEqual([PKG]);
    } finally {
      proc.kill();
    }
  }, 20000);

  test("recorded click on an editable node uses id, not its value", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const file = join(String(env.AX_CONFIG_DIR), "rec-editable.json");
    const proc = Bun.spawn(
      [process.execPath, CLI, "flow", "record", "--duration", "2500", "-o", file],
      { env, stdout: "pipe", stderr: "pipe" },
    );
    try {
      await readUntil(proc.stderr, "recording for");
      const typed = await runCli(["act", "type", "--id", "username", "--value", "bob"], env);
      expect(typed.code).toBe(0);
      const clicked = await runCli(["act", "click", "--id", "username"], env);
      expect(clicked.code).toBe(0);
      const code = await Promise.race([
        proc.exited,
        new Promise<number>((_, reject) => {
          setTimeout(() => {
            proc.kill();
            reject(new Error("record did not exit"));
          }, 8000);
        }),
      ]);
      expect(code).toBe(0);
      const flow = obj(JSON.parse(readFileSync(file, "utf8")));
      const clickStep = list(flow.steps).map(obj).find((step) => step.click !== undefined);
      expect(clickStep).toBeDefined();
      if (!clickStep) throw new Error("recorded flow has no click step");
      const sel = list(obj(clickStep.click).sel).map(obj);
      expect(sel.every((condition) => condition.text === undefined)).toBe(true);
      expect(sel.some((condition) => condition.id === "username")).toBe(true);
    } finally {
      proc.kill();
    }
  }, 20000);

  test("record -o writes the flow and an empty recording stays a launch-only flow", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const file = join(String(env.AX_CONFIG_DIR), "recorded.json");
    const result = await runCli(["flow", "record", "-o", file, "--duration", "500", "--json"], env);
    expect(result.code).toBe(0);
    const doc = obj(JSON.parse(result.stdout));
    expect(doc.ok).toBe(true);
    expect(doc.path).toBe(file);
    expect(doc.steps).toBe(1);
    const flow = obj(JSON.parse(readFileSync(file, "utf8")));
    expect(list(flow.steps)).toEqual([{ launch: { app: PKG } }]);

    const inline = await runCli(["flow", "record", "--duration", "500", "--json"], env);
    expect(inline.code).toBe(0);
    const flow2 = obj(JSON.parse(inline.stdout));
    expect(list(flow2.steps)).toHaveLength(1);
  }, 15000);

  test("batch alias rejects args the mapped act would ignore", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const result = await runCli(
      ["act", "--json", "--steps", JSON.stringify([{ op: "click", args: { key: "0.3", x: 1 } }])],
      env,
    );
    expect(result.code).toBe(1);
    const doc = obj(JSON.parse(result.stdout));
    const first = obj(list(doc.results)[0]);
    expect(first.ok).toBe(false);
    expect(first.code).toBe("bad_request");
    expect(String(first.error)).toContain("does not accept arg x");

    const missing = await runCli(
      ["act", "--json", "--steps", JSON.stringify([{ op: "setText", args: { key: "0.1" } }])],
      env,
    );
    expect(missing.code).toBe(1);
    const missingFirst = obj(list(obj(JSON.parse(missing.stdout)).results)[0]);
    expect(missingFirst.code).toBe("bad_request");
    expect(String(missingFirst.error)).toBe("text required");
  });

  test("unauthorized token exits 3 with an actionable message", async () => {
    const fake = await bridge();
    const result = await runCli(["inspect", "--full"], envFor(fake, "ffffffffffffffff"));
    expect(result.code).toBe(3);
    expect(result.stdout).toBe("");
    expect(result.stderr.toLowerCase()).toContain("unauthorized");
    expect(result.stderr).toContain("ax pair");
  });

  test("shot --scale reports bridge geometry in one JSON document", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const target = join(String(env.AX_CONFIG_DIR), "scaled.png");
    const result = await runCli(["screenshot", "-o", target, "--scale", "0.5", "--json"], env);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const doc = obj(JSON.parse(result.stdout));
    expect(doc.ok).toBe(true);
    expect(doc.action).toBe("screenshot");
    expect(doc.path).toBe(target);
    expect(doc.scale).toBe(0.5);
    expect(typeof doc.width).toBe("number");
    expect(typeof doc.height).toBe("number");
    expect(doc.bytes).toBe(readFileSync(target).length);

    const bad = await runCli(["screenshot", "--scale", "1.5"], env);
    expect(bad.code).toBe(2);
  });

  test("shot --crop writes a real cropped PNG and reports its bounds", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const target = join(String(env.AX_CONFIG_DIR), "cropped.png");
    const result = await runCli(["screenshot", "-o", target, "--crop", "10,20,300,400", "--json"], env);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const doc = obj(JSON.parse(result.stdout));
    expect(doc.width).toBe(300);
    expect(doc.height).toBe(400);
    expect(obj(doc.crop)).toEqual({ x: 10, y: 20, width: 300, height: 400 });
    const png = readFileSync(target);
    expect(pngSize(png)).toEqual({ width: 300, height: 400 });
    expect(doc.bytes).toBe(png.length);
  });

  test("shot --crop is applied before --scale", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const target = join(String(env.AX_CONFIG_DIR), "cropped-scaled.png");
    const result = await runCli(
      ["screenshot", "-o", target, "--crop", "0,0,300,400", "--scale", "0.5", "--json"],
      env,
    );
    expect(result.code).toBe(0);
    const doc = obj(JSON.parse(result.stdout));
    expect(doc.width).toBe(150);
    expect(doc.height).toBe(200);
    expect(doc.scale).toBe(0.5);
    expect(obj(doc.crop)).toEqual({ x: 0, y: 0, width: 300, height: 400 });
    expect(pngSize(readFileSync(target))).toEqual({ width: 150, height: 200 });
  });

  test("shot --crop rejects malformed and out-of-bounds rectangles", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    for (const crop of ["1.5,0,10,10", "0,0,0,10", "-5,0,10,10", "0,0,10"]) {
      const result = await runCli(["screenshot", "--crop", crop], env);
      expect(result.code).toBe(2);
    }
    const outside = await runCli(["screenshot", "--crop", "1070,0,100,10"], env);
    expect(outside.code).toBe(1);
    expect(outside.stderr).toContain("bad_request");
    expect(outside.stderr).toContain("exceeds");
    const overflow = await runCli(["screenshot", "--crop", "2147483647,0,1,1"], env);
    expect(overflow.code).toBe(1);
    expect(overflow.stderr).toContain("bad_request");
  });

  test("shot --crop handles 1x1, scaled 1px and full-display crops", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const one = join(String(env.AX_CONFIG_DIR), "one.png");
    const tiny = await runCli(["screenshot", "-o", one, "--crop", "5,6,1,1", "--json"], env);
    expect(tiny.code).toBe(0);
    const tinyDoc = obj(JSON.parse(tiny.stdout));
    expect(tinyDoc.width).toBe(1);
    expect(tinyDoc.height).toBe(1);
    expect(pngSize(readFileSync(one))).toEqual({ width: 1, height: 1 });

    const scaled = join(String(env.AX_CONFIG_DIR), "one-scaled.png");
    const scaledShot = await runCli(
      ["screenshot", "-o", scaled, "--crop", "0,0,1,1", "--scale", "0.1", "--json"],
      env,
    );
    expect(scaledShot.code).toBe(0);
    const scaledDoc = obj(JSON.parse(scaledShot.stdout));
    expect(scaledDoc.width).toBe(1);
    expect(scaledDoc.height).toBe(1);
    expect(pngSize(readFileSync(scaled))).toEqual({ width: 1, height: 1 });

    const full = join(String(env.AX_CONFIG_DIR), "full-crop.png");
    const fullShot = await runCli(
      ["screenshot", "-o", full, "--crop", "0,0,1080,2400", "--json"],
      env,
    );
    expect(fullShot.code).toBe(0);
    const fullDoc = obj(JSON.parse(fullShot.stdout));
    expect(fullDoc.width).toBe(1080);
    expect(fullDoc.height).toBe(2400);
    expect(obj(fullDoc.crop)).toEqual({ x: 0, y: 0, width: 1080, height: 2400 });
    expect(pngSize(readFileSync(full))).toEqual({ width: 1080, height: 2400 });
  });

  test("shot without --crop keeps the full display and omits crop", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const target = join(String(env.AX_CONFIG_DIR), "unchanged.png");
    const result = await runCli(["screenshot", "-o", target, "--json"], env);
    expect(result.code).toBe(0);
    const doc = obj(JSON.parse(result.stdout));
    expect(doc.width).toBe(1080);
    expect(doc.height).toBe(2400);
    expect(doc.crop).toBeUndefined();
    expect(pngSize(readFileSync(target))).toEqual({ width: 1080, height: 2400 });
  });

  test("shot --crop accepts spaces after commas, not whitespace-separated tokens", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const spaced = await runCli(["screenshot", "--crop", "1, 2, 3, 4", "--json"], env);
    expect(spaced.code).toBe(0);
    const doc = obj(JSON.parse(spaced.stdout));
    expect(obj(doc.crop)).toEqual({ x: 1, y: 2, width: 3, height: 4 });
    const tokens = await runCli(["screenshot", "--crop", "1", "2", "3", "4"], env);
    expect(tokens.code).toBe(2);
  });

  test("bridge rejects non-object crop instead of silently using the full frame", async () => {
    const fake = await bridge();
    for (const crop of [[], "10,10,10,10", null]) {
      const res = await fetch(fake.url + "/cmd", {
        method: "POST",
        headers: { "x-ax-token": fake.token, "content-type": "application/json" },
        body: JSON.stringify({ op: "screenshot", args: { crop } }),
      });
      const doc = obj(await res.json());
      expect(doc.ok).toBe(false);
      expect(doc.code).toBe("bad_request");
    }
  });

  test("setText expect guards the wire like click", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const tree = obj(JSON.parse((await runCli(["inspect", "--full", "--json"], env)).stdout));
    const field = list(obj(tree.root).children).map(obj).find((child) => child.id === "username");
    expect(field).toBeDefined();
    if (!field) throw new Error("username field missing from tree");
    const key = String(field.key);

    const post = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const res = await fetch(fake.url + "/cmd", {
        method: "POST",
        headers: { "x-ax-token": fake.token, "content-type": "application/json" },
        body: JSON.stringify({ op: "setText", args }),
      });
      return obj(await res.json());
    };

    const stale = await post({ key, text: "x", expect: { text: "not-the-label" } });
    expect(stale.ok).toBe(false);
    expect(stale.code).toBe("stale_key");
    expect(fake.state.fields.username).toBe("");

    const bad = await post({ text: "x", expect: { id: "username" } });
    expect(bad.ok).toBe(false);
    expect(bad.code).toBe("bad_request");

    const ok = await post({
      key,
      text: "bob",
      clear: true,
      expect: { text: "", id: "username", cls: "android.widget.EditText", bounds: [100, 400, 980, 520] },
    });
    expect(ok.ok).toBe(true);
    expect(fake.state.fields.username).toBe("bob");
  });

  test("status and doctor emit one JSON document with human notes on stderr", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const status = await runCli(["status", "--json"], env);
    expect(status.code).toBe(0);
    expect(status.stderr).toContain("service");
    const statusDoc = obj(JSON.parse(status.stdout));
    expect(statusDoc.ok).toBe(true);
    expect(obj(statusDoc.service).ready).toBe(true);
    expect(statusDoc.package).toBe(PKG);
    expect(obj(statusDoc.notifications).importanceName).toBe("low");
    expect(status.stderr).toContain("notify");

    const doctor = await runCli(["doctor", "--json"], env);
    expect(doctor.code).toBe(0);
    expect(doctor.stderr).toContain("doctor: all checks passed");
    const doctorDoc = obj(JSON.parse(doctor.stdout));
    expect(doctorDoc.ok).toBe(true);
    expect(doctorDoc.exitCode).toBe(0);
    expect(list(doctorDoc.checks).length).toBeGreaterThan(0);
  });

  test("off shuts the bridge down and emits one JSON document", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const result = await runCli(["disable", "--json"], env);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const lines = result.stdout.trim().split("\n");
    expect(lines).toHaveLength(1);
    const doc = obj(JSON.parse(lines[0] ?? ""));
    expect(doc.ok).toBe(true);
    expect(doc.off).toBe(true);
    expect(typeof doc.ms).toBe("number");
    expect(fake.state.off).toBe(true);

    const status = await runCli(["status"], env);
    expect(status.code).toBe(3);
  });

  test("off against an unreachable bridge exits 0", async () => {
    const fake = await bridge();
    const env = { ...envFor(fake), AX_URL: "http://127.0.0.1:1" };
    const json = await runCli(["disable", "--json"], env);
    expect(json.code).toBe(0);
    expect(json.stderr).toBe("");
    const doc = obj(JSON.parse(json.stdout));
    expect(doc.ok).toBe(true);
    expect(doc.off).toBe(true);
    expect(typeof doc.ms).toBe("number");

    const human = await runCli(["disable"], env);
    expect(human.code).toBe(0);
    expect(human.stdout).toBe("");
    expect(human.stderr).toContain("already off");
  });

  test("off with a wrong token exits 3 and leaves the bridge running", async () => {
    const fake = await bridge();
    const result = await runCli(["disable", "--json"], envFor(fake, "ffffffffffffffff"));
    expect(result.code).toBe(3);
    const doc = obj(JSON.parse(result.stdout));
    expect(doc.ok).toBe(false);
    expect(doc.off).toBe(false);
    expect(doc.code).toBe("unauthorized");
    expect(fake.state.off).toBe(false);
  });

  test("off on an old bridge reports the unsupported op", async () => {
    const fake = await bridge(undefined, { legacyOps: true });
    const result = await runCli(["disable", "--json"], envFor(fake));
    expect(result.code).toBe(1);
    const doc = obj(JSON.parse(result.stdout));
    expect(doc.ok).toBe(false);
    expect(doc.code).toBe("unsupported");
    expect(fake.state.off).toBe(false);
  });

  test("off rejects extra arguments as usage", async () => {
    const fake = await bridge();
    const result = await runCli(["disable", "extra"], envFor(fake));
    expect(result.code).toBe(2);
  });

  test("lock on/status/off round trips through one JSON document each", async () => {
    const fake = await bridge();
    const env = envFor(fake);

    const idle = await runCli(["lock", "--json"], env);
    expect(idle.code).toBe(0);
    expect(idle.stderr).toBe("");
    expect(JSON.parse(idle.stdout)).toEqual({ locked: false, overlay: null });

    const on = await runCli(["lock", "on", "--message", "working", "--timeout", "60000", "--json"], env);
    expect(on.code).toBe(0);
    expect(on.stderr).toBe("");
    const onDoc = obj(JSON.parse(on.stdout));
    expect(onDoc.locked).toBe(true);
    expect(onDoc.overlay).toBe("accessibility");
    expect(typeof onDoc.expiresAt).toBe("number");
    expect(Number(onDoc.expiresAt)).toBeGreaterThan(Date.now());
    expect(fake.state.lock?.message).toBe("working");

    const status = await runCli(["lock", "--json"], env);
    expect(status.code).toBe(0);
    expect(obj(JSON.parse(status.stdout)).locked).toBe(true);

    const human = await runCli(["lock"], env);
    expect(human.code).toBe(0);
    expect(human.stdout).toBe("");
    expect(human.stderr).toContain("input locked");

    const off = await runCli(["lock", "off", "--json"], env);
    expect(off.code).toBe(0);
    expect(JSON.parse(off.stdout)).toEqual({ locked: false, overlay: null });
    expect(fake.state.lock).toBeNull();

    const again = await runCli(["lock", "off", "--json"], env);
    expect(again.code).toBe(0);
    expect(JSON.parse(again.stdout)).toEqual({ locked: false, overlay: null });
  });

  test("inspect keeps the app tree while the lock overlay window is active", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const on = await runCli(["lock", "on", "--json"], env);
    expect(on.code).toBe(0);

    const windows = await runCli(["inspect", "--windows", "--json"], env);
    expect(windows.code).toBe(0);
    const listed = list(obj(JSON.parse(windows.stdout)).windows).map(obj);
    const overlay = listed.find((w) => w.pkg === SERVICE_PKG);
    expect(overlay?.typeName).toBe("accessibilityOverlay");
    expect(overlay?.active).toBe(false);
    expect(listed.find((w) => w.pkg === PKG)?.active).toBe(true);

    const tree = await runCli(["inspect", "--json"], env);
    expect(tree.code).toBe(0);
    expect(obj(JSON.parse(tree.stdout)).pkg).toBe(PKG);
  });

  test("lock without a usable overlay exits 1", async () => {
    const fake = await bridge();
    fake.state.lockFails = true;
    const result = await runCli(["lock", "on", "--json"], envFor(fake));
    expect(result.code).toBe(1);
    const doc = obj(JSON.parse(result.stdout));
    expect(doc.ok).toBe(false);
    expect(doc.code).toBe("unsupported");
    expect(fake.state.lock).toBeNull();
  });

  test("swipe, gesture, and coordinate clicks fail clearly while locked", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const on = await runCli(["lock", "on", "--json"], env);
    expect(on.code).toBe(0);

    const swipe = await runCli(["act", "swipe", "--from", "10,20", "--to", "30,40", "--json"], env);
    expect(swipe.code).toBe(1);
    expect(obj(JSON.parse(swipe.stdout)).code).toBe("locked");
    expect(swipe.stderr).toContain("gestures are unavailable while input is locked");
    expect(fake.state.swipes).toBe(0);

    const gesture = await runCli(["act", "gesture", "--path", "10,10;20,20", "--json"], env);
    expect(gesture.code).toBe(1);
    expect(obj(JSON.parse(gesture.stdout)).code).toBe("locked");
    expect(gesture.stderr).toContain("gestures are unavailable while input is locked");

    const click = await runCli(["act", "click", "--at", "10,20", "--json"], env);
    expect(click.code).toBe(1);
    expect(obj(JSON.parse(click.stdout)).code).toBe("locked");
    expect(click.stderr).toContain("coordinate clicks are unavailable while input is locked");
  });

  test("act click falls back to a clickable ancestor while locked", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    expect((await runCli(["lock", "on", "--json"], env)).code).toBe(0);

    fake.state.screen = "row";
    fake.state.actClickFailures = 1;
    const ancestor = await runCli(["act", "click", "--text", "Wi-Fi", "--json"], env);
    expect(ancestor.code).toBe(0);
    expect(fake.state.lastAction).toBe("click:android.widget.LinearLayout");

    fake.state.screen = "login";
    fake.state.actClickFailures = 1;
    const noAncestor = await runCli(["act", "click", "--node", "0.3", "--json"], env);
    expect(noAncestor.code).toBe(1);
    expect(obj(JSON.parse(noAncestor.stdout)).code).toBe("locked");
    expect(noAncestor.stderr).toContain("coordinate clicks are unavailable while input is locked");
  });

  test("lock on an old bridge reports the 0.3.0 requirement", async () => {
    const fake = await bridge(undefined, { legacyOps: true });
    const result = await runCli(["lock", "on", "--json"], envFor(fake));
    expect(result.code).toBe(1);
    expect(obj(JSON.parse(result.stdout)).code).toBe("unsupported");
    expect(result.stderr).toContain("needs axbridge >= 0.3.0");
  });

  test("lock status and unlock still work when locking is unsupported", async () => {
    const fake = await bridge();
    fake.state.lockFails = true;
    const env = envFor(fake);
    const status = await runCli(["lock", "--json"], env);
    expect(status.code).toBe(0);
    expect(JSON.parse(status.stdout)).toEqual({ locked: false, overlay: null });
    const off = await runCli(["lock", "off", "--json"], env);
    expect(off.code).toBe(0);
    expect(JSON.parse(off.stdout)).toEqual({ locked: false, overlay: null });
  });

  test("flow swipe fails with the locked error", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    expect((await runCli(["lock", "on", "--json"], env)).code).toBe(0);
    const file = join(String(env.AX_CONFIG_DIR), "locked-swipe-flow.json");
    writeFileSync(file, JSON.stringify({ steps: [{ swipe: { x1: 10, y1: 20, x2: 30, y2: 40 } }] }));
    const result = await runCli(["flow", "run", file, "--json"], env);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("gestures are unavailable while input is locked");
    expect(fake.state.swipes).toBe(0);
  });

  test("lock rejects bad usage", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    expect((await runCli(["lock", "maybe"], env)).code).toBe(2);
    expect((await runCli(["lock", "on", "--timeout", "0"], env)).code).toBe(2);
    expect((await runCli(["lock", "off", "--message", "x"], env)).code).toBe(2);
  });

  test("flow --lock unlocks after a failing step", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const file = join(String(env.AX_CONFIG_DIR), "lock-flow.json");
    writeFileSync(
      file,
      JSON.stringify({
        steps: [{ assert: { sel: [{ text: "Missing" }], exists: true, timeoutMs: 200 } }],
      }),
    );
    const result = await runCli(["flow", "run", file, "--lock", "--json"], env);
    expect(result.code).toBe(5);
    expect(result.stderr).toContain("lock: input locked");
    expect(result.stderr).toContain("lock: input unlocked");
    expect(fake.state.lock).toBeNull();
  });

  test("unknown flag exits 2 with usage", async () => {
    const fake = await bridge();
    const result = await runCli(["inspect", "--bogus"], envFor(fake));
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("unknown flag --bogus");
    expect(result.stderr).toContain("Usage".toLowerCase());
  });
});

describe("command help and pairing", () => {
  test("a subcommand --help prints its usage without a bridge", async () => {
    const result = await runCli(["connect", "--help"], {});
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("ax connect");
    expect(result.stderr).toBe("");
  });

  test("pair rejects malformed tokens before writing config", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const result = await runCli(["pair", "not-a-token"], env);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("16 hexadecimal");
    expect(result.stderr).not.toContain("Usage:"); // short usage hint, not the full wall
    expect(existsSync(join(String(env.AX_CONFIG_DIR), "config.json"))).toBe(false);
  });
});

describe("gid targets and URI launch", () => {
  function nodeList(value: unknown): Record<string, unknown>[] {
    return list(value).map(obj);
  }

  test("gid ambiguity reports candidates; --first acts on the first", async () => {
    const fake = await bridge();
    fake.state.screen = "dupgids";
    const env = envFor(fake);
    const tree = obj(JSON.parse((await runCli(["inspect", "--full", "--json"], env)).stdout));
    const children = nodeList(obj(tree.root).children);
    const gid = String(children[0]?.gid);
    expect(gid).toMatch(/^[0-9a-f]{12}$/);
    expect(children[1]?.gid).toBe(gid);

    const ambiguous = await runCli(["act", "click", "--gid", gid, "--json"], env);
    expect(ambiguous.code).toBe(1);
    const doc = obj(JSON.parse(ambiguous.stdout));
    expect(doc.code).toBe("ambiguous");
    expect(list(doc.candidates)).toHaveLength(2);

    const first = await runCli(["act", "click", "--gid", gid, "--first", "--json"], env);
    expect(first.code).toBe(0);
    expect(fake.state.lastAction).toBe("click:First");
  });

  test("gid re-resolves once on a stale act result", async () => {
    const fake = await bridge();
    fake.state.actStaleOnce = 1;
    const env = envFor(fake);
    const tree = obj(JSON.parse((await runCli(["inspect", "--full", "--json"], env)).stdout));
    const login = nodeList(obj(tree.root).children).find((node) => node.text === "Login");
    const gid = String(login?.gid ?? "");
    expect(gid).toMatch(/^[0-9a-f]{12}$/);

    const result = await runCli(["act", "click", "--gid", gid, "--json"], env);
    expect(result.code).toBe(0);
    expect(fake.state.opLog.filter((op) => op === "act")).toHaveLength(2);
    expect(fake.state.lastAction).toBe("click:Login");
  });

  test("gone-gid verification fails while the structural id remains", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const tree = obj(JSON.parse((await runCli(["inspect", "--full", "--json"], env)).stdout));
    const login = nodeList(obj(tree.root).children).find((node) => node.text === "Login");
    const gid = String(login?.gid ?? "");
    const result = await runCli(
      ["act", "click", "--gid", gid, "--gone-gid", gid, "--timeout", "100", "--json"],
      env,
    );
    expect(result.code).toBe(5);
    expect(obj(JSON.parse(result.stdout)).code).toBe("assertion");
  });

  test("open accepts http(s) URIs and rejects other schemes before the bridge", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const positional = await runCli(["open", "https://example.com/path", "--json"], env);
    expect(positional.code).toBe(0);
    expect(fake.state.pkg).toBe(URI_PKG);

    const explicit = await runCli(["open", "--uri", "HTTP://Example.com", "--json"], env);
    expect(explicit.code).toBe(0);
    expect(fake.state.pkg).toBe(URI_PKG);

    const launches = fake.state.opLog.filter((op) => op === "launch").length;
    const bad = await runCli(["open", "file:///etc/passwd", "--json"], env);
    expect(bad.code).toBe(1);
    expect(obj(JSON.parse(bad.stdout)).code).toBe("bad_request");
    const emptyHost = await runCli(["open", "--uri", "http://", "--json"], env);
    expect(emptyHost.code).toBe(1);
    expect(fake.state.opLog.filter((op) => op === "launch").length).toBe(launches);
  });
});

describe("gid validation and gone-gid on every act path", () => {
  function tags(value: unknown): Record<string, unknown>[] {
    return list(value).map(obj);
  }

  async function loginGid(): Promise<{ fake: FakeBridge; env: NodeJS.ProcessEnv; gid: string }> {
    const fake = await bridge();
    const env = envFor(fake);
    const tree = obj(JSON.parse((await runCli(["inspect", "--full", "--json"], env)).stdout));
    const login = tags(obj(tree.root).children).find((node) => node.text === "Login");
    const gid = String(login?.gid ?? "");
    expect(gid).toMatch(/^[0-9a-f]{12}$/);
    return { fake, env, gid };
  }

  test("emit-action paths honour --gone-gid", async () => {
    const { env, gid } = await loginGid();
    const waited = await runCli(
      ["act", "wait", "--text", "Login", "--gone-gid", gid, "--timeout", "100", "--json"],
      env,
    );
    expect(waited.code).toBe(5);
    expect(obj(JSON.parse(waited.stdout)).code).toBe("assertion");
  });

  test("gid rejects mixed targets and untargetable actions", async () => {
    const { env, gid } = await loginGid();
    for (const argv of [
      ["act", "click", "--gid", gid, "--node", "0"],
      ["act", "click", "--gid", gid, "--sid", "abc"],
      ["act", "click", "--gid", gid, "--text", "Login"],
      ["act", "click", "--gid", gid, "--at", "1,1"],
      ["act", "swipe", "--gid", gid, "--direction", "up"],
      ["act", "key", "--gid", gid, "--name", "back"],
    ]) {
      const result = await runCli(argv, env);
      expect(result.code).toBe(2);
    }
  });
});

describe("ax connect", () => {
  interface ConnectSetup {
    dir: string;
    log: string;
    configDir: string;
    env: Record<string, string | undefined>;
  }

  function connectSetup(opts: {
    bridge?: FakeBridge;
    token?: string;
    fake?: "adb" | "am" | "both" | "none";
    env?: Record<string, string | undefined>;
  } = {}): ConnectSetup {
    const dir = mkdtempSync(join(tmpdir(), "axui-connect-"));
    const kind = opts.fake ?? "adb";
    if (kind === "adb" || kind === "both") writeFakeAdb(dir);
    if (kind === "am" || kind === "both") writeFakeAm(dir);
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    const configDir = mkdtempSync(join(tmpdir(), "axui-connect-config-"));
    const log = join(dir, "adb.log");
    const env: Record<string, string | undefined> = {
      ...BASE_ENV,
      PATH: bin,
      AX_CONFIG_DIR: configDir,
      AX_URL: opts.bridge?.url ?? "http://127.0.0.1:1",
      FAKE_ADB_LOG: log,
      FAKE_ADB_STATE_DIR: dir,
    };
    delete env.AX_ALLOW_REMOTE;
    if (opts.token === undefined) delete env.AX_TOKEN;
    else env.AX_TOKEN = opts.token;
    for (const [key, value] of Object.entries(opts.env ?? {})) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
    return { dir, log, configDir, env };
  }

  function calls(log: string): string[][] {
    if (!existsSync(log)) return [];
    return readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => line.split("\t"));
  }

  function config(dir: string): Record<string, unknown> {
    return JSON.parse(readFileSync(join(dir, "config.json"), "utf8")) as Record<string, unknown>;
  }

  function writeConfig(dir: string, url: string, token: string): void {
    writeFileSync(join(dir, "config.json"), JSON.stringify({ url, token }));
  }

  test("existing token connects, forwards once, and saves url+token", async () => {
    const fake = await bridge();
    const setup = connectSetup({ bridge: fake, token: fake.token });
    const result = await runCli(["connect", "--json"], setup.env);
    expect(result.code).toBe(0);
    const doc = obj(JSON.parse(result.stdout));
    expect(doc).toMatchObject({
      ok: true,
      url: fake.url,
      via: "adb",
      device: "R58M123",
      forwarded: true,
      installed: false,
      tokenImported: false,
    });
    expect(result.stdout).not.toContain(fake.token);
    expect(result.stderr).not.toContain(fake.token);
    expect(config(setup.configDir)).toEqual({ url: fake.url, token: fake.token });
    const log = calls(setup.log);
    expect(log.filter((line) => line.includes("forward"))).toHaveLength(1);
    expect(log.some((line) => line.includes("install"))).toBe(false);
    expect(log.some((line) => line.includes("settings"))).toBe(false);
  });

  test("imports the token via run-as without printing it", async () => {
    const fake = await bridge();
    const setup = connectSetup({ bridge: fake });
    const result = await runCli(["connect", "--json"], setup.env);
    expect(result.code).toBe(0);
    const doc = obj(JSON.parse(result.stdout));
    expect(doc.tokenImported).toBe(true);
    expect(result.stdout).not.toContain(fake.token);
    expect(result.stderr).not.toContain(fake.token);
    expect(config(setup.configDir).token).toBe(fake.token);
    expect(calls(setup.log).some((line) => line.includes("run-as"))).toBe(true);
  });

  test("replaces a wrong config token by importing the device token", async () => {
    const fake = await bridge();
    const setup = connectSetup({ bridge: fake });
    writeConfig(setup.configDir, fake.url, "fedcba9876543210");
    const result = await runCli(["connect", "--json"], setup.env);
    expect(result.code).toBe(0);
    expect(obj(JSON.parse(result.stdout)).tokenImported).toBe(true);
    expect(config(setup.configDir).token).toBe(fake.token);
    expect(result.stdout + result.stderr).not.toContain("fedcba9876543210");
  });

  test("install and enable-service run only when their flags are set", async () => {
    const fake = await bridge();
    const setup = connectSetup({ bridge: fake, token: fake.token });
    const apk = join(setup.dir, "axbridge.apk");
    writeFileSync(apk, "apk");
    const result = await runCli(
      ["connect", "--install", apk, "--enable-service", "--json"],
      setup.env,
    );
    expect(result.code).toBe(0);
    expect(obj(JSON.parse(result.stdout))).toMatchObject({ installed: true, forwarded: true });
    const log = calls(setup.log);
    expect(log.filter((line) => line.includes("install"))).toHaveLength(1);
    expect(
      log.filter((line) => line.includes("enabled_accessibility_services") && line.includes("put")),
    ).toHaveLength(1);
    expect(log.filter((line) => line.includes("accessibility_enabled") && line.includes("put"))).toHaveLength(1);
    expect(log.some((line) => line.includes("am") && line.includes("dev.axui.bridge/.MainActivity"))).toBe(true);
  });

  test("local mode connects without adb", async () => {
    const fake = await bridge();
    const setup = connectSetup({ bridge: fake, token: fake.token, fake: "none" });
    const result = await runCli(["connect", "--json"], setup.env);
    expect(result.code).toBe(0);
    expect(obj(JSON.parse(result.stdout))).toMatchObject({ via: "local", forwarded: false });
    expect(config(setup.configDir)).toEqual({ url: fake.url, token: fake.token });
  });

  test("--enable-service appends to the existing accessibility list", async () => {
    const fake = await bridge();
    const setup = connectSetup({
      bridge: fake,
      token: fake.token,
      env: { FAKE_ADB_SETTINGS_GET: "com.other/.OtherService" },
    });
    const result = await runCli(["connect", "--enable-service", "--json"], setup.env);
    expect(result.code).toBe(0);
    const put = calls(setup.log).find(
      (line) => line.includes("enabled_accessibility_services") && line.includes("put"),
    );
    expect(put?.at(-1)).toBe(
      "com.other/.OtherService:dev.axui.bridge/dev.axui.bridge.AxService",
    );
  });

  test("a missing package fails without --install", async () => {
    const fake = await bridge();
    const setup = connectSetup({
      bridge: fake,
      token: fake.token,
      env: { FAKE_ADB_PKG_INSTALLED: "0" },
    });
    const result = await runCli(["connect", "--json"], setup.env);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("not installed");
    expect(calls(setup.log).some((line) => line.includes("install"))).toBe(false);
  });

  test("--install installs a missing package and then connects", async () => {
    const fake = await bridge();
    const setup = connectSetup({
      bridge: fake,
      token: fake.token,
      env: { FAKE_ADB_PKG_INSTALLED: "0" },
    });
    const apk = join(setup.dir, "axbridge.apk");
    writeFileSync(apk, "apk");
    const result = await runCli(["connect", "--install", apk, "--json"], setup.env);
    expect(result.code).toBe(0);
    expect(obj(JSON.parse(result.stdout)).installed).toBe(true);
    expect(calls(setup.log).filter((line) => line.includes("install"))).toHaveLength(1);
  });

  test("an invalid APK path is a usage error and never reaches adb install", async () => {
    const fake = await bridge();
    const setup = connectSetup({ bridge: fake, token: fake.token });
    const missing = join(setup.dir, "missing.apk");
    const result = await runCli(["connect", "--install", missing], setup.env);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("APK not found");
    expect(calls(setup.log).some((line) => line.includes("install"))).toBe(false);
  });

  test("adb install failure exits 1", async () => {
    const fake = await bridge();
    const setup = connectSetup({
      bridge: fake,
      token: fake.token,
      env: { FAKE_ADB_INSTALL_FAIL: "1" },
    });
    const apk = join(setup.dir, "axbridge.apk");
    writeFileSync(apk, "apk");
    const result = await runCli(["connect", "--install", apk], setup.env);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("adb install failed");
  });

  test("run-as denial asks for the manual pair command", async () => {
    const fake = await bridge();
    const setup = connectSetup({ bridge: fake, env: { FAKE_ADB_RUN_AS_FAIL: "1" } });
    const result = await runCli(["connect", "--json"], setup.env);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("ax pair");
    expect(result.stdout + result.stderr).not.toContain(fake.token);
  });

  test("malformed token XML asks for the manual pair command", async () => {
    const fake = await bridge();
    const setup = connectSetup({ bridge: fake, env: { FAKE_ADB_TOKEN_XML: "malformed" } });
    const result = await runCli(["connect", "--json"], setup.env);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("ax pair");
    expect(result.stdout + result.stderr).not.toContain(fake.token);
  });

  test("a wrong token is reported but never printed", async () => {
    const fake = await bridge();
    const wrong = "fedcba9876543210";
    const setup = connectSetup({ bridge: fake, token: wrong, fake: "none" });
    const result = await runCli(["connect", "--json"], setup.env);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("rejected the token");
    expect(result.stdout + result.stderr).not.toContain(wrong);
    expect(result.stdout + result.stderr).not.toContain(fake.token);
    expect(result.stdout + result.stderr).not.toContain("Bearer");
  });

  test("no adb and an unreachable bridge explains the one-time steps", async () => {
    const setup = connectSetup({ fake: "none" });
    const result = await runCli(["connect"], setup.env);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("install and open axbridge");
    expect(result.stderr).toContain("Accessibility");
    expect(result.stderr).toContain("ax connect");
  });

  test("adb with no device reports it and does not install", async () => {
    const setup = connectSetup({ env: { FAKE_ADB_STATE: "none" } });
    const result = await runCli(["connect"], setup.env);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("no adb device");
    expect(calls(setup.log).some((line) => line.includes("install"))).toBe(false);
  });

  test("unauthorized and offline devices fail clearly", async () => {
    for (const [state, needle] of [
      ["unauthorized", "USB debugging"],
      ["offline", "offline"],
    ] as const) {
      const setup = connectSetup({ env: { FAKE_ADB_STATE: state } });
      const result = await runCli(["connect"], setup.env);
      expect(result.code).toBe(3);
      expect(result.stderr).toContain(needle);
    }
  });

  test("multiple devices need --adb, and --adb selects one", async () => {
    const fake = await bridge();
    const setup = connectSetup({ bridge: fake, token: fake.token, env: { FAKE_ADB_STATE: "multi" } });
    const ambiguous = await runCli(["connect"], setup.env);
    expect(ambiguous.code).toBe(2);
    expect(ambiguous.stderr).toContain("multiple adb devices");
    const chosen = await runCli(["connect", "--adb", "A1", "--json"], setup.env);
    expect(chosen.code).toBe(0);
    expect(obj(JSON.parse(chosen.stdout)).device).toBe("A1");
    expect(calls(setup.log).some((line) => line.includes("A1") && line.includes("forward"))).toBe(true);
  });

  test("a failed forward still connects when the bridge is already reachable", async () => {
    const fake = await bridge();
    const setup = connectSetup({
      bridge: fake,
      token: fake.token,
      env: { FAKE_ADB_FORWARD_FAIL: "1" },
    });
    const result = await runCli(["connect", "--json"], setup.env);
    expect(result.code).toBe(0);
    expect(obj(JSON.parse(result.stdout)).forwarded).toBe(false);
    expect(result.stderr).toContain("adb forward");
  });

  test("an unreachable bridge reports the forward failure", async () => {
    const setup = connectSetup({ env: { FAKE_ADB_FORWARD_FAIL: "1" } });
    const result = await runCli(["connect"], setup.env);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("adb forward failed");
    expect(result.stderr).toContain("Address already in use");
  });

  test("reachable bridge with a disconnected service exits 3", async () => {
    const fake = await bridge(undefined, { agent: { connected: false, ready: false } });
    const setup = connectSetup({ bridge: fake, token: fake.token, fake: "none" });
    const result = await runCli(["connect", "--json"], setup.env);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("accessibility service is not connected");
  });

  test("--enable-service reports a settings write failure", async () => {
    const fake = await bridge();
    const setup = connectSetup({
      bridge: fake,
      token: fake.token,
      env: { FAKE_ADB_SETTINGS_FAIL: "1" },
    });
    const result = await runCli(["connect", "--enable-service", "--json"], setup.env);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("could not enable the accessibility service");
    expect(result.stdout + result.stderr).not.toContain(fake.token);
  });

  test("--enable-service without adb is a usage error", async () => {
    const setup = connectSetup({ fake: "none" });
    const result = await runCli(["connect", "--enable-service"], setup.env);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("--enable-service needs adb");
  });

  test("a nonstandard loopback port is forwarded as given", async () => {
    const fake = await bridge();
    const setup = connectSetup({ bridge: fake, token: fake.token });
    const result = await runCli(["connect", "--url", fake.url, "--json"], setup.env);
    expect(result.code).toBe(0);
    const port = new URL(fake.url).port;
    expect(port).not.toBe("9318");
    const forward = calls(setup.log).find((line) => line.includes("forward"));
    expect(forward).toContain(`tcp:${port}`);
    expect(forward?.filter((arg) => arg === `tcp:${port}`)).toHaveLength(2);
  });

  test("connecting twice is idempotent and does not reinstall, re-enable, or rewrite config", async () => {
    const fake = await bridge();
    const setup = connectSetup({ bridge: fake, token: fake.token });
    expect((await runCli(["connect", "--json"], setup.env)).code).toBe(0);
    const first = config(setup.configDir);
    const before = calls(setup.log).length;
    chmodSync(join(setup.configDir, "config.json"), 0o444);
    const second = await runCli(["connect", "--json"], setup.env);
    expect(second.code).toBe(0);
    expect(config(setup.configDir)).toEqual(first);
    expect(obj(JSON.parse(second.stdout)).tokenImported).toBe(false);
    const added = calls(setup.log).slice(before);
    expect(added.some((line) => line.includes("install"))).toBe(false);
    expect(added.some((line) => line.includes("settings"))).toBe(false);
  });

  test("the adb serial is passed as argv, not through a shell", async () => {
    const fake = await bridge();
    const serial = "R1;touch${IFS}PWNED";
    const setup = connectSetup({ bridge: fake, token: fake.token, env: { FAKE_ADB_SERIAL: serial } });
    const pwned = join(setup.dir, "PWNED");
    const result = await runCli(["connect", "--adb", serial, "--json"], setup.env);
    expect(result.code).toBe(0);
    expect(existsSync(pwned)).toBe(false);
    const forward = calls(setup.log).find((line) => line.includes("forward"));
    expect(forward).toContain(serial);
  });

  test("local mode starts the app with am and still explains a disabled service", async () => {
    const setup = connectSetup({ fake: "am" });
    const result = await runCli(["connect"], setup.env);
    expect(result.code).toBe(3);
    const am = calls(setup.log).find((line) => line[0] === "AM");
    expect(am).toContain("dev.axui.bridge/.MainActivity");
    expect(result.stderr).toContain("Accessibility");
  });
});

describe("ax auto explore defaults and task flags", () => {
  test("explores a hidden drawer by default and --no-explore disables it", async () => {
    const fake = await bridge();
    fake.state.screen = "drawer";
    const byDefault = await runCli(["auto", "click Wi-Fi", "--json"], envFor(fake));
    expect(byDefault.code).toBe(0);
    const doc = obj(JSON.parse(byDefault.stdout));
    expect(doc.ok).toBe(true);
    expect(list(doc.steps).length).toBeGreaterThan(0);
    expect<string>(fake.state.screen).toBe("welcome");

    fake.state.screen = "drawer";
    fake.state.lastAction = null;
    const disabled = await runCli(
      ["auto", "click Wi-Fi", "--no-explore", "--max-scroll", "0", "--json"],
      envFor(fake),
    );
    expect(disabled.code).not.toBe(0);
    expect<string>(fake.state.screen).toBe("drawer");
    expect(fake.state.lastAction).not.toBe("click:More options");
  }, 20000);

  test("--until and --max-attempts produce done:true in --json", async () => {
    const fake = await bridge();
    fake.state.screen = "drawer";
    const result = await runCli(
      [
        "auto",
        "click Wi-Fi",
        "--until",
        '{"textContains":"Welcome"}',
        "--max-attempts",
        "2",
        "--json",
      ],
      envFor(fake),
    );
    expect(result.code).toBe(0);
    const doc = obj(JSON.parse(result.stdout));
    expect(doc.ok).toBe(true);
    expect(doc.done).toBe(true);
    expect<string>(fake.state.screen).toBe("welcome");
  }, 20000);

  test("rejects malformed --until JSON and --max-attempts below 1", async () => {
    const fake = await bridge();
    const badJson = await runCli(["auto", "click Wi-Fi", "--until", "{bad"], envFor(fake));
    expect(badJson.code).toBe(2);
    expect(badJson.stderr).toContain("--until JSON is invalid");

    const emptyUntil = await runCli(["auto", "click Wi-Fi", "--until", ""], envFor(fake));
    expect(emptyUntil.code).toBe(2);

    const badAttempts = await runCli(["auto", "click Wi-Fi", "--max-attempts", "0"], envFor(fake));
    expect(badAttempts.code).toBe(2);
    expect(badAttempts.stderr).toContain("--max-attempts must be an integer >= 1");
    expect<string>(fake.state.screen).toBe("login");
  }, 20000);
});

describe("ax auto flow export flags", () => {
  test("--emit-flow prints reproducible flow JSON in human mode", async () => {
    const fake = await bridge();
    const result = await runCli(["auto", "wait 10", "--emit-flow", "--no-graph"], envFor(fake));
    expect(result.code).toBe(0);
    const flow = obj(JSON.parse(result.stdout));
    expect(String(flow.name)).toContain("do");
    expect(list(flow.steps).length).toBeGreaterThan(0);
  }, 20000);

  test("--flow-out writes the flow and surfaces flowOut in --json", async () => {
    const fake = await bridge();
    const file = join(mkdtempSync(join(tmpdir(), "axui-auto-flow-")), "flow.json");
    const result = await runCli(
      ["auto", "wait 10", "--flow-out", file, "--no-graph", "--json"],
      envFor(fake),
    );
    expect(result.code).toBe(0);
    const doc = obj(JSON.parse(result.stdout));
    expect(doc.flowOut).toBe(file);
    const written = obj(JSON.parse(readFileSync(file, "utf8")));
    expect(list(written.steps).length).toBeGreaterThan(0);
  }, 20000);

  test("--no-visual is accepted and wins over --visual", async () => {
    const fake = await bridge();
    const result = await runCli(
      ["auto", "wait 10", "--visual", "--no-visual", "--no-graph", "--json"],
      envFor(fake),
    );
    expect(result.code).toBe(0);
    expect(obj(JSON.parse(result.stdout)).ok).toBe(true);
    expect(result.stderr).not.toContain("unknown flag");
  }, 20000);
});

describe("ax auto until shorthand and multi-attempt retry", () => {
  test("--until accepts a selector shorthand", async () => {
    const fake = await bridge();
    fake.state.screen = "scopetext";
    const result = await runCli(["auto", "wait 10", "--until", "Welcome", "--json"], envFor(fake));
    expect(result.code).toBe(0);
    const doc = obj(JSON.parse(result.stdout));
    expect(doc.ok).toBe(true);
    expect(doc.done).toBe(true);
    expect(list(doc.steps)).toHaveLength(0);
  }, 20000);

  test("--max-attempts 2 performs a second attempt after a recoverable failure", async () => {
    const fake = await bridge();
    fake.state.screen = "welcome";
    const single = await runCli(
      [
        "auto",
        "click Logout",
        "--until",
        "Never",
        "--max-attempts",
        "1",
        "--max-recover",
        "0",
        "--max-scroll",
        "0",
        "--timeout",
        "5000",
        "--json",
      ],
      envFor(fake),
    );
    expect(single.code).toBe(1);
    expect(obj(JSON.parse(single.stdout)).code).toBe("until_not_met");
    expect<string>(fake.state.screen).toBe("login");

    fake.state.screen = "welcome";
    const retried = await runCli(
      [
        "auto",
        "click Logout",
        "--until",
        "Never",
        "--max-attempts",
        "2",
        "--max-recover",
        "0",
        "--max-scroll",
        "0",
        "--timeout",
        "5000",
        "--json",
      ],
      envFor(fake),
    );
    expect(retried.code).toBe(1);
    const doc = obj(JSON.parse(retried.stdout));
    expect(doc.code).not.toBe("until_not_met");
    expect<string>(fake.state.screen).toBe("login");
  }, 20000);

  test("ax act click --role resolves a node by normalized role", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const result = await runCli(["act", "click", "--role", "button", "--json"], env);
    expect(result.code).toBe(0);
    const doc = obj(JSON.parse(result.stdout));
    expect(doc.ok).toBe(true);
    expect(doc.text).toBe("Login");
  });
});

describe("ax graph", () => {
  function fixture(ageMs = 0): GraphFile {
    const lastSeen = Date.now() - ageMs;
    return {
      schema: 1,
      device: "dev-a",
      pkg: PKG,
      updatedAt: lastSeen,
      screens: [
        {
          id: "screen01",
          fingerprint: "fp1",
          pkg: PKG,
          activity: `${PKG}/.Main`,
          windowType: 0,
          labels: ["Home"],
          nodes: [{
            gid: "111111111111",
            role: "button",
            cls: "android.widget.Button",
            id: "go",
            label: "Go",
            clickable: true,
            longClickable: false,
            scrollable: false,
            editable: false,
            depth: 1,
          }],
          seen: 1,
          lastSeen,
        },
        {
          id: "screen02",
          fingerprint: "fp2",
          pkg: PKG,
          activity: `${PKG}/.Main`,
          windowType: 0,
          labels: ["Settings"],
          nodes: [{
            gid: "222222222222",
            role: "text",
            cls: "android.widget.TextView",
            id: "title",
            label: "Settings",
            clickable: false,
            longClickable: false,
            scrollable: false,
            editable: false,
            depth: 1,
          }],
          seen: 1,
          lastSeen,
        },
      ],
      edges: [{
        from: "screen01",
        to: "screen02",
        action: { kind: "click", gid: "111111111111" },
        seen: 1,
        ok: 1,
        lastSeen,
      }],
    };
  }

  function graphEnv(graph?: GraphFile): { env: Record<string, string | undefined>; dir: string } {
    const dir = mkdtempSync(join(tmpdir(), "axui-graph-cli-"));
    if (graph !== undefined) saveGraph(graph, { dir, persistLabels: true });
    return {
      dir,
      env: {
        ...BASE_ENV,
        AX_GRAPH_DIR: dir,
        AX_URL: "http://127.0.0.1:9",
        AX_TOKEN: "offline",
        AX_CONFIG_DIR: mkdtempSync(join(tmpdir(), "axui-test-")),
      },
    };
  }

  test("screens, show, find, and path read a stored graph offline", async () => {
    const { env } = graphEnv(fixture());
    const common = ["--app", PKG, "--device", "dev-a", "--json"];

    const screens = await runCli(["graph", "screens", ...common], env);
    expect(screens.code).toBe(0);
    const screensDoc = obj(JSON.parse(screens.stdout));
    expect(screensDoc.ok).toBe(true);
    expect(list(screensDoc.screens)).toHaveLength(2);

    const show = await runCli(["graph", "show", "screen01", ...common], env);
    expect(show.code).toBe(0);
    const showDoc = obj(JSON.parse(show.stdout));
    expect(obj(showDoc.screen).id).toBe("screen01");
    expect(list(obj(showDoc.screen).nodes)).toHaveLength(1);

    const find = await runCli(["graph", "find", "Settings", ...common], env);
    expect(find.code).toBe(0);
    const findDoc = obj(JSON.parse(find.stdout));
    expect(findDoc.ok).toBe(true);
    expect(list(findDoc.hits).length).toBeGreaterThan(0);

    const path = await runCli(["graph", "path", "screen02", "--from", "screen01", ...common], env);
    expect(path.code).toBe(0);
    const pathDoc = obj(JSON.parse(path.stdout));
    expect(pathDoc.ok).toBe(true);
    expect(pathDoc.found).toBe(true);
    const steps = list(pathDoc.steps);
    expect(steps).toHaveLength(1);
    expect(obj(steps[0]).to).toBe("screen02");

    const already = await runCli(["graph", "path", "screen01", "--from", "screen01", ...common], env);
    expect(already.code).toBe(0);
    const alreadyDoc = obj(JSON.parse(already.stdout));
    expect(alreadyDoc.found).toBe(true);
    expect(list(alreadyDoc.steps)).toHaveLength(0);
  });

  test("show and path report not_found for an unknown screen", async () => {
    const { env } = graphEnv(fixture());
    const common = ["--app", PKG, "--device", "dev-a", "--json"];
    const show = await runCli(["graph", "show", "missing", ...common], env);
    expect(show.code).toBe(1);
    expect(obj(JSON.parse(show.stdout)).code).toBe("not_found");

    const path = await runCli(["graph", "path", "screen02", "--from", "missing", ...common], env);
    expect(path.code).toBe(1);
    expect(obj(JSON.parse(path.stdout)).code).toBe("not_found");

    const missingTarget = await runCli(["graph", "path", "missing-query", "--from", "screen01", ...common], env);
    expect(missingTarget.code).toBe(1);
    const missingDoc = obj(JSON.parse(missingTarget.stdout));
    expect(missingDoc.code).toBe("not_found");
    expect(missingDoc.found).toBe(false);
  });

  test("prune drops stale screens and edges", async () => {
    const { env } = graphEnv(fixture(10 * 86_400_000));
    const result = await runCli(
      ["graph", "prune", "--app", PKG, "--device", "dev-a", "--older-than", "1d", "--json"],
      env,
    );
    expect(result.code).toBe(0);
    const doc = obj(JSON.parse(result.stdout));
    expect(doc.ok).toBe(true);
    expect(doc.removedEdges).toBe(1);
    expect(doc.removedScreens).toBe(2);
  });

  test("prune treats a bare --older-than as milliseconds", async () => {
    const { env } = graphEnv(fixture(10 * 86_400_000));
    const result = await runCli(
      ["graph", "prune", "--app", PKG, "--device", "dev-a", "--older-than", "1000", "--json"],
      env,
    );
    expect(result.code).toBe(0);
    const doc = obj(JSON.parse(result.stdout));
    expect(doc.ok).toBe(true);
    expect(doc.removedEdges).toBe(1);
    expect(doc.removedScreens).toBe(2);
  });

  test("bridge errors are not masked as not_found", async () => {
    const { env } = graphEnv(fixture());
    const result = await runCli(["graph", "screens", "--json"], env);
    expect(result.code).toBe(3);
    expect(obj(JSON.parse(result.stdout)).code).toBe("unreachable");
  });

  test("offline device keys never borrow a connected bridge version", async () => {
    const fake = await bridge();
    const { env } = graphEnv({ ...fixture(), appVersion: "stale" });
    const liveEnv = { ...env, AX_URL: fake.url, AX_TOKEN: fake.token };

    const explicit = await runCli(
      ["graph", "screens", "--app", PKG, "--device", "dev-a", "--json"],
      liveEnv,
    );
    expect(explicit.code).toBe(0);
    expect(list(obj(JSON.parse(explicit.stdout)).screens)).toHaveLength(2);

    const deviceOnly = await runCli(["graph", "screens", "--device", "dev-a", "--json"], liveEnv);
    expect(deviceOnly.code).toBe(0);
    expect(list(obj(JSON.parse(deviceOnly.stdout)).screens)).toHaveLength(2);
    expect(fake.state.opLog).not.toContain("apps");
  });

  test("a matching live device invalidates the cached app version", async () => {
    const fake = await bridge();
    const device = "google-fake-2109119DG-sdk31";
    const { env } = graphEnv({ ...fixture(), device, appVersion: "stale" });
    const result = await runCli(
      ["graph", "screens", "--app", PKG, "--json"],
      { ...env, AX_URL: fake.url, AX_TOKEN: fake.token },
    );
    expect(result.code).toBe(0);
    expect(list(obj(JSON.parse(result.stdout)).screens)).toHaveLength(0);
    expect(fake.state.opLog).toContain("apps");
  });

  test("a local app graph still reads when the bridge rejects auth", async () => {
    const fake = await bridge();
    const { env } = graphEnv(fixture());
    const result = await runCli(
      ["graph", "screens", "--app", PKG, "--json"],
      { ...env, AX_URL: fake.url, AX_TOKEN: "wrong-token" },
    );
    expect(result.code).toBe(0);
    expect(list(obj(JSON.parse(result.stdout)).screens)).toHaveLength(2);
  });

  test("a flag swallowed as a value is a usage error", async () => {
    const { env } = graphEnv(fixture());
    const result = await runCli(["graph", "screens", "--app", "--json"], env);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("--app needs a value");
  });

  test("human output strips device control characters", async () => {
    const graph = fixture();
    graph.screens[0]!.activity = "Main\u0007\nInjected";
    graph.screens[0]!.nodes[0]!.label = "Go\u0007";
    const { env } = graphEnv(graph);
    const result = await runCli(["graph", "show", "screen01", "--app", PKG, "--device", "dev-a"], env);
    expect(result.code).toBe(0);
    expect(result.stderr).not.toContain("\u0007");
    expect(result.stderr).not.toContain("\nInjected");
  });

  test("build crawls the bridge and saves a graph", async () => {
    const fake = await bridge();
    const { env, dir } = graphEnv();
    const result = await runCli(
      ["graph", "build", PKG, "--max-screens", "1", "--max-actions", "1", "--timeout", "8000", "--json"],
      { ...env, AX_URL: fake.url, AX_TOKEN: fake.token },
    );
    expect(result.code).toBe(0);
    const doc = obj(JSON.parse(result.stdout));
    expect(doc.ok).toBe(true);
    expect(doc.pkg).toBe(PKG);
    expect(doc.saved).toBe(true);
    expect(readdirSync(dir).some((name) => name.endsWith(".json"))).toBe(true);
  }, 20000);

  test("auto --no-graph records nothing", async () => {
    const fake = await bridge();
    const { env, dir } = graphEnv();
    const result = await runCli(
      ["auto", "wait 10", "--no-graph", "--json"],
      { ...env, AX_URL: fake.url, AX_TOKEN: fake.token },
    );
    expect(result.code).toBe(0);
    expect(readdirSync(dir)).toHaveLength(0);
  }, 20000);

  test("export emits mermaid/dot and path --emit-flow outputs runnable Flow JSON", async () => {
    const fake = await bridge();
    const { env } = graphEnv(fixture());
    const mermaid = await runCli(
      ["graph", "export", "--device", "dev-a", "--app", PKG, "--format", "mermaid", "--json"],
      { ...env, AX_URL: fake.url, AX_TOKEN: fake.token },
    );
    expect(mermaid.code).toBe(0);
    const mmdDoc = obj(JSON.parse(mermaid.stdout));
    expect(mmdDoc.ok).toBe(true);
    expect(mmdDoc.format).toBe("mermaid");
    expect(String(mmdDoc.content)).toContain("flowchart LR");

    const dot = await runCli(
      ["graph", "export", "--device", "dev-a", "--app", PKG, "--format", "dot"],
      { ...env, AX_URL: fake.url, AX_TOKEN: fake.token },
    );
    expect(dot.code).toBe(0);
    expect(dot.stdout).toContain("digraph");

    const flowRes = await runCli(
      ["graph", "path", "Settings", "--from", "screen01", "--device", "dev-a", "--app", PKG, "--emit-flow", "--json"],
      { ...env, AX_URL: fake.url, AX_TOKEN: fake.token },
    );
    expect(flowRes.code).toBe(0);
    const flowDoc = obj(JSON.parse(flowRes.stdout));
    expect(flowDoc.ok).toBe(true);
    const flow = obj(flowDoc.flow);
    expect(flow.app).toBe(PKG);
    expect(list(flow.steps)).toHaveLength(2);
  });
});
describe("ax flow boolean forwarding", () => {
  test("--persist-labels=false is not forwarded as a positional", async () => {
    const fake = await bridge();
    const env = { ...envFor(fake), AX_GRAPH_DIR: mkdtempSync(join(tmpdir(), "axui-graph-cli-")) };
    const file = join(mkdtempSync(join(tmpdir(), "axui-flow-")), "flow.json");
    writeFileSync(file, JSON.stringify({ steps: [{ log: "ok" }] }));
    const result = await runCli(["flow", "run", file, "--persist-labels=false"], env);
    expect(result.code).toBe(0);
    expect(result.stderr).not.toContain("unexpected argument");
  }, 20000);
});

describe("ax schema catalog", () => {
  test("lists graph plus 23 commands with recording flags", async () => {
    const fake = await bridge();
    const result = await runCli(["schema"], envFor(fake));
    expect(result.code).toBe(0);
    const doc = obj(JSON.parse(result.stdout));
    const commands = list(doc.commands).map(obj);
    expect(commands).toHaveLength(23);
    const graph = commands.find((command) => command.name === "graph");
    expect(graph).toBeDefined();
    const graphFlags = list(graph?.flags).map(obj).map((flag) => String(flag.name));
    expect(graphFlags).toEqual(expect.arrayContaining([
      "app", "device", "from", "older-than", "max-screens", "max-actions",
      "timeout", "allow-toggles", "persist-labels", "json",
    ]));
    const auto = commands.find((command) => command.name === "auto");
    const autoFlags = list(auto?.flags).map(obj);
    expect(autoFlags.map((flag) => String(flag.name))).toEqual(
      expect.arrayContaining(["graph", "no-graph", "persist-labels", "emit-flow", "flow-out", "no-visual", "visual"]),
    );
    const flagType = (name: string): unknown => autoFlags.find((flag) => flag.name === name)?.type;
    expect(flagType("emit-flow")).toBe("boolean");
    expect(flagType("flow-out")).toBe("string");
    expect(flagType("no-visual")).toBe("boolean");
    expect(String(auto?.usage)).toContain("--emit-flow");
    expect(String(auto?.usage)).toContain("--flow-out PATH");
  });
});
