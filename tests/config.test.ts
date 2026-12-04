import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { UsageError } from "../src/args.ts";
import { configPath, loadConfig } from "../src/config.ts";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function isolateEnv(extra: Record<string, string> = {}): { dir: string; env: NodeJS.ProcessEnv } {
  const dir = mkdtempSync(join(tmpdir(), "axui-config-"));
  tempDirs.push(dir);
  return { dir, env: { ...extra, AX_CONFIG_DIR: dir } };
}

function writeConfig(env: NodeJS.ProcessEnv, url: string): void {
  writeFileSync(configPath(env), JSON.stringify({ url, token: "0123456789abcdef" }));
}

describe("config loopback guard", () => {
  test("rejects a non-loopback AX_URL from the environment", () => {
    const { env } = isolateEnv({ AX_URL: "http://192.168.1.20:9318" });
    expect(() => loadConfig(env)).toThrow(UsageError);
    expect(() => loadConfig(env)).toThrow(/loopback/);
    expect(() => loadConfig(env)).toThrow(/AX_ALLOW_REMOTE=1/);
  });

  test("rejects a malformed or non-http AX_URL", () => {
    for (const url of ["not a url", "ftp://127.0.0.1:9318"]) {
      const { env } = isolateEnv({ AX_URL: url });
      expect(() => loadConfig(env)).toThrow(UsageError);
    }
    const { env } = isolateEnv({ AX_ALLOW_REMOTE: "1", AX_URL: "not a url" });
    expect(() => loadConfig(env)).toThrow(UsageError);
  });

  test("rejects a non-loopback URL from config.json", () => {
    const { env } = isolateEnv();
    writeConfig(env, "http://bridge.example:9318");
    expect(() => loadConfig(env)).toThrow(/refusing to send the bridge token/);
  });

  test("allows every loopback spelling", () => {
    for (const url of [
      "http://127.0.0.1:9318",
      "http://127.9.8.7:9318",
      "http://localhost:9318",
      "http://[::1]:9318",
    ]) {
      const { env } = isolateEnv({ AX_URL: url });
      expect(loadConfig(env).url).toBe(url);
    }
  });

  test("AX_ALLOW_REMOTE=1 overrides the guard", () => {
    const { env } = isolateEnv({
      AX_URL: "https://bridge.example:9318",
      AX_ALLOW_REMOTE: "1",
    });
    expect(loadConfig(env).url).toBe("https://bridge.example:9318");
  });

  test("pair keeps a remote URL so recovery needs init or a loopback AX_URL", async () => {
    const { dir, env } = isolateEnv();
    writeConfig(env, "http://bridge.example:9318");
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
    const saved = JSON.parse(readFileSync(configPath(env), "utf8")) as Record<string, unknown>;
    expect(saved.url).toBe("http://bridge.example:9318");
    expect(saved.token).toBe("ffffffffffffffff");
    expect(() => loadConfig(env)).toThrow(/loopback/);
  });

  test("the CLI reports a usage error, not a request, for a remote URL", async () => {
    const { dir } = isolateEnv();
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
