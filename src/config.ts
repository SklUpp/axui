import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface Config {
  url: string;
  token: string;
}

export const DEFAULT_URL = "http://127.0.0.1:9318";

export function configDir(): string {
  return process.env.AX_CONFIG_DIR ?? join(homedir(), ".config", "axui");
}

export function configPath(): string {
  return join(configDir(), "config.json");
}

function parse(raw: string): Partial<Config> {
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object") return {};
    const rec = value as Record<string, unknown>;
    const out: Partial<Config> = {};
    if (typeof rec.url === "string" && rec.url) out.url = rec.url;
    if (typeof rec.token === "string" && rec.token) out.token = rec.token;
    return out;
  } catch {
    return {};
  }
}

export function loadConfig(): Config {
  let file: Partial<Config> = {};
  try {
    file = parse(readFileSync(configPath(), "utf8"));
  } catch {
    file = {};
  }
  return {
    url: process.env.AX_URL ?? file.url ?? DEFAULT_URL,
    token: process.env.AX_TOKEN ?? file.token ?? "",
  };
}

/** Writes only the given fields; keeps the file mode at 0600. */
export function saveConfig(patch: Partial<Config>): Config {
  const current = loadConfig();
  const next: Config = { url: patch.url ?? current.url, token: patch.token ?? current.token };
  mkdirSync(configDir(), { recursive: true });
  const path = configPath();
  writeFileSync(path, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
  chmodSync(path, 0o600);
  return next;
}
