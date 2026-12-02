import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { UsageError } from "../src/args.ts";
import { configPath, loadConfig } from "../src/config.ts";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const ENV_KEYS = ["AX_URL", "AX_TOKEN", "AX_CONFIG_DIR", "AX_ALLOW_REMOTE"] as const;

const saved = new Map<string, string | undefined>();
afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = saved.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    saved.delete(key);
  }
});

function isolateEnv(): string {
  for (const key of ENV_KEYS) {
    if (!saved.has(key)) saved.set(key, process.env[key]);
    delete process.env[key];
  }
  const dir = mkdtempSync(join(tmpdir(), "axui-config-"));
  process.env.AX_CONFIG_DIR = dir;
  return dir;
}

function writeConfig(dir: string, url: string): void {
  writeFileSync(configPath(), JSON.stringify({ url, token: "0123456789abcdef" }));
}

describe("config loopback guard", () => {
  test("rejects a non-loopback AX_URL from the environment", () => {
    isolateEnv();
    process.env.AX_URL = "http://192.168.1.20:9318";
    expect(() => loadConfig()).toThrow(UsageError);
    expect(() => loadConfig()).toThrow(/loopback/);
    expect(() => loadConfig()).toThrow(/AX_ALLOW_REMOTE=1/);
  });

  test("rejects a malformed or non-http AX_URL", () => {
    isolateEnv();
    for (const url of ["not a url", "ftp://127.0.0.1:9318"]) {
      process.env.AX_URL = url;
      expect(() => loadConfig()).toThrow(UsageError);
    }
    process.env.AX_ALLOW_REMOTE = "1";
    process.env.AX_URL = "not a url";
    expect(() => loadConfig()).toThrow(UsageError);
  });

  test("rejects a non-loopback URL from config.json", () => {
    const dir = isolateEnv();
    writeConfig(dir, "http://bridge.example:9318");
    expect(() => loadConfig()).toThrow(/refusing to send the bridge token/);
  });

  test("allows every loopback spelling", () => {
    isolateEnv();
    for (const url of [
      "http://127.0.0.1:9318",
      "http://127.9.8.7:9318",
      "http://localhost:9318",
      "http://[::1]:9318",
    ]) {
      process.env.AX_URL = url;
      expect(loadConfig().url).toBe(url);
    }
  });

  test("AX_ALLOW_REMOTE=1 overrides the guard", () => {
    isolateEnv();
    process.env.AX_URL = "https://bridge.example:9318";
    process.env.AX_ALLOW_REMOTE = "1";
    expect(loadConfig().url).toBe("https://bridge.example:9318");
  });

  test("pair keeps a remote URL so recovery needs init or a loopback AX_URL", async () => {
    const dir = isolateEnv();
    writeConfig(dir, "http://bridge.example:9318");
    const proc = Bun.spawn([process.execPath, CLI, "pair", "ffffffffffffffff"], {
      env: { ...process.env, AX_CONFIG_DIR: dir },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(code).toBe(0);
    expect(stdout).toBe("");
    expect(stderr).toContain("token saved");
    const saved = JSON.parse(readFileSync(configPath(), "utf8")) as Record<string, unknown>;
    expect(saved.url).toBe("http://bridge.example:9318");
    expect(saved.token).toBe("ffffffffffffffff");
    expect(() => loadConfig()).toThrow(/loopback/);
  });

  test("the CLI reports a usage error, not a request, for a remote URL", async () => {
    const dir = isolateEnv();
    const env = {
      ...process.env,
      AX_URL: "http://192.168.1.20:9318",
      AX_TOKEN: "0123456789abcdef",
      AX_CONFIG_DIR: dir,
    };
    const proc = Bun.spawn([process.execPath, CLI, "status", "--json"], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(code).toBe(2);
    expect(stderr).toContain("loopback");
    expect(stderr).toContain("AX_ALLOW_REMOTE=1");
    const doc = JSON.parse(stdout) as Record<string, unknown>;
    expect(doc.code).toBe("usage");
  });
});
