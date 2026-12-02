import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PKG, startFakeBridge, type FakeBridge } from "./fake-device.ts";
import { clientFromEnv } from "../src/client.ts";
import { HudSession } from "../src/ops.ts";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const BASE_ENV = process.env as Record<string, string | undefined>;

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

function envFor(bridge: FakeBridge): Record<string, string | undefined> {
  return {
    ...BASE_ENV,
    AX_URL: bridge.url,
    AX_TOKEN: bridge.token,
    AX_CONFIG_DIR: mkdtempSync(join(tmpdir(), "axui-hud-")),
  };
}

function obj(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("expected an object");
  return value as Record<string, unknown>;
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

const bridges: FakeBridge[] = [];

async function bridge(): Promise<FakeBridge> {
  const fake = startFakeBridge();
  bridges.push(fake);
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
  for (const fake of bridges.splice(0)) fake.stop();
});

describe("ax HUD", () => {
  test("auto --app does not show the HUD without --hud or --lock", async () => {
    const fake = await bridge();
    const result = await runCli(
      ["auto", "open com.example.app", "--app", "com.example.app", "--json"],
      envFor(fake),
    );
    expect(result.code).toBe(0);
    const doc = obj(JSON.parse(result.stdout));
    expect(doc.ok).toBe(true);
    expect(fake.state.hudShows).toBe(0);
    expect(fake.state.abortPolls).toBe(0);
  });

  test("auto --hud shows and removes the HUD, then clears abort", async () => {
    const fake = await bridge();
    const result = await runCli(
      ["auto", "open com.example.app", "--app", "com.example.app", "--hud", "--json"],
      envFor(fake),
    );
    expect(result.code).toBe(0);
    const doc = obj(JSON.parse(result.stdout));
    expect(doc.ok).toBe(true);
    expect(fake.state.hudShows).toBeGreaterThan(0);
    expect(fake.state.abortPolls).toBeGreaterThan(0);
    expect(fake.state.hud).toBeNull();
    expect(fake.state.aborted).toBe(false);
  });

  test("auto --lock locks input and releases it", async () => {
    const fake = await bridge();
    const result = await runCli(["auto", "open com.example.app", "--lock", "--json"], envFor(fake));
    expect(result.code).toBe(0);
    expect(fake.state.lockSets).toBeGreaterThan(0);
    expect(fake.state.lock).toBeNull();
  });

  test("auto without --lock does not lock", async () => {
    const fake = await bridge();
    const result = await runCli(["auto", "open com.example.app", "--json"], envFor(fake));
    expect(result.code).toBe(0);
    expect(fake.state.lockSets).toBe(0);
  });

  test("--no-lock wins over --lock", async () => {
    const fake = await bridge();
    const result = await runCli(["auto", "open com.example.app", "--lock", "--no-lock", "--json"], envFor(fake));
    expect(result.code).toBe(0);
    expect(fake.state.lockSets).toBe(0);
  });

  test("explicit --lock fails when the overlay is unavailable", async () => {
    const fake = await bridge();
    fake.state.lockFails = true;
    const result = await runCli(["auto", "open com.example.app", "--lock", "--json"], envFor(fake));
    expect(result.code).toBe(1);
  });

  test("--no-hud never shows the HUD", async () => {
    const fake = await bridge();
    const result = await runCli(
      ["auto", "open com.example.app", "--app", "com.example.app", "--no-hud", "--json"],
      envFor(fake),
    );
    expect(result.code).toBe(0);
    expect(fake.state.hudShows).toBe(0);
    expect(fake.state.abortPolls).toBe(0);
  });

  test("abort mid-run stops auto with exit 1, code aborted and no locked device", async () => {
    const fake = await bridge();
    fake.state.abortAfterMs = 150;
    const result = await runCli(
      ["auto", "open com.example.app; click Login", "--app", "com.example.app", "--lock", "--hud", "--json"],
      envFor(fake),
    );
    expect(result.code).toBe(1);
    const doc = obj(JSON.parse(result.stdout));
    expect(doc.ok).toBe(false);
    expect(doc.code).toBe("aborted");
    expect(result.stderr).toContain("aborted by user");
    expect(fake.state.hud).toBeNull();
    expect(fake.state.lock).toBeNull();
    expect(fake.state.aborted).toBe(false);
  });

  test("flow run shows the HUD only with --hud or --lock", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const file = join(String(env.AX_CONFIG_DIR), "hud-flow.json");
    writeFileSync(file, JSON.stringify({ steps: [{ waitFor: { sel: [{ text: "Login" }], timeoutMs: 2000 } }] }));

    const hiddenDefault = await runCli(["flow", "run", file, "--app", "com.example.app", "--json"], env);
    expect(hiddenDefault.code).toBe(0);
    expect(fake.state.hudShows).toBe(0);

    const shown = await runCli(["flow", "run", file, "--app", "com.example.app", "--hud", "--json"], env);
    expect(shown.code).toBe(0);
    expect(fake.state.hudShows).toBeGreaterThan(0);
    expect(fake.state.hud).toBeNull();
  });

  test("flow abort stops the run and removes the HUD", async () => {
    const fake = await bridge();
    fake.state.abortAfterMs = 150;
    const env = envFor(fake);
    const file = join(String(env.AX_CONFIG_DIR), "abort-flow.json");
    writeFileSync(
      file,
      JSON.stringify({ steps: [{ sleep: 1200 }, { click: { sel: [{ text: "Login" }] } }] }),
    );
    const result = await runCli(["flow", "run", file, "--app", "com.example.app", "--hud", "--json"], env);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('"code":"aborted"');
    expect(result.stderr).toContain("aborted by user");
    expect(fake.state.hud).toBeNull();
    expect(fake.state.aborted).toBe(false);
  });

  test("SIGINT removes the HUD and unlocks input", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const file = join(String(env.AX_CONFIG_DIR), "signal-flow.json");
    writeFileSync(file, JSON.stringify({ steps: [{ sleep: 10000 }] }));
    const proc = Bun.spawn(
      [process.execPath, CLI, "flow", "run", file, "--app", "com.example.app", "--lock", "--hud", "--json"],
      { env, stdout: "pipe", stderr: "pipe" },
    );
    let stderrText = "";
    const [stdout, , code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text().then((text) => {
        stderrText = text;
      }),
      (async () => {
        const deadline = Date.now() + 5000;
        while (fake.state.hud === null) {
          if (Date.now() >= deadline) throw new Error(`HUD never appeared; stderr: ${stderrText}`);
          await Bun.sleep(10);
        }
        proc.kill("SIGINT");
        return proc.exited;
      })(),
    ]);
    expect(code).toBe(130);
    expect(stdout).not.toContain('"code":"aborted"');
    expect(fake.state.hud).toBeNull();
    expect(fake.state.lock).toBeNull();
    expect(fake.state.aborted).toBe(false);
  }, 20000);

  test("unlocking input while the HUD is active sets aborted", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    expect((await runCli(["lock", "on", "--json"], env)).code).toBe(0);
    const hud = await fetch(fake.url + "/cmd", {
      method: "POST",
      headers: { "content-type": "application/json", "x-ax-token": fake.token },
      body: JSON.stringify({ op: "hud", args: { on: true, text: "test" } }),
    });
    expect(hud.ok).toBe(true);
    expect(fake.state.hud).not.toBeNull();
    expect((await runCli(["lock", "off", "--json"], env)).code).toBe(0);
    expect(fake.state.aborted).toBe(true);
    expect(fake.state.hud).toBeNull();
  });

  test("the HUD expires and a later refresh starts with empty text", async () => {
    const fake = await bridge();
    const post = async (op: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const res = await fetch(fake.url + "/cmd", {
        method: "POST",
        headers: { "content-type": "application/json", "x-ax-token": fake.token },
        body: JSON.stringify({ op, args }),
      });
      return obj(await res.json());
    };
    const on = await post("hud", { on: true, text: "old", timeoutMs: 1 });
    expect(obj(on.value).shown).toBe(true);
    const expiresAt = Number(obj(on.value).expiresAt);
    while (Date.now() < expiresAt) await Bun.sleep(1);
    const fresh = await post("hud", { on: true });
    expect(obj(fresh.value).shown).toBe(true);
    expect(fake.state.hud?.text).toBe("");
  });

  test("abort clear resets the flag", async () => {
    const fake = await bridge();
    fake.state.aborted = true;
    const res = await fetch(fake.url + "/cmd", {
      method: "POST",
      headers: { "content-type": "application/json", "x-ax-token": fake.token },
      body: JSON.stringify({ op: "abort", args: { clear: true } }),
    });
    expect(obj(await res.json()).value).toEqual({ aborted: false });
    expect(fake.state.aborted).toBe(false);
  });

  function flowFile(env: Record<string, string | undefined>, name: string, steps: readonly unknown[]): string {
    const file = join(String(env.AX_CONFIG_DIR), name);
    writeFileSync(file, JSON.stringify({ steps }));
    return file;
  }

  test("non-scoped waitFor, waitGone and assert stop promptly on abort", async () => {
    for (const [name, steps] of [
      ["wait-any", [{ waitFor: { sel: [{ text: "Missing" }], timeoutMs: 8000 } }]],
      ["wait-gone", [{ waitGone: { sel: [{ text: "Login" }], timeoutMs: 8000 } }]],
      ["assert-any", [{ assert: { sel: [{ text: "Missing" }], exists: true, timeoutMs: 8000 } }]],
    ] as const) {
      const fake = await bridge();
      fake.state.abortAfterMs = 100;
      const env = envFor(fake);
      const file = flowFile(env, `${name}.json`, steps);
      const started = Date.now();
      const result = await runCli(["flow", "run", file, "--app", "com.example.app", "--hud", "--json"], env);
      expect(result.code).toBe(1);
      expect(result.stdout).toContain('"code":"aborted"');
      expect(result.stderr).toContain("aborted by user");
      expect(Date.now() - started).toBeLessThan(4000);
      expect(fake.state.hud).toBeNull();
    }
  }, 20000);

  test("abort during a failing step wins over the failure mapping and stops recovery", async () => {
    const fake = await bridge();
    fake.state.abortOnTree = true;
    const env = envFor(fake);
    const file = flowFile(env, "fail-abort.json", [{ click: { sel: [{ text: "Missing" }] } }]);
    const result = await runCli(["flow", "run", file, "--hud", "--json"], env);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('"code":"aborted"');
    expect(result.stdout).not.toContain('"code":"exhausted"');
    expect(fake.state.hud).toBeNull();
    expect(fake.state.aborted).toBe(false);
    expect(fake.state.idleCalls).toBe(0);
  }, 20000);

  test("abort polling starts even when the first hud call fails", async () => {
    const fake = await bridge();
    fake.state.hudFails = true;
    fake.state.abortAfterMs = 150;
    const env = envFor(fake);
    const file = flowFile(env, "hud-fails.json", [{ sleep: 2000 }]);
    const result = await runCli(["flow", "run", file, "--app", "com.example.app", "--hud", "--json"], env);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('"code":"aborted"');
    expect(fake.state.abortPolls).toBeGreaterThan(0);
  });

  test("a second SIGINT cannot exit before the lock is released", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const file = flowFile(env, "double-signal.json", [{ sleep: 10000 }]);
    const proc = Bun.spawn(
      [process.execPath, CLI, "flow", "run", file, "--app", "com.example.app", "--lock", "--hud", "--json"],
      { env, stdout: "pipe", stderr: "pipe" },
    );
    const exited = (async (): Promise<number> => {
      const deadline = Date.now() + 5000;
      while (fake.state.hud === null) {
        if (Date.now() >= deadline) throw new Error("HUD never appeared");
        await Bun.sleep(10);
      }
      proc.kill("SIGINT");
      await Bun.sleep(20);
      try {
        proc.kill("SIGINT");
      } catch {
        // Already exited after the first cleanup.
      }
      return proc.exited;
    })();
    await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    const code = await exited;
    expect(code).toBe(130);
    expect(fake.state.lock).toBeNull();
    expect(fake.state.hud).toBeNull();
    expect(fake.state.aborted).toBe(false);
  }, 20000);

  test("end removes both signal handlers", async () => {
    const fake = await bridge();
    const beforeInt = process.listenerCount("SIGINT");
    const beforeTerm = process.listenerCount("SIGTERM");
    const session = new HudSession(clientFromEnv({ url: fake.url, token: fake.token }), { signals: true });
    expect(process.listenerCount("SIGINT")).toBe(beforeInt + 1);
    expect(process.listenerCount("SIGTERM")).toBe(beforeTerm + 1);
    await session.end();
    expect(process.listenerCount("SIGINT")).toBe(beforeInt);
    expect(process.listenerCount("SIGTERM")).toBe(beforeTerm);
  });
});
