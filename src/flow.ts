import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { BridgeClient } from "./client.ts";
import { BridgeError } from "./client.ts";
import {
  ApiError,
  createApi,
  dumpTree,
  locateByKey,
  NodeHandle,
  POLL_MS,
  selectorBuilder,
  sleep,
  WaitTimeoutError,
  type Api,
} from "./api.ts";
import type { Condition, Flow, FlowStep, KeyName, Selector } from "./types.ts";

export interface FlowOptions {
  json?: boolean;
  vars?: Record<string, string>;
}

const STEP_KEYS = [
  "launch",
  "waitFor",
  "click",
  "type",
  "swipe",
  "key",
  "assert",
  "screenshot",
  "sleep",
  "toast",
  "log",
] as const;

type StepKey = (typeof STEP_KEYS)[number];

const KEY_NAMES: readonly KeyName[] = [
  "back",
  "home",
  "recents",
  "notifications",
  "quickSettings",
  "powerDialog",
  "splitScreen",
  "volumeUp",
  "volumeDown",
];

class FlowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FlowError";
  }
}

class AssertionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AssertionError";
  }
}

function parseObject(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new FlowError(`${what} must be an object`);
  }
  return value as Record<string, unknown>;
}

function requireString(value: unknown, what: string): string {
  if (typeof value !== "string" || value === "") throw new FlowError(`${what} must be a non-empty string`);
  return value;
}

function optionalString(value: unknown, what: string): string | undefined {
  if (value === undefined) return undefined;
  return requireString(value, what);
}

function requireNumber(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new FlowError(`${what} must be a number`);
  return value;
}

function optionalNumber(value: unknown, what: string): number | undefined {
  if (value === undefined) return undefined;
  return requireNumber(value, what);
}

function optionalBoolean(value: unknown, what: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new FlowError(`${what} must be a boolean`);
  return value;
}

function requireSelector(value: unknown, what: string): Selector {
  if (!Array.isArray(value)) throw new FlowError(`${what} must be an array of conditions`);
  return value.map((item, i) => parseObject(item, `${what}[${i}]`) as unknown as Condition);
}

function substitute(value: unknown, vars: Record<string, string>): unknown {
  if (typeof value === "string") {
    return value.replace(/\$\{([^}]+)\}/g, (whole, name: string) =>
      Object.prototype.hasOwnProperty.call(vars, name) ? vars[name] : whole,
    );
  }
  if (Array.isArray(value)) return value.map((item) => substitute(item, vars));
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = substitute(item, vars);
    return out;
  }
  return value;
}

function collectVars(raw: Record<string, unknown>, overrides: Record<string, string>): Record<string, string> {
  const vars: Record<string, string> = {};
  if (raw.vars !== undefined) {
    const varsRaw = parseObject(raw.vars, "vars");
    for (const [key, value] of Object.entries(varsRaw)) {
      if (typeof value !== "string") throw new FlowError(`vars.${key} must be a string`);
      vars[key] = value;
    }
  }
  return { ...vars, ...overrides };
}

function validateStep(value: unknown, index: number, flowApp: string | undefined): FlowStep {
  const raw = parseObject(value, `step ${index}`);
  const actionKeys = Object.keys(raw).filter((key) => key !== "id" && key !== "onFail");
  if (actionKeys.length !== 1) {
    throw new FlowError(`step ${index} must contain exactly one action key (got: ${actionKeys.join(", ")})`);
  }
  const action = actionKeys[0];
  if (!(STEP_KEYS as readonly string[]).includes(action)) {
    throw new FlowError(`step ${index} has unknown action "${action}"`);
  }
  const key = action as StepKey;
  const step: FlowStep = {};

  if (raw.id !== undefined) step.id = requireString(raw.id, `step ${index}.id`);
  if (raw.onFail !== undefined) {
    if (raw.onFail !== "abort" && raw.onFail !== "continue") {
      throw new FlowError(`step ${index}.onFail must be "abort" or "continue"`);
    }
    step.onFail = raw.onFail;
  }

  switch (key) {
    case "launch": {
      const body = parseObject(raw[key], `step ${index}.launch must be an object`);
      const app = optionalString(body.app, `step ${index}.launch.app`) ?? flowApp;
      if (!app) throw new FlowError(`step ${index}.launch needs "app" (no flow-level app given)`);
      step.launch = { app, timeoutMs: optionalNumber(body.timeoutMs, `step ${index}.launch.timeoutMs`) };
      break;
    }
    case "waitFor": {
      const body = parseObject(raw[key], `step ${index}.waitFor must be an object`);
      step.waitFor = {
        sel: requireSelector(body.sel, `step ${index}.waitFor.sel`),
        timeoutMs: optionalNumber(body.timeoutMs, `step ${index}.waitFor.timeoutMs`),
      };
      break;
    }
    case "click": {
      const body = parseObject(raw[key], `step ${index}.click must be an object`);
      step.click = {
        sel: requireSelector(body.sel, `step ${index}.click.sel`),
        long: optionalBoolean(body.long, `step ${index}.click.long`),
      };
      break;
    }
    case "type": {
      const body = parseObject(raw[key], `step ${index}.type must be an object`);
      step.type = {
        sel: body.sel === undefined ? undefined : requireSelector(body.sel, `step ${index}.type.sel`),
        key: optionalString(body.key, `step ${index}.type.key`),
        text: requireString(body.text, `step ${index}.type.text`),
        clear: optionalBoolean(body.clear, `step ${index}.type.clear`),
      };
      break;
    }
    case "swipe": {
      const body = parseObject(raw[key], `step ${index}.swipe must be an object`);
      step.swipe = {
        x1: requireNumber(body.x1, `step ${index}.swipe.x1`),
        y1: requireNumber(body.y1, `step ${index}.swipe.y1`),
        x2: requireNumber(body.x2, `step ${index}.swipe.x2`),
        y2: requireNumber(body.y2, `step ${index}.swipe.y2`),
        ms: optionalNumber(body.ms, `step ${index}.swipe.ms`),
      };
      break;
    }
    case "key": {
      const body = parseObject(raw[key], `step ${index}.key must be an object`);
      const name = requireString(body.name, `step ${index}.key.name`);
      if (!KEY_NAMES.includes(name as KeyName)) {
        throw new FlowError(`step ${index}.key.name is not a known key: ${name}`);
      }
      step.key = { name: name as KeyName };
      break;
    }
    case "assert": {
      const body = parseObject(raw[key], `step ${index}.assert must be an object`);
      step.assert = {
        sel: requireSelector(body.sel, `step ${index}.assert.sel`),
        exists: optionalBoolean(body.exists, `step ${index}.assert.exists`),
        timeoutMs: optionalNumber(body.timeoutMs, `step ${index}.assert.timeoutMs`),
      };
      break;
    }
    case "screenshot": {
      const body = parseObject(raw[key], `step ${index}.screenshot must be an object`);
      step.screenshot = { path: requireString(body.path, `step ${index}.screenshot.path`) };
      break;
    }
    case "sleep":
      step.sleep = requireNumber(raw[key], `step ${index}.sleep`);
      break;
    case "toast":
      step.toast = requireString(raw[key], `step ${index}.toast`);
      break;
    case "log":
      step.log = requireString(raw[key], `step ${index}.log`);
      break;
  }
  return step;
}

function validateFlow(substituted: unknown, file: string): Flow {
  const root = parseObject(substituted, `${file}: flow`);
  const name = root.name === undefined ? "flow" : requireString(root.name, "name");
  const app = optionalString(root.app, "app");
  if (!Array.isArray(root.steps)) throw new FlowError(`${file}: steps must be an array`);
  const steps = root.steps.map((raw, i) => validateStep(raw, i + 1, app));
  if (steps.length === 0) throw new FlowError(`${file}: flow has no steps`);
  return { name, app, steps };
}

function actionKey(step: FlowStep): StepKey {
  for (const key of STEP_KEYS) {
    if (step[key] !== undefined) return key;
  }
  throw new FlowError("empty step");
}

async function waitAbsent(client: BridgeClient, sel: Selector, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  const builder = selectorBuilder(client, sel);
  for (;;) {
    if (!(await builder.findOne())) return;
    const left = deadline - Date.now();
    if (left <= 0) throw new AssertionError(`node still exists: ${JSON.stringify(sel)}`);
    await sleep(Math.min(POLL_MS, left));
  }
}

async function locateTypingTarget(
  client: BridgeClient,
  step: NonNullable<FlowStep["type"]>,
): Promise<NodeHandle | null> {
  if (step.sel) {
    const found = await selectorBuilder(client, step.sel).findOne();
    if (!found) throw new ApiError(`no node matched ${JSON.stringify(step.sel)}`, "not_found");
    return found;
  }
  if (step.key) {
    const tree = await dumpTree(client);
    const node = locateByKey(tree.root, step.key);
    if (!node) throw new ApiError(`no node at key ${step.key}`, "not_found");
    return new NodeHandle(client, tree, node);
  }
  return null;
}

async function executeStep(client: BridgeClient, api: Api, step: FlowStep, jsonMode: boolean): Promise<unknown> {
  if (step.launch) {
    await api.launch(step.launch.app, step.launch.timeoutMs);
    return { pkg: step.launch.app };
  }
  if (step.waitFor) {
    const found = await api.waitFor(step.waitFor.sel, step.waitFor.timeoutMs ?? 10000);
    return { key: found.key(), text: found.text() };
  }
  if (step.click) {
    const found = await selectorBuilder(client, step.click.sel).findOne();
    if (!found) throw new ApiError(`no node matched ${JSON.stringify(step.click.sel)}`, "not_found");
    const clicked = await found.click(step.click.long === true);
    return { key: clicked.key, text: clicked.text, byCoord: clicked.byCoord };
  }
  if (step.type) {
    const found = await locateTypingTarget(client, step.type);
    if (found) {
      await found.setText(step.type.text, step.type.clear === true);
      return { key: found.key(), text: step.type.text };
    }
    const res = await client.call("setText", { text: step.type.text, clear: step.type.clear });
    if (!res.ok) throw new ApiError(res.error ?? "setText failed", res.code ?? "device_error");
    return { text: step.type.text };
  }
  if (step.swipe) {
    await api.swipe(step.swipe.x1, step.swipe.y1, step.swipe.x2, step.swipe.y2, step.swipe.ms);
    return undefined;
  }
  if (step.key) {
    await api.key(step.key.name);
    return { name: step.key.name };
  }
  if (step.assert) {
    const exists = step.assert.exists !== false;
    const timeoutMs = step.assert.timeoutMs ?? 5000;
    if (exists) {
      try {
        await api.waitFor(step.assert.sel, timeoutMs);
      } catch (err) {
        if (err instanceof WaitTimeoutError) {
          throw new AssertionError(`expected node missing: ${JSON.stringify(step.assert.sel)}`);
        }
        throw err;
      }
      return { exists: true };
    }
    await waitAbsent(client, step.assert.sel, timeoutMs);
    return { exists: false };
  }
  if (step.screenshot) {
    const shot = await api.screenshot();
    mkdirSync(dirname(step.screenshot.path), { recursive: true });
    writeFileSync(step.screenshot.path, Buffer.from(shot.png, "base64"));
    return { path: step.screenshot.path, width: shot.width, height: shot.height };
  }
  if (step.sleep !== undefined) {
    await api.sleep(step.sleep);
    return undefined;
  }
  if (step.toast !== undefined) {
    api.toast(step.toast);
    return undefined;
  }
  if (step.log !== undefined) {
    if (jsonMode) process.stderr.write(`${step.log}\n`);
    else api.log(step.log);
    return { text: step.log };
  }
  throw new FlowError("unsupported step");
}

function stepExitCode(err: unknown): number {
  if (err instanceof AssertionError) return 5;
  if (err instanceof BridgeError) return /timed? ?out|abort/i.test(err.message) ? 4 : 3;
  if (err instanceof ApiError && err.code === "timeout") return 4;
  return 1;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Runs a JSON flow (docs/PROTOCOL.md §7). Returns the process exit code:
 * 0 ok, 1 device/op error, 2 invalid flow, 4 timeout, 5 assertion failed.
 */
export async function runFlow(client: BridgeClient, file: string, opts: FlowOptions = {}): Promise<number> {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (err) {
    process.stderr.write(`ax flow: cannot read ${file}: ${errorText(err)}\n`);
    return 1;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    process.stderr.write(`ax flow: invalid JSON in ${file}: ${errorText(err)}\n`);
    return 2;
  }

  let flow: Flow;
  try {
    const root = parseObject(parsed, `${file}: flow`);
    const vars = collectVars(root, opts.vars ?? {});
    flow = validateFlow(substitute(root, vars), file);
  } catch (err) {
    process.stderr.write(`ax flow: ${errorText(err)}\n`);
    return 2;
  }

  const api = createApi(client);
  let exitCode = 0;

  for (let i = 0; i < flow.steps.length; i++) {
    const step = flow.steps[i];
    const index = i + 1;
    const label = step.id ?? actionKey(step);
    const started = Date.now();
    try {
      const value = await executeStep(client, api, step, opts.json === true);
      const ms = Date.now() - started;
      if (opts.json) {
        const record: Record<string, unknown> = { index, step: label, ok: true, ms };
        if (value !== undefined) record.value = value;
        process.stdout.write(`${JSON.stringify(record)}\n`);
      } else {
        process.stderr.write(`step ${index} ${label}: ok (${ms}ms)\n`);
      }
    } catch (err) {
      const ms = Date.now() - started;
      const message = errorText(err);
      if (opts.json) {
        process.stdout.write(`${JSON.stringify({ index, step: label, ok: false, ms, error: message })}\n`);
      } else {
        process.stderr.write(`step ${index} ${label}: fail (${ms}ms): ${message}\n`);
      }
      const code = stepExitCode(err);
      if (exitCode === 0) exitCode = code;
      if (step.onFail !== "continue") return exitCode;
    }
  }
  return exitCode;
}
