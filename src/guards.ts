// Shared guard machinery: schema checks, one runner for both engines, and the
// retry classifier that keeps aborts, assertions, and ambiguous targets final.
import type { BridgeClient } from "./client.ts";
import { ApiError, NodeHandle, dumpTree, expectOf, selectorBuilder } from "./api.ts";
import { OpError } from "./ops.ts";
import { AxSelect } from "./select.ts";
import { AmbiguousError, ExhaustedError, RecoveryTimeoutError, nodeInScope } from "./recover.ts";
import type { FlowGuard, Selector, TreeInfo, UiNode } from "./types.ts";

export const GUARD_TIMEOUT_MS = 5000;

/** Replaces `${name}` references from `vars`, recursively. */
export function substitute(value: unknown, vars: Record<string, string>): unknown {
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

/**
 * Validates a raw guard list. `fail` supplies the caller's error type and
 * `assertSelector` its deeper selector validation, when it has one.
 */
export function validateGuards(
  value: unknown,
  fail: (message: string) => Error,
  assertSelector?: (sel: Selector, label: string) => void,
): FlowGuard[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw fail("guards must be an array");
  if (value.length > 8) throw fail("guards allows at most 8 entries");
  return value.map((raw, i) => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw fail(`guards[${i}] must be an object`);
    }
    const body = raw as Record<string, unknown>;
    const action = body.action;
    if (action !== "click" && action !== "back" && action !== "home") {
      throw fail(`guards[${i}].action must be "click", "back" or "home"`);
    }
    const { cooldownMs } = body;
    if (cooldownMs !== undefined && (typeof cooldownMs !== "number" || !Number.isFinite(cooldownMs) || cooldownMs < 0)) {
      throw fail(`guards[${i}].cooldownMs must be a non-negative number`);
    }
    const sel = body.sel;
    if (!Array.isArray(sel) || sel.length === 0) throw fail(`guards[${i}].sel must be a non-empty selector`);
    assertSelector?.(sel as Selector, `guards[${i}].sel`);
    return {
      sel: sel as Selector,
      action,
      ...(cooldownMs === undefined ? {} : { cooldownMs: cooldownMs as number }),
    };
  });
}

/** Same-scope lookup: dumps once, fails fast when `within` matches nothing. */
export async function scopedEntries(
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

export interface GuardActInfo {
  action: "guard";
  target: string;
  node: UiNode;
  selector: Selector;
}

export interface GuardRunnerOptions {
  client: BridgeClient;
  guards: FlowGuard[];
  /** "tree" dumps once per pass and matches locally; "server" looks each guard up live. */
  lookup?: "tree" | "server";
  within?: Selector;
  /** Live flow vars; substituted per guard. */
  vars?: Record<string, string>;
  /** Whole-run deadline in ms. */
  deadline?: number;
  /** Fallback when a guard has no cooldownMs. */
  cooldownMs?: number;
  /** Cap for a single guard action. */
  actionTimeoutMs?: number;
  countAction?: () => void;
  beforeAct?: (info: GuardActInfo) => void;
  /** Checked after every guard action; true ends the pass early. */
  until?: () => Promise<boolean>;
  click?: (node: NodeHandle, guard: FlowGuard) => Promise<void>;
  key?: (name: "back" | "home", timeoutMs: number) => Promise<void>;
  /** Successful guard actions. */
  log?: (message: string) => void;
  /** Guard lookup or action failures that did not stop the run. */
  warn?: (message: string) => void;
  /** Format a label for log lines; defaults to a quoted JSON string. */
  label?: (label: string) => string;
  /** Action errors matching this are rethrown instead of downgraded to warnings. */
  fatal?: (err: unknown) => boolean;
}

/**
 * Guard traps evaluated before every step/segment. A matching guard acts once
 * per cooldown; failures are warnings, except scoped-lookup misses and
 * `fatal` errors. `run` returns true when `until` is satisfied.
 */
export class GuardRunner {
  private readonly lastRun: (number | undefined)[];
  private readonly lookup: "tree" | "server";
  private readonly deadline: number;

  constructor(private readonly opts: GuardRunnerOptions) {
    this.lastRun = opts.guards.map(() => undefined);
    this.lookup = opts.lookup ?? "tree";
    this.deadline = opts.deadline ?? Number.POSITIVE_INFINITY;
  }

  private checkDeadline(): void {
    if (Date.now() >= this.deadline) throw new RecoveryTimeoutError("timed out during guard");
  }

  private actionTimeout(): number {
    this.checkDeadline();
    const cap = this.opts.actionTimeoutMs ?? GUARD_TIMEOUT_MS;
    return Math.max(1, Math.min(cap, this.deadline - Date.now()));
  }

  private formatLabel(label: string): string {
    return this.opts.label ? this.opts.label(label) : JSON.stringify(label);
  }

  private localMatch(tree: TreeInfo, guard: FlowGuard): NodeHandle | null {
    const within = this.opts.within;
    const entries = AxSelect.find(tree.root, guard.sel, { limit: 200 });
    const entry = within === undefined ? entries[0] : entries.find((hit) => nodeInScope(tree, hit.node, within));
    return entry === undefined ? null : new NodeHandle(this.opts.client, tree, entry.node);
  }

  private async serverMatch(guard: FlowGuard): Promise<NodeHandle | null> {
    if (this.opts.within !== undefined) {
      return (await scopedEntries(this.opts.client, guard.sel, this.opts.within))[0] ?? null;
    }
    return selectorBuilder(this.opts.client, guard.sel).findOne();
  }

  private async act(guard: FlowGuard, node: NodeHandle): Promise<void> {
    if (guard.action === "click") {
      if (this.opts.click) return this.opts.click(node, guard);
      const res = await this.opts.client.call(
        "click",
        { key: node.key(), expect: expectOf(node.node) },
        this.actionTimeout(),
      );
      if (!res.ok) throw new ApiError(res.error ?? "click failed", res.code ?? "device_error");
      return;
    }
    if (this.opts.key) return this.opts.key(guard.action, this.actionTimeout());
    const res = await this.opts.client.call("key", { name: guard.action }, this.actionTimeout());
    if (!res.ok) throw new ApiError(res.error ?? "key failed", res.code ?? "device_error");
  }

  async run(): Promise<boolean> {
    const { guards, vars = {}, cooldownMs = 1000, fatal } = this.opts;
    // Per-pass cache: every run() starts fresh, and a fired guard invalidates it.
    let tree: TreeInfo | undefined;
    for (let i = 0; i < guards.length; i++) {
      this.checkDeadline();
      const guard = substitute(guards[i], vars) as FlowGuard;
      const now = Date.now();
      const last = this.lastRun[i];
      if (last !== undefined && now - last < (guard.cooldownMs ?? cooldownMs)) continue;

      let found: NodeHandle | null;
      try {
        if (this.lookup === "tree") {
          tree ??= await dumpTree(this.opts.client);
          found = this.localMatch(tree, guard);
        } else {
          found = await this.serverMatch(guard);
        }
      } catch (err) {
        if (err instanceof ApiError && err.code === "scope_not_found") throw err;
        if (this.lookup === "tree" || (fatal?.(err) ?? false)) throw err;
        this.opts.warn?.(`guard: ${guard.action} lookup failed: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      this.checkDeadline();
      if (!found) continue;

      this.lastRun[i] = now;
      const raw = found.text() || found.desc() || found.id() || JSON.stringify(guard.sel);
      const label = this.formatLabel(raw);
      this.opts.countAction?.();
      if (guard.action === "click") {
        this.opts.beforeAct?.({ action: "guard", target: raw, node: found.node, selector: guard.sel });
      }
      try {
        await this.act(guard, found);
        this.opts.log?.(`guard: ${guard.action} ${label}`);
      } catch (err) {
        if (fatal?.(err) ?? false) throw err;
        this.opts.warn?.(`guard: ${guard.action} ${label} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      // A guard changed the screen: the next guard needs a fresh tree.
      tree = undefined;
      if (this.opts.until !== undefined && (await this.opts.until())) return true;
    }
    return false;
  }
}

const FINAL_CODES: Record<string, true> = {
  aborted: true,
  budget: true,
  loop_detected: true,
  confirmation_required: true,
  scope_not_found: true,
  landed_other_pkg: true,
};

/**
 * True when an attempt may be retried. Aborts, budget/loop stops, assertions,
 * ambiguous targets, and confirmation prompts are final.
 */
export function isRecoverableAttemptError(err: unknown): boolean {
  if (err instanceof AmbiguousError) return false;
  if (err instanceof RecoveryTimeoutError) return false;
  if (err instanceof Error && (err.name === "FlowAbort" || err.name === "AssertionError")) return false;
  const code = err instanceof Error && "code" in err && typeof err.code === "string" ? err.code : undefined;
  if (code !== undefined && FINAL_CODES[code] === true) return false;
  if (err instanceof OpError) return code !== "timeout";
  if (err instanceof ApiError) return true;
  if (err instanceof ExhaustedError) return true;
  // A DoAbort without a final code is an ordinary failed attempt worth retrying.
  return err instanceof Error && err.name === "DoAbort";
}
