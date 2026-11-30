import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PKG, SETTINGS, startFakeBridge, type FakeBridge } from "./fake-device.ts";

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
async function bridge(token?: string): Promise<FakeBridge> {
  const fake = startFakeBridge(token === undefined ? {} : { token });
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
    const result = await runCli(["tree", "--json"], env);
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
    const result = await runCli(["tree"], envFor(fake));
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Sign in");
  });

  test("find filters with selector flags and prints JSON", async () => {
    const fake = await bridge();
    const result = await runCli(["find", "--json", "--text", "Sign in"], envFor(fake));
    expect(result.code).toBe(0);
    const nodes = list(JSON.parse(result.stdout)).map(obj);
    expect(nodes).toHaveLength(1);
    expect(nodes[0]?.text).toBe("Sign in");
    expect(nodes[0]?.key).toBe("0.0");
  });

  test("find positional shorthand and no-match exit code", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const found = await runCli(["find", "--json", "#username"], env);
    expect(found.code).toBe(0);
    const nodes = list(JSON.parse(found.stdout)).map(obj);
    expect(nodes[0]?.id).toBe("username");

    const missing = await runCli(["find", "--json", "--text", "nope"], env);
    expect(missing.code).toBe(1);
    expect(JSON.parse(missing.stdout)).toEqual([]);
  });

  test("type into #username then click Login transitions to Welcome", async () => {
    const fake = await bridge();
    const env = envFor(fake);

    const typed = await runCli(["type", "#username", "--text", "bob"], env);
    expect(typed.code).toBe(0);
    expect(fake.state.fields.username).toBe("bob");

    const clicked = await runCli(["click", "--text", "Login"], env);
    expect(clicked.code).toBe(0);
    expect(fake.state.screen).toBe("welcome");

    const welcome = await runCli(["find", "--json", "--text-contains", "Welcome"], env);
    expect(welcome.code).toBe(0);
    const nodes = list(JSON.parse(welcome.stdout)).map(obj);
    expect(nodes[0]?.text).toBe("Welcome, bob");
  });

  test("type --key targets an editable node directly", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const tree = await runCli(["tree", "--json"], env);
    const children = list(obj(obj(JSON.parse(tree.stdout)).root).children).map(obj);
    const field = children.find((child) => child.id === "username");
    expect(field).toBeDefined();
    if (!field) throw new Error("username field missing from tree");

    const typed = await runCli(["type", "--key", String(field.key), "--text", "alice", "--clear"], env);
    expect(typed.code).toBe(0);
    expect(fake.state.fields.username).toBe("alice");
  });

  test("launch by package switches the active package", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const launched = await runCli(["launch", SETTINGS], env);
    expect(launched.code).toBe(0);

    const tree = await runCli(["tree", "--json"], env);
    expect(obj(JSON.parse(tree.stdout)).pkg).toBe(SETTINGS);
  });

  test("launch by label resolves through apps", async () => {
    const fake = await bridge();
    const launched = await runCli(["launch", "Settings"], envFor(fake));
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
    const result = await runCli(["shot", "-o", target], env);
    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe(target);
    expect(readFileSync(target).length).toBeGreaterThan(0);
  });

  test("watch --json --count 1 reports the change after a click", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const typed = await runCli(["type", "#username", "--text", "bob"], env);
    expect(typed.code).toBe(0);

    const proc = Bun.spawn([process.execPath, CLI, "watch", "--json", "--count", "1"], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      const stdoutText = new Response(proc.stdout).text();
      await readUntil(proc.stderr, "watching");

      const clicked = await runCli(["click", "--text", "Login"], env);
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
      expect(record.kind).toBe("ui");
      expect(obj(record.event).kind).toBe("ui");
      const added = record.added === undefined ? [] : list(record.added);
      const removed = record.removed === undefined ? [] : list(record.removed);
      const changed = record.changed === undefined ? [] : list(record.changed);
      expect(added.length + removed.length + changed.length).toBeGreaterThan(0);
    } finally {
      proc.kill();
    }
  });

  test("unauthorized token exits 3 with an actionable message", async () => {
    const fake = await bridge();
    const result = await runCli(["tree"], envFor(fake, "ffffffffffffffff"));
    expect(result.code).toBe(3);
    expect(result.stdout).toBe("");
    expect(result.stderr.toLowerCase()).toContain("unauthorized");
    expect(result.stderr).toContain("ax pair");
  });

  test("unknown flag exits 2 with usage", async () => {
    const fake = await bridge();
    const result = await runCli(["find", "--bogus"], envFor(fake));
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("unknown flag --bogus");
    expect(result.stderr).toContain("Usage".toLowerCase());
  });
});
