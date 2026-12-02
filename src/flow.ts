import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { BridgeClient } from "./client.ts";
import { BridgeError } from "./client.ts";
import {
  ApiError,
  createApi,
  dumpTree,
  expectOf,
  locateByKey,
  NodeHandle,
  POLL_MS,
  selectorBuilder,
  sleep,
  WaitTimeoutError,
  type Api,
} from "./api.ts";
import { HudSession, OpError, act } from "./ops.ts";
import { exitCodeFor } from "./schema.ts";
import { AxSelect } from "./select.ts";
import {
  AmbiguousError,
  ExhaustedError,
  Journal,
  RecoveryTimeoutError,
  candidateViews,
  captureFailureShot,
  nodeInScope,
  observedOf,
  safeTree,
  resolveCandidates,
  runWithRecovery,
  type BudgetState,
  type PermissionGrant,
} from "./recover.ts";
import type {
  ActVerify,
  Condition,
  Flow,
  FlowGuard,
  FlowStep,
  FlowVarField,
  KeyName,
  Selector,
} from "./types.ts";

export interface FlowOptions {
  json?: boolean;
  vars?: Record<string, string>;
  /** Where flow `log` steps write; the CLI/MCP may route this away from stdout. */
  log?: (...args: unknown[]) => void;
  /** R1: JSONL attempt journal path. */
  journal?: string;
  /** R1: capture a PNG on a failed attempt. */
  shotOnFail?: boolean;
  /** R1: scope every target lookup and recovery scroll. */
  within?: Selector;
  /** Launch this package or label before the first step. */
  app?: string;
  /** Show the HUD and poll its abort flag while the flow runs. */
  hud?: boolean;
  /** Let the HUD session release the lock and clean up on SIGINT/SIGTERM. */
  hudSignals?: boolean;
  /** Set when the CLI also locked input (used by the signal cleanup). */
  lock?: boolean;
  /** Opt-in: tap allow controls on recognized system permission dialogs. */
  allowPermissions?: boolean;
  /** Whole-run deadline in ms (1..600000); undefined means unbounded. */
  timeoutMs?: number;
}

const STEP_KEYS = [
  "launch",
  "waitFor",
  "waitGone",
  "click",
  "type",
  "swipe",
  "key",
  "assert",
  "assertApp",
  "retry",
  "setVar",
  "screenshot",
  "sleep",
  "toast",
  "log",
] as const;

const GUARD_TIMEOUT_MS = 5000;
const GUARD_COOLDOWN_MS = 1000;
const VAR_FIELDS: readonly FlowVarField[] = ["text", "desc", "id", "cls"];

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

/** Stops a flow when the HUD abort flag is set during a wait. */
class FlowAbort extends Error {
  constructor() {
    super("aborted by user");
    this.name = "FlowAbort";
  }
}

/** Sleeps in short slices so a HUD abort stops a long `sleep` step. */
async function pause(ms: number, abort?: () => void): Promise<void> {
  const deadline = Date.now() + Math.max(0, ms);
  for (;;) {
    abort?.();
    const left = deadline - Date.now();
    if (left <= 0) return;
    await sleep(Math.min(250, left));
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

function validateStep(value: unknown, index: number, flowApp: string | undefined, nested = false): FlowStep {
  const raw = parseObject(value, `step ${index}`);
  const actionKeys = Object.keys(raw).filter(
    (key) => key !== "id" && key !== "onFail" && key !== "recover" && key !== "onAmbiguous",
  );
  if (actionKeys.length !== 1) {
    throw new FlowError(`step ${index} must contain exactly one action key (got: ${actionKeys.join(", ")})`);
  }
  const action = actionKeys[0];
  if (!(STEP_KEYS as readonly string[]).includes(action)) {
    throw new FlowError(`step ${index} has unknown action "${action}"`);
  }
  if (nested && action === "retry") {
    throw new FlowError(`step ${index}: nested retry is not allowed`);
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
  if (raw.onAmbiguous !== undefined) {
    if (raw.onAmbiguous !== "fail" && raw.onAmbiguous !== "first") {
      throw new FlowError(`step ${index}.onAmbiguous must be "fail" or "first"`);
    }
    step.onAmbiguous = raw.onAmbiguous;
  }
  if (raw.recover !== undefined) {
    if (nested) throw new FlowError(`step ${index}: recover is not supported inside retry groups`);
    if (typeof raw.recover === "boolean") {
      step.recover = raw.recover;
    } else {
      const body = parseObject(raw.recover, `step ${index}.recover`);
      const back = optionalBoolean(body.back, `step ${index}.recover.back`);
      const relaunch = optionalBoolean(body.relaunch, `step ${index}.recover.relaunch`);
      const max = optionalNumber(body.max, `step ${index}.recover.max`);
      if (max !== undefined && (!Number.isInteger(max) || max < 0 || max > 10)) {
        throw new FlowError(`step ${index}.recover.max must be an integer 0..10`);
      }
      step.recover = {
        ...(back === undefined ? {} : { back }),
        ...(relaunch === undefined ? {} : { relaunch }),
        ...(max === undefined ? {} : { max }),
      };
    }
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
    case "waitGone": {
      const body = parseObject(raw[key], `step ${index}.waitGone must be an object`);
      step.waitGone = {
        sel: requireSelector(body.sel, `step ${index}.waitGone.sel`),
        timeoutMs: optionalNumber(body.timeoutMs, `step ${index}.waitGone.timeoutMs`),
      };
      break;
    }
    case "click": {
      const body = parseObject(raw[key], `step ${index}.click must be an object`);
      const click: NonNullable<FlowStep["click"]> = {
        sel: requireSelector(body.sel, `step ${index}.click.sel`),
        long: optionalBoolean(body.long, `step ${index}.click.long`),
      };
      if (body.verifyGone !== undefined) {
        click.verifyGone = requireSelector(body.verifyGone, `step ${index}.click.verifyGone`);
      }
      if (body.verifyPkg !== undefined) {
        click.verifyPkg = requireString(body.verifyPkg, `step ${index}.click.verifyPkg`);
      }
      if (body.verifyText !== undefined) {
        click.verifyText = requireString(body.verifyText, `step ${index}.click.verifyText`);
      }
      if (body.timeoutMs !== undefined) {
        const timeoutMs = requireNumber(body.timeoutMs, `step ${index}.click.timeoutMs`);
        if (timeoutMs < 0) throw new FlowError(`step ${index}.click.timeoutMs must be non-negative`);
        click.timeoutMs = timeoutMs;
      }
      step.click = click;
      break;
    }
    case "type": {
      const body = parseObject(raw[key], `step ${index}.type must be an object`);
      const sel = body.sel === undefined ? undefined : requireSelector(body.sel, `step ${index}.type.sel`);
      if (sel !== undefined && sel.length === 0) {
        throw new FlowError(
          `step ${index}.type.sel must not be empty; omit sel to type into the focused input`,
        );
      }
      step.type = {
        sel,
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
      const hasSel = body.sel !== undefined;
      const pkg = optionalString(body.pkg, `step ${index}.assert.pkg`);
      if (!hasSel && pkg === undefined) {
        throw new FlowError(`step ${index}.assert needs "sel" or "pkg"`);
      }
      const exists = optionalBoolean(body.exists, `step ${index}.assert.exists`);
      const gone = optionalBoolean(body.gone, `step ${index}.assert.gone`);
      if (exists !== undefined && gone !== undefined) {
        throw new FlowError(`step ${index}.assert takes "exists" or "gone", not both`);
      }
      const assertion: NonNullable<FlowStep["assert"]> = {
        timeoutMs: optionalNumber(body.timeoutMs, `step ${index}.assert.timeoutMs`),
      };
      if (hasSel) assertion.sel = requireSelector(body.sel, `step ${index}.assert.sel`);
      if (exists !== undefined) assertion.exists = exists;
      if (gone !== undefined) assertion.gone = gone;
      if (pkg !== undefined) assertion.pkg = pkg;
      step.assert = assertion;
      break;
    }
    case "assertApp": {
      const body = parseObject(raw[key], `step ${index}.assertApp must be an object`);
      step.assertApp = { pkg: requireString(body.pkg, `step ${index}.assertApp.pkg`) };
      break;
    }
    case "retry": {
      const body = parseObject(raw[key], `step ${index}.retry must be an object`);
      const attempts = requireNumber(body.attempts, `step ${index}.retry.attempts`);
      if (!Number.isInteger(attempts) || attempts < 1 || attempts > 5) {
        throw new FlowError(`step ${index}.retry.attempts must be an integer 1..5`);
      }
      if (!Array.isArray(body.steps) || body.steps.length === 0) {
        throw new FlowError(`step ${index}.retry.steps must be a non-empty array`);
      }
      const steps = body.steps.map((nested) => validateStep(nested, index, flowApp, true));
      const delayMs = optionalNumber(body.delayMs, `step ${index}.retry.delayMs`);
      if (delayMs !== undefined && delayMs < 0) {
        throw new FlowError(`step ${index}.retry.delayMs must be non-negative`);
      }
      step.retry = { steps, attempts, delayMs };
      break;
    }
    case "setVar": {
      const body = parseObject(raw[key], `step ${index}.setVar must be an object`);
      const name = requireString(body.name, `step ${index}.setVar.name`);
      let value: string | undefined;
      if (body.value !== undefined) {
        if (typeof body.value !== "string") throw new FlowError(`step ${index}.setVar.value must be a string`);
        value = body.value;
      }
      const sel = body.sel === undefined ? undefined : requireSelector(body.sel, `step ${index}.setVar.sel`);
      if ((value === undefined) === (sel === undefined)) {
        throw new FlowError(`step ${index}.setVar needs exactly one of "value" or "sel"`);
      }
      const fieldRaw = optionalString(body.field, `step ${index}.setVar.field`);
      if (fieldRaw !== undefined && !VAR_FIELDS.includes(fieldRaw as FlowVarField)) {
        throw new FlowError(`step ${index}.setVar.field must be one of ${VAR_FIELDS.join(", ")}`);
      }
      if (fieldRaw !== undefined && sel === undefined) {
        throw new FlowError(`step ${index}.setVar.field is only valid with "sel"`);
      }
      const setVar: NonNullable<FlowStep["setVar"]> = { name };
      if (value !== undefined) setVar.value = value;
      if (sel !== undefined) setVar.sel = sel;
      if (fieldRaw !== undefined) setVar.field = fieldRaw as FlowVarField;
      step.setVar = setVar;
      break;
    }
    case "screenshot": {
      const body = parseObject(raw[key], `step ${index}.screenshot must be an object`);
      const path = optionalString(body.path, `step ${index}.screenshot.path`);
      const varName = optionalString(body.var, `step ${index}.screenshot.var`);
      if (path === undefined && varName === undefined) {
        throw new FlowError(`step ${index}.screenshot needs "path" or "var"`);
      }
      step.screenshot = { path, var: varName };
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

function validateGuards(value: unknown): FlowGuard[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new FlowError(`guards must be an array`);
  if (value.length > 8) throw new FlowError(`guards allows at most 8 entries`);
  return value.map((raw, i) => {
    const body = parseObject(raw, `guards[${i}]`);
    const action = requireString(body.action, `guards[${i}].action`);
    if (action !== "click" && action !== "back" && action !== "home") {
      throw new FlowError(`guards[${i}].action must be "click", "back" or "home"`);
    }
    const cooldownMs = optionalNumber(body.cooldownMs, `guards[${i}].cooldownMs`);
    if (cooldownMs !== undefined && cooldownMs < 0) {
      throw new FlowError(`guards[${i}].cooldownMs must be non-negative`);
    }
    return {
      sel: requireSelector(body.sel, `guards[${i}].sel`),
      action,
      ...(cooldownMs === undefined ? {} : { cooldownMs }),
    };
  });
}

function validateFlow(substituted: unknown, file: string): Flow {
  const root = parseObject(substituted, `${file}: flow`);
  const name = root.name === undefined ? "flow" : requireString(root.name, "name");
  const app = optionalString(root.app, "app");
  if (!Array.isArray(root.steps)) throw new FlowError(`${file}: steps must be an array`);
  const steps = root.steps.map((raw, i) => validateStep(raw, i + 1, app));
  if (steps.length === 0) throw new FlowError(`${file}: flow has no steps`);
  const guards = validateGuards(root.guards);
  const restart = optionalBoolean(root.restart, "restart");
  return { name, app, ...(restart === undefined ? {} : { restart }), steps, guards };
}

function actionKey(step: FlowStep): StepKey {
  for (const key of STEP_KEYS) {
    if (step[key] !== undefined) return key;
  }
  throw new FlowError("empty step");
}

async function scopedEntries(
  client: BridgeClient,
  sel: Selector,
  within: Selector,
): Promise<NodeHandle[]> {
  const tree = await dumpTree(client);
  if (AxSelect.first(tree.root, within) === null) {
    throw new ApiError(`within selector matched nothing: ${JSON.stringify(within)}`, "scope_not_found");
  }
  return AxSelect.find(tree.root, sel, { limit: 200 })
    .filter((entry) => nodeInScope(tree, entry.node, within))
    .map((entry) => new NodeHandle(client, tree, entry.node));
}

async function waitPresent(
  client: BridgeClient,
  sel: Selector,
  timeoutMs: number,
  abort?: () => void,
): Promise<NodeHandle> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  const builder = selectorBuilder(client, sel);
  for (;;) {
    abort?.();
    const found = await builder.findOne();
    if (found !== null) return found;
    const left = deadline - Date.now();
    if (left <= 0) throw new ApiError(`selector not found within ${timeoutMs}ms: ${JSON.stringify(sel)}`, "timeout");
    await pause(Math.min(POLL_MS, left), abort);
  }
}

async function waitScoped(
  client: BridgeClient,
  sel: Selector,
  within: Selector,
  timeoutMs: number,
  present: boolean,
  abort?: () => void,
): Promise<NodeHandle | null> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  for (;;) {
    abort?.();
    const entries = await scopedEntries(client, sel, within);
    const hit = entries[0] ?? null;
    if (present ? hit !== null : hit === null) return hit;
    const left = deadline - Date.now();
    if (left <= 0) {
      throw new ApiError(
        present
          ? `selector not found within ${timeoutMs}ms: ${JSON.stringify(sel)}`
          : `selector still present: ${JSON.stringify(sel)}`,
        "timeout",
      );
    }
    await pause(Math.min(POLL_MS, left), abort);
  }
}

async function waitAbsent(
  client: BridgeClient,
  sel: Selector,
  timeoutMs: number,
  abort?: () => void,
): Promise<void> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  const builder = selectorBuilder(client, sel);
  for (;;) {
    abort?.();
    if (!(await builder.findOne())) return;
    const left = deadline - Date.now();
    if (left <= 0) throw new AssertionError(`node still exists: ${JSON.stringify(sel)}`);
    await pause(Math.min(POLL_MS, left), abort);
  }
}

/**
 * Flow-level traps evaluated before every step. A guard that matches performs
 * its action once, then goes quiet for its cooldown. Guard failures are logged
 * and never fail the flow.
 */
class GuardRunner {
  private readonly lastRun: (number | undefined)[];

  constructor(
    private readonly client: BridgeClient,
    private readonly guards: FlowGuard[],
    private readonly within: Selector | undefined,
    private readonly deadline: number,
  ) {
    this.lastRun = guards.map(() => undefined);
  }

  private checkDeadline(): void {
    if (Date.now() >= this.deadline) throw new RecoveryTimeoutError("flow timed out during guard");
  }

  private callTimeout(): number {
    this.checkDeadline();
    return Math.max(1, Math.min(GUARD_TIMEOUT_MS, this.deadline - Date.now()));
  }

  private report(message: string): void {
    process.stderr.write(`${message}\n`);
  }

  async maybeRun(vars: Record<string, string>): Promise<void> {
    for (let i = 0; i < this.guards.length; i++) {
      this.checkDeadline();
      const guard = substitute(this.guards[i], vars) as FlowGuard;
      const cooldownMs = guard.cooldownMs ?? GUARD_COOLDOWN_MS;
      const now = Date.now();
      const last = this.lastRun[i];
      if (last !== undefined && now - last < cooldownMs) continue;

      let found: NodeHandle | null;
      try {
        if (this.within !== undefined) {
          const entries = await scopedEntries(this.client, guard.sel, this.within);
          found = entries[0] ?? null;
        } else {
          found = await selectorBuilder(this.client, guard.sel).findOne();
        }
      } catch (err) {
        if (err instanceof ApiError && err.code === "scope_not_found") throw err;
        this.report(`guard: ${guard.action} lookup failed: ${errorText(err)}`);
        continue;
      }
      this.checkDeadline();
      if (!found) continue;

      this.lastRun[i] = now;
      const label = found.text() || found.desc() || found.id() || JSON.stringify(guard.sel);
      try {
        if (guard.action === "click") {
          const res = await this.client.call(
            "click",
            { key: found.key(), expect: expectOf(found.node) },
            this.callTimeout(),
          );
          if (!res.ok) throw new ApiError(res.error ?? "click failed", res.code ?? "device_error");
        } else {
          const res = await this.client.call("key", { name: guard.action }, this.callTimeout());
          if (!res.ok) throw new ApiError(res.error ?? "key failed", res.code ?? "device_error");
        }
        this.report(`guard: ${guard.action} ${label}`);
      } catch (err) {
        this.report(`guard: ${guard.action} ${label} failed: ${errorText(err)}`);
      }
    }
  }
}

async function resolveNode(
  client: BridgeClient,
  sel: Selector,
  action: "click" | "long" | "type" | "wait",
  onAmbiguous: "fail" | "first" | undefined,
  within: Selector | undefined,
): Promise<NodeHandle> {
  const tree = await dumpTree(client);
  const outcome = resolveCandidates(tree, {
    selector: sel,
    action,
    first: onAmbiguous === "first",
    ...(within === undefined ? {} : { within }),
  });
  if (outcome.scopeMissing) throw new ApiError(`within selector matched nothing: ${JSON.stringify(within ?? [])}`, "scope_not_found");
  if (outcome.candidate) {
    if (outcome.ambiguous) process.stderr.write("ambiguous target: acting on the top candidate\n");
    return new NodeHandle(client, tree, outcome.candidate.node);
  }
  if (outcome.ambiguous) throw new AmbiguousError(candidateViews(outcome.candidates, 3, tree), outcome.observed);
  throw new ApiError(`no node matched ${JSON.stringify(sel)}`, "not_found");
}

async function locateTypingTarget(
  client: BridgeClient,
  step: NonNullable<FlowStep["type"]>,
  onAmbiguous: "fail" | "first" | undefined,
  within: Selector | undefined,
): Promise<NodeHandle | null> {
  if (step.sel !== undefined && step.sel.length > 0) {
    return resolveNode(client, step.sel, "type", onAmbiguous, within);
  }
  if (step.key) {
    const tree = await dumpTree(client);
    const node = locateByKey(tree.root, step.key);
    if (!node) throw new ApiError(`no node at key ${step.key}`, "not_found");
    return new NodeHandle(client, tree, node);
  }
  return null;
}

async function executeStep(
  client: BridgeClient,
  api: Api,
  step: FlowStep,
  jsonMode: boolean,
  vars: Record<string, string>,
  guards: GuardRunner | null,
  within?: Selector,
  abort?: () => void,
): Promise<unknown> {
  abort?.();
  if (guards) {
    await guards.maybeRun(vars);
    abort?.();
  }

  // Retry groups must not be substituted up front: nested steps read live vars,
  // so a setVar inside the group is visible to later steps of the same attempt.
  if (step.retry) {
    const { steps, attempts, delayMs = 0 } = step.retry;
    let lastError: unknown = new FlowError("retry: no attempts");
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        for (const nested of steps) {
          await executeStep(client, api, nested, jsonMode, vars, guards, within, abort);
        }
        return { attempts: attempt };
      } catch (err) {
        lastError = err;
        if (attempt < attempts && delayMs > 0) await pause(delayMs, abort);
      }
    }
    throw lastError;
  }
  const resolved = substitute(step, vars) as FlowStep;
  if (resolved.launch) {
    abort?.();
    await api.launch(resolved.launch.app, resolved.launch.timeoutMs);
    abort?.();
    return { pkg: resolved.launch.app };
  }
  if (resolved.waitFor) {
    const timeoutMs = resolved.waitFor.timeoutMs ?? 10000;
    if (within !== undefined) {
      const found = await waitScoped(client, resolved.waitFor.sel, within, timeoutMs, true, abort);
      if (!found) throw new WaitTimeoutError(resolved.waitFor.sel, timeoutMs);
      return { key: found.key(), text: found.text() };
    }
    const found = await waitPresent(client, resolved.waitFor.sel, timeoutMs, abort);
    return { key: found.key(), text: found.text() };
  }
  if (resolved.waitGone) {
    const { sel, timeoutMs = 5000 } = resolved.waitGone;
    if (within !== undefined) {
      await waitScoped(client, sel, within, timeoutMs, false, abort);
      return { gone: true };
    }
    const deadline = Date.now() + Math.max(0, timeoutMs);
    const builder = selectorBuilder(client, sel);
    for (;;) {
      abort?.();
      if (!(await builder.findOne())) return { gone: true };
      const left = deadline - Date.now();
      if (left <= 0) throw new ApiError(`selector still present: ${JSON.stringify(sel)}`, "timeout");
      await pause(Math.min(POLL_MS, left), abort);
    }
  }
  if (resolved.click) {
    const click = resolved.click;
    const verifyRequested =
      click.verifyGone !== undefined || click.verifyPkg !== undefined || click.verifyText !== undefined;
    const found = await resolveNode(
      client,
      click.sel,
      click.long === true ? "long" : "click",
      step.onAmbiguous,
      within,
    );
    if (!verifyRequested) {
      const clicked = await found.click(click.long === true);
      return { key: clicked.key, text: clicked.text, byCoord: clicked.byCoord };
    }
    // The bridge caps verification near 55 s; clamp so callers can pass big numbers.
    const verifyTimeout = Math.min(Math.max(click.timeoutMs ?? 3000, 0), 55000);
    const verify: ActVerify = { timeoutMs: verifyTimeout };
    if (click.verifyGone) {
      const goneNode =
        within !== undefined
          ? (await scopedEntries(client, click.verifyGone, within))[0] ?? null
          : await selectorBuilder(client, click.verifyGone).findOne();
      if (goneNode) verify.goneKey = goneNode.key();
    }
    const scopedText = within !== undefined && click.verifyText !== undefined;
    if (click.verifyText !== undefined && !scopedText) verify.appearText = click.verifyText;
    if (click.verifyPkg !== undefined) verify.pkg = click.verifyPkg;
    if (scopedText && click.verifyGone === undefined && click.verifyPkg === undefined) {
      const clicked = await found.click(click.long === true);
      try {
        await waitScoped(
          client,
          [
            { textContains: click.verifyText },
            { descContains: click.verifyText },
            { idContains: click.verifyText },
            { clsContains: click.verifyText },
          ],
          within,
          verifyTimeout,
          true,
          abort,
        );
      } catch (err) {
        if (err instanceof ApiError && err.code === "timeout") throw new AssertionError("verification failed");
        throw err;
      }
      return { key: clicked.key, text: clicked.text, byCoord: clicked.byCoord, verified: true };
    }
    const result = await act(client, {
      action: click.long === true ? "longClick" : "click",
      key: found.key(),
      expect: expectOf(found.node),
      verify,
    });
    abort?.();
    if (!result.verified) throw new AssertionError("verification failed");
    if (scopedText) {
      try {
        await waitScoped(
          client,
          [
            { textContains: click.verifyText },
            { descContains: click.verifyText },
            { idContains: click.verifyText },
            { clsContains: click.verifyText },
          ],
          within,
          verifyTimeout,
          true,
          abort,
        );
      } catch (err) {
        if (err instanceof ApiError && err.code === "timeout") throw new AssertionError("verification failed");
        throw err;
      }
    }
    return {
      key: result.acted.key,
      text: result.acted.text,
      byCoord: result.acted.byCoord,
      verified: true,
    };
  }
  if (resolved.type) {
    const found = await locateTypingTarget(client, resolved.type, step.onAmbiguous, within);
    if (found) {
      await found.setText(resolved.type.text, resolved.type.clear === true);
      return { key: found.key(), text: resolved.type.text };
    }
    const res = await client.call("setText", { text: resolved.type.text, clear: resolved.type.clear });
    if (!res.ok) throw new ApiError(res.error ?? "setText failed", res.code ?? "device_error");
    return { text: resolved.type.text };
  }
  if (resolved.swipe) {
    await api.swipe(resolved.swipe.x1, resolved.swipe.y1, resolved.swipe.x2, resolved.swipe.y2, resolved.swipe.ms);
    return undefined;
  }
  if (resolved.key) {
    await api.key(resolved.key.name);
    return { name: resolved.key.name };
  }
  if (resolved.assertApp) {
    const current = await api.currentPackage();
    if (current !== resolved.assertApp.pkg) {
      throw new AssertionError(`app is ${current}, expected ${resolved.assertApp.pkg}`);
    }
    return { pkg: current };
  }
  if (resolved.assert) {
    const assertion = resolved.assert;
    const timeoutMs = assertion.timeoutMs ?? 5000;
    if (assertion.pkg !== undefined) {
      const current = await api.currentPackage();
      if (current !== assertion.pkg) throw new AssertionError(`app is ${current}, expected ${assertion.pkg}`);
    }
    if (assertion.sel !== undefined) {
      const absent = assertion.gone === true || (assertion.gone === undefined && assertion.exists === false);
      if (absent) {
        if (within !== undefined) {
          try {
            await waitScoped(client, assertion.sel, within, timeoutMs, false, abort);
          } catch (err) {
            if (err instanceof ApiError && err.code === "timeout") {
              throw new AssertionError(`expected node still present: ${JSON.stringify(assertion.sel)}`);
            }
            throw err;
          }
        } else await waitAbsent(client, assertion.sel, timeoutMs, abort);
      } else {
        try {
          if (within !== undefined) await waitScoped(client, assertion.sel, within, timeoutMs, true, abort);
          else await waitPresent(client, assertion.sel, timeoutMs, abort);
        } catch (err) {
          if (err instanceof WaitTimeoutError || (err instanceof ApiError && err.code === "timeout")) {
            throw new AssertionError(`expected node missing: ${JSON.stringify(assertion.sel)}`);
          }
          throw err;
        }
      }
    }
    return {
      ...(assertion.sel === undefined ? {} : { exists: assertion.gone !== true && assertion.exists !== false }),
      ...(assertion.pkg === undefined ? {} : { pkg: assertion.pkg }),
    };
  }
  if (resolved.setVar) {
    const setVar = resolved.setVar;
    if (setVar.value !== undefined) {
      vars[setVar.name] = setVar.value;
      return { name: setVar.name, value: setVar.value };
    }
    const sel = setVar.sel as Selector;
    const found = await resolveNode(client, sel, "wait", step.onAmbiguous, within);
    const field: FlowVarField = setVar.field ?? "text";
    const value =
      field === "text" ? found.text() : field === "desc" ? found.desc() : field === "id" ? found.id() : found.cls();
    vars[setVar.name] = value;
    return { name: setVar.name, value };
  }
  if (resolved.screenshot) {
    const path = resolved.screenshot.path ?? `axshot-${Date.now()}.png`;
    const shot = await api.screenshot();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, Buffer.from(shot.png, "base64"));
    if (resolved.screenshot.var !== undefined) vars[resolved.screenshot.var] = path;
    return { path, width: shot.width, height: shot.height };
  }
  if (resolved.sleep !== undefined) {
    await pause(resolved.sleep, abort);
    return undefined;
  }
  if (resolved.toast !== undefined) {
    api.toast(resolved.toast);
    return undefined;
  }
  if (resolved.log !== undefined) {
    if (jsonMode) process.stderr.write(`${resolved.log}\n`);
    else api.log(resolved.log);
    return { text: resolved.log };
  }
  throw new FlowError("unsupported step");
}

function stepSelector(step: FlowStep): Selector | undefined {
  return step.click?.sel ?? step.type?.sel ?? step.waitFor?.sel ?? step.waitGone?.sel ?? step.setVar?.sel;
}

function stepTarget(step: FlowStep): string | undefined {
  const sel = stepSelector(step);
  if (sel !== undefined) return JSON.stringify(sel);
  if (step.launch) return step.launch.app;
  if (step.type?.key) return step.type.key;
  if (step.assertApp) return step.assertApp.pkg;
  return step.id ?? actionKey(step);
}

function stepExitCode(err: unknown): number {
  if (err instanceof AmbiguousError || err instanceof ExhaustedError) return 1;
  if (err instanceof RecoveryTimeoutError) return 4;
  if (err instanceof AssertionError) return 5;
  if (err instanceof BridgeError || err instanceof OpError || err instanceof ApiError) {
    return exitCodeFor(err.code, err.message);
  }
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
  let vars: Record<string, string> = {};
  try {
    const root = parseObject(parsed, `${file}: flow`);
    vars = collectVars(root, opts.vars ?? {});
    flow = validateFlow(root, file);
  } catch (err) {
    process.stderr.write(`ax flow: ${errorText(err)}\n`);
    return 2;
  }

  const timeoutMs = opts.timeoutMs;
  if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000)) {
    process.stderr.write("ax flow: timeoutMs must be an integer in 1..600000\n");
    return 2;
  }
  const deadline = timeoutMs === undefined ? Number.POSITIVE_INFINITY : Date.now() + timeoutMs;

  const api = createApi(client, opts.log === undefined ? {} : { log: opts.log });
  const guards =
    flow.guards && flow.guards.length > 0
      ? new GuardRunner(client, flow.guards, opts.within, deadline)
      : null;
  const journal = new Journal(opts.journal);
  const within = opts.within;
  const budgetState: BudgetState = { scrolls: 0, backs: 0, relaunches: 0, grants: [] as PermissionGrant[] };
  let grantCursor = 0;
  /** Surfaces every permission grant once, as a `permission:` warning. */
  const recordGrants = (): string[] => {
    const lines: string[] = [];
    const grants = budgetState.grants ?? [];
    while (grantCursor < grants.length) {
      const grant = grants[grantCursor++];
      lines.push(`permission: granted ${grant.pkg} ${JSON.stringify(grant.label)}`);
    }
    return lines;
  };
  const completed: FlowStep[] = [];
  let exitCode = 0;
  const hud = opts.hud === true
    ? new HudSession(client, { lock: opts.lock === true, signals: opts.hudSignals === true })
    : null;
  const abortedResult = (warnings: string[] = []): number => {
    process.stderr.write("aborted by user\n");
    for (const warning of warnings) process.stderr.write(`  warning: ${warning}\n`);
    if (opts.json === true) {
      process.stdout.write(
        JSON.stringify({
          ok: false,
          code: "aborted",
          ...(warnings.length > 0 ? { warnings } : {}),
        }) + "\n",
      );
    }
    return 1;
  };
  const timeoutResult = (): number => {
    const message = `flow timed out after ${timeoutMs ?? 0}ms`;
    process.stderr.write(`timeout: ${message}\n`);
    if (opts.json === true) {
      process.stdout.write(JSON.stringify({ ok: false, code: "timeout", error: message }) + "\n");
    }
    return 4;
  };
  const checkDeadline = (): void => {
    if (Date.now() >= deadline) throw new RecoveryTimeoutError(`flow timed out after ${timeoutMs ?? 0}ms`);
  };
  const launchTimeout = (): number | undefined => {
    if (timeoutMs === undefined) return undefined;
    checkDeadline();
    return Math.max(1, Math.min(58_000, deadline - Date.now()));
  };
  const checkAborted = (): void => {
    checkDeadline();
    if (hud !== null && hud.isAborted()) throw new FlowAbort();
  };
  const checkAbortAsync = async (): Promise<void> => {
    checkDeadline();
    if (hud !== null && (hud.isAborted() || (await hud.check()))) throw new FlowAbort();
  };

  const replay = async (): Promise<void> => {
    checkAborted();
    const candidates = [flow.app, ...completed.map((entry) => entry.launch?.app)];
    const app = candidates.find((value): value is string => typeof value === "string" && value !== "");
    if (!app) throw new FlowError("relaunch needs a flow-level app or a launch step");
    await api.launch(app, launchTimeout());
    checkDeadline();
    for (const entry of completed) {
      const key = actionKey(entry);
      if (key === "log" || key === "screenshot" || key === "sleep" || key === "toast" || key === "assert" || key === "assertApp") {
        continue;
      }
      await executeStep(client, api, entry, opts.json === true, vars, guards, within, checkAborted);
    }
  };

  try {
    if (Date.now() >= deadline) return timeoutResult();
    if (opts.app !== undefined) {
      await api.launch(opts.app, launchTimeout());
    }
    if (hud !== null) {
      await hud.start(opts.app === undefined ? "flow" : `app: ${opts.app}`);
    }
    for (let i = 0; i < flow.steps.length; i++) {
      const step = flow.steps[i];
      const index = i + 1;
      const label = step.id ?? actionKey(step);
      if (hud !== null) {
        if (hud.isAborted() || (await hud.check())) return abortedResult(recordGrants());
        await hud.update(`step ${index}/${flow.steps.length}: ${label}`);
      }
      const started = Date.now();
      const attempt = (): Promise<unknown> =>
        executeStep(client, api, step, opts.json === true, vars, guards, within, checkAborted);
      try {
        let value: unknown;
        let attempts = 1;
        let recovered = false;
        if (step.recover === false) {
          value = await attempt();
          const tree = await dumpTree(client);
          journal.record({
            step: index,
            action: actionKey(step),
            target: stepTarget(step),
            attempt: 1,
            strategy: "direct",
            tree,
            ok: true,
            ms: Date.now() - started,
          });
        } else {
          const recover = typeof step.recover === "object" ? step.recover : {};
          const outcome = await runWithRecovery({
            client,
            journal,
            step: index,
            action: actionKey(step),
            target: stepTarget(step),
            selector: stepSelector(step),
            budgets: {
              deadline,
              maxRecover: recover.max ?? 2,
              maxScroll: 5,
              maxBack: 2,
              maxRelaunch: 1,
              allowBack: recover.back !== false,
              allowDismiss: true,
              allowPermissions: opts.allowPermissions === true,
              allowRelaunch: flow.restart === true || recover.relaunch === true,
              ...(within === undefined ? {} : { within }),
              checkAbort: checkAbortAsync,
              state: budgetState,
            },
            attempt,
            relaunch: replay,
            shotOnFail: opts.shotOnFail === true,
          });
          value = outcome.value;
          attempts = outcome.attempts;
          recovered = outcome.recovered;
        }
        const grantWarnings = recordGrants();
        const ms = Date.now() - started;
        if (opts.json) {
          const record: Record<string, unknown> = { index, step: label, ok: true, ms };
          if (value !== undefined) record.value = value;
          if (grantWarnings.length > 0) record.warnings = grantWarnings;
          if (attempts > 1) {
            record.attempts = attempts;
            record.recovered = recovered;
          }
          process.stdout.write(`${JSON.stringify(record)}\n`);
        } else {
          const extra = attempts > 1 ? `, recovered after ${attempts} attempts` : "";
          process.stderr.write(`step ${index} ${label}: ok (${ms}ms${extra})\n`);
          for (const warning of grantWarnings) process.stderr.write(`  warning: ${warning}\n`);
        }
        completed.push(step);
      } catch (err) {
        const grantWarnings = recordGrants();
        if (err instanceof FlowAbort) return abortedResult(grantWarnings);
        if (hud !== null && (hud.isAborted() || (await hud.check()))) return abortedResult(grantWarnings);
        const ms = Date.now() - started;
        const message = errorText(err);
        if (opts.json) {
          const record: Record<string, unknown> = { index, step: label, ok: false, ms, error: message };
          if (grantWarnings.length > 0) record.warnings = grantWarnings;
          if (err instanceof AmbiguousError) {
            record.code = "ambiguous";
            record.candidates = err.candidates;
            record.observed = err.observed;
            record.untrusted = { provenance: "device-ui", fields: ["candidates", "observed"] };
          } else if (err instanceof ExhaustedError) {
            record.code = "exhausted";
            record.attempts = err.attempts;
            record.observed = err.observed;
          } else if (err instanceof Error && "code" in err && typeof err.code === "string") {
            record.code = err.code;
          }
          process.stdout.write(`${JSON.stringify(record)}\n`);
        } else {
          process.stderr.write(`step ${index} ${label}: fail (${ms}ms): ${message}\n`);
          for (const warning of grantWarnings) process.stderr.write(`  warning: ${warning}\n`);
        }
        if (opts.journal !== undefined && step.recover === false) {
          const tree = await safeTree(client);
          if (tree) {
            const code =
              err instanceof Error && "code" in err && typeof err.code === "string" ? err.code : "error";
            const attempt = journal.record({
              step: index,
              action: actionKey(step),
              target: stepTarget(step),
              attempt: 1,
              strategy: "direct",
              selector: stepSelector(step),
              tree,
              ok: false,
              code,
              ms,
              ...(err instanceof AmbiguousError ? { candidates: err.candidates } : {}),
            });
            const png = opts.shotOnFail === true ? await captureFailureShot(client) : undefined;
            journal.annotate(attempt, observedOf(tree), png);
          }
        }
        const code = stepExitCode(err);
        if (exitCode === 0) exitCode = code;
        if (step.onFail !== "continue") return exitCode;
      }
    }
    if (hud !== null && (hud.isAborted() || (await hud.check()))) return abortedResult(recordGrants());
    if (Date.now() >= deadline && exitCode === 0) return timeoutResult();
    return exitCode;
  } finally {
    await hud?.end();
  }
}
