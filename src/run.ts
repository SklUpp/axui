import { readFileSync } from "node:fs";
import type { BridgeClient } from "./client.ts";
import { BridgeError } from "./client.ts";
import { ApiError, createApi, ExitSignal } from "./api.ts";

interface AsyncFunctionConstructor {
  new (...args: string[]): (...values: unknown[]) => Promise<unknown>;
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as AsyncFunctionConstructor;

const IMPORT_HINT =
  "require/import are not available inside `ax script` scripts (no module loader); " +
  "inline the code or use the ax globals.";

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function importHint(message: string): string {
  if (
    /require is not defined/i.test(message) ||
    /Cannot find module/i.test(message) ||
    /Cannot use import statement/i.test(message) ||
    /import declarations? may only/i.test(message) ||
    /Unexpected token 'export'/i.test(message)
  ) {
    return `\nax script: ${IMPORT_HINT}`;
  }
  return "";
}

/** CLI exit code: bridge absent 3, timeout 4, device/script error 1. */
function exitCodeFor(err: unknown): number {
  if (err instanceof BridgeError) {
    return /timed? ?out|abort/i.test(err.message) ? 4 : 3;
  }
  if (err instanceof ApiError && err.code === "timeout") return 4;
  return 1;
}

/**
 * Evaluates a user script with the ax API installed on `globalThis`. Globals
 * are removed/restored afterwards so repeated runs and the host process stay
 * clean. Relative imports/require are intentionally unsupported.
 */
export async function runScript(client: BridgeClient, file: string, argv: string[]): Promise<number> {
  let source: string;
  try {
    source = readFileSync(file, "utf8");
  } catch (err) {
    process.stderr.write(`ax script: cannot read ${file}: ${errorMessage(err)}\n`);
    return 1;
  }

  const api = createApi(client);
  const globals: Record<string, unknown> = { ...api, argv };
  const saved = new Map<string, PropertyDescriptor | undefined>();

  try {
    for (const [name, value] of Object.entries(globals)) {
      saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
      Object.defineProperty(globalThis, name, {
        value,
        writable: true,
        enumerable: false,
        configurable: true,
      });
    }
    const fn = new AsyncFunction(source);
    await fn();
    return 0;
  } catch (err) {
    if (err instanceof ExitSignal) return err.code;
    const message = errorMessage(err);
    process.stderr.write(`ax script: ${message}${importHint(message)}\n`);
    return exitCodeFor(err);
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as Record<string, unknown>)[name];
    }
  }
}
