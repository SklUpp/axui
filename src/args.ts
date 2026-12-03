// Token-level CLI argument parser. Command modules own validation of which flags
// they accept; this file only splits argv into positionals and ordered flags so
// selector groups (`--or`) keep their order.

import { SCHEMA } from "./schema.ts";

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

export interface Flag {
  name: string;
  value: string | true;
}

export interface ParsedArgv {
  positionals: string[];
  flags: Flag[];
}

/**
 * Flags that consume the next token as their value: every non-boolean schema
 * flag, plus the selector-only flags that select.ts accepts but no command
 * documents (`--bounds`, `--inside`, ...).
 */
function deriveValueFlags(): Record<string, true> {
  const flags: Record<string, true> = {
    "text-contains": true,
    "text-regex": true,
    "id-contains": true,
    "desc-contains": true,
    role: true,
    pkg: true,
    bounds: true,
    inside: true,
    "area-min": true,
    "area-max": true,
  };
  for (const command of SCHEMA.commands) {
    for (const flag of command.flags) {
      if (flag.type !== "boolean") flags[flag.name] = true;
    }
  }
  return flags;
}

export const VALUE_FLAGS: Readonly<Record<string, true>> = deriveValueFlags();

const SHORT_FLAGS: Readonly<Record<string, true>> = { o: true, h: true };

function isNegativeNumber(token: string): boolean {
  return /^-\d/.test(token);
}

export function splitArgv(
  argv: string[],
  valueFlags: Readonly<Record<string, true>> = VALUE_FLAGS,
): ParsedArgv {
  const positionals: string[] = [];
  const flags: Flag[] = [];
  let endOfFlags = false;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] ?? "";
    if (endOfFlags) {
      positionals.push(token);
      continue;
    }
    if (token === "--") {
      endOfFlags = true;
      continue;
    }
    if (token.startsWith("--") && token.length > 2) {
      const body = token.slice(2);
      const eq = body.indexOf("=");
      if (eq >= 0) {
        const name = body.slice(0, eq);
        const raw = body.slice(eq + 1);
        if (!Object.hasOwn(valueFlags, name) && raw !== "true" && raw !== "false" && raw !== "1" && raw !== "0") {
          throw new UsageError(`--${name} is a boolean flag and does not take "${raw}"`);
        }
        flags.push({ name, value: raw });
        continue;
      }
      if (Object.hasOwn(valueFlags, body)) {
        const next = argv[i + 1];
        if (next === undefined) throw new UsageError(`--${body} needs a value`);
        flags.push({ name: body, value: next });
        i++;
      } else {
        flags.push({ name: body, value: true });
      }
      continue;
    }
    if (token.startsWith("-") && token.length > 1 && !isNegativeNumber(token)) {
      const name = token.slice(1);
      if (Object.hasOwn(SHORT_FLAGS, name)) {
        if (Object.hasOwn(valueFlags, name)) {
          const next = argv[i + 1];
          if (next === undefined) throw new UsageError(`-${name} needs a value`);
          flags.push({ name, value: next });
          i++;
        } else {
          flags.push({ name, value: true });
        }
        continue;
      }
      // Unknown short token: keep it positional (covers negative coordinates).
      positionals.push(token);
      continue;
    }
    positionals.push(token);
  }
  return { positionals, flags };
}

/** Throws a UsageError if any flag is not in `allowed`. */
export function assertFlags(flags: Flag[], allowed: readonly string[]): void {
  for (const flag of flags) {
    if (!allowed.includes(flag.name)) throw new UsageError(`unknown flag --${flag.name}`);
  }
}

export function hasFlag(flags: Flag[], name: string): boolean {
  for (let i = flags.length - 1; i >= 0; i--) {
    const flag = flags[i];
    if (flag && flag.name === name) {
      return flag.value === true || flag.value === "true" || flag.value === "1";
    }
  }
  return false;
}

export function flagValue(flags: Flag[], name: string): string | undefined {
  for (let i = flags.length - 1; i >= 0; i--) {
    const flag = flags[i];
    if (flag && flag.name === name) {
      if (flag.value === true) throw new UsageError(`--${name} needs a value`);
      return flag.value;
    }
  }
  return undefined;
}

/** All values of a repeatable flag, in command-line order. */
export function flagValues(flags: Flag[], name: string): string[] {
  const out: string[] = [];
  for (const flag of flags) {
    if (flag.name !== name) continue;
    if (flag.value === true) throw new UsageError(`--${name} needs a value`);
    out.push(flag.value);
  }
  return out;
}

export function numberFlag(flags: Flag[], name: string, fallback?: number): number | undefined {
  const raw = flagValue(flags, name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new UsageError(`--${name} must be a number`);
  return value;
}

export function intFlag(flags: Flag[], name: string, fallback?: number): number | undefined {
  const value = numberFlag(flags, name, fallback);
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value < 0) throw new UsageError(`--${name} must be a non-negative integer`);
  return value;
}

/** Parses "a,b" / "a,b,c,d" numeric lists. */
export function numberList(raw: string, name: string, length?: number): number[] {
  const parts = raw.split(",");
  if (length !== undefined && parts.length !== length) {
    throw new UsageError(`--${name} expects ${length} comma-separated numbers`);
  }
  return parts.map((part) => {
    const value = Number(part);
    if (!Number.isFinite(value)) throw new UsageError(`--${name} must contain numbers`);
    return value;
  });
}
