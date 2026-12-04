import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { UsageError } from "./args.ts";

export interface Config {
  url: string;
  token: string;
}

export const DEFAULT_URL = "http://127.0.0.1:9318";

export function configDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.AX_CONFIG_DIR ?? join(homedir(), ".config", "axui");
}

export function configPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(configDir(env), "config.json");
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

/** Config file contents only; env overrides are applied by `readConfig`. */
export function readSavedConfig(env: NodeJS.ProcessEnv = process.env): Partial<Config> {
  try {
    return parse(readFileSync(configPath(env), "utf8"));
  } catch {
    return {};
  }
}

/** Raw env+file resolution without the loopback guard (`ax connect` may override the URL). */
export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const file = readSavedConfig(env);
  return {
    url: env.AX_URL ?? file.url ?? DEFAULT_URL,
    token: env.AX_TOKEN ?? file.token ?? "",
  };
}

/** Loopback hosts only: 127.0.0.0/8, ::1, localhost. */
function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host === "::1" || host === "[::1]") return true;
  const octets = host.split(".");
  if (octets.length !== 4) return false;
  const parts = octets.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : Number.NaN));
  return parts[0] === 127 && parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255);
}

/**
 * The token is a bearer secret, so refuse to hand it to a non-loopback URL
 * unless the operator explicitly opted in.
 */
export function assertLoopbackUrl(url: string, env: NodeJS.ProcessEnv = process.env): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new UsageError(`AX_URL is not a valid URL: ${url}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new UsageError(`AX_URL must use http or https: ${url}`);
  }
  if (env.AX_ALLOW_REMOTE === "1") return;
  if (isLoopbackHost(parsed.hostname)) return;
  throw new UsageError(
    `refusing to send the bridge token to ${url}: AX_URL must be loopback (127.0.0.1, ::1, localhost); set AX_ALLOW_REMOTE=1 to override`,
  );
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const cfg = readConfig(env);
  assertLoopbackUrl(cfg.url, env);
  return cfg;
}

/** Writes only the given fields; keeps the file mode at 0600. */
export function saveConfig(patch: Partial<Config>, env: NodeJS.ProcessEnv = process.env): Config {
  // Recovery path: do not reject an existing remote AX_URL when re-pairing.
  const current = readConfig(env);
  const next: Config = { url: patch.url ?? current.url, token: patch.token ?? current.token };
  mkdirSync(configDir(env), { recursive: true });
  const path = configPath(env);
  writeFileSync(path, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
  chmodSync(path, 0o600);
  return next;
}
