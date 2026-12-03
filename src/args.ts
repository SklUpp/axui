// Token-level CLI argument parser. Command modules own validation of which flags
// they accept; this file only splits argv into positionals and ordered flags so
// selector groups (`--or`) keep their order.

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

/** Flags that consume the next token as their value (including act target flags). */
export const VALUE_FLAGS: Readonly<Record<string, true>> = {
  // selector
  text: true,
  "text-contains": true,
  "text-regex": true,
  id: true,
  "id-contains": true,
  desc: true,
  "desc-contains": true,
  cls: true,
  role: true,
  pkg: true,
  bounds: true,
  inside: true,
  "area-min": true,
  "area-max": true,
  depth: true,
  // commands
  url: true,
  adb: true,
  install: true,
  timeout: true,
  key: true,
  xy: true,
  ms: true,
  o: true,
  output: true,
  interval: true,
  count: true,
  max: true,
  var: true,
  scale: true,
  crop: true,
  scroll: true,
  "verify-text": true,
  "verify-pkg": true,
  idem: true,
  sid: true,
  gid: true,
  "gone-gid": true,
  uri: true,
  quiet: true,
  since: true,
  query: true,
  action: true,
  expect: true,
  "max-scroll": true,
  "max-actions": true,
  "max-recover": true,
  "max-back": true,
  "max-attempts": true,
  app: true,
  within: true,
  until: true,
  journal: true,
  duration: true,
  node: true,
  at: true,
  value: true,
  name: true,
  direction: true,
  from: true,
  to: true,
  path: true,
  steps: true,
  apk: true,
  appear: true,
  gone: true,
};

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
        flags.push({ name: body.slice(0, eq), value: body.slice(eq + 1) });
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
  return flags.some((f) => f.name === name);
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
