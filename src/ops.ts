// Reusable device operations shared by the CLI and the MCP server.
// Functions here return data; they never print. Human/JSON rendering is the
// caller's job so `--json` stays pure.
import { BridgeClient } from "./client.ts";
import { AxSelect, treeFromValue } from "./select.ts";
import { isCrawlerUnsafeLabel } from "./safety.ts";
import type {
  ActArgs,
  ActResult,
  AppInfo,
  BatchArgs,
  BatchResult,
  BatchStepResult,
  Bounds,
  Clicked,
  Expect,
  IdleResult,
  KeyName,
  LockArgs,
  LockState,
  ScrollDirection,
  ScrollUntilArgs,
  ScrollUntilNode,
  ScrollUntilResult,
  Selector,
  TreeArgs,
  TreeInfo,
  UiNode,
  WindowInfo,
  WindowsResult,
} from "./types.ts";

export class OpError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "OpError";
  }
}

export function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

export function checkResult(res: { ok: boolean; code?: string; error?: string }): void {
  if (!res.ok) throw new OpError(res.code ?? "device_error", res.error ?? "operation failed");
}

/** Sends the `disable` op (protocol v3.1); maps an old bridge's "unknown op". */
export async function disableBridge(client: BridgeClient): Promise<void> {
  const res = await client.call("disable", {}, 5000);
  checkV3Result(res, "disable");
}

export interface LockOptions {
  /** Omitted asks the bridge for the current state without changing it. */
  on?: boolean;
  message?: string;
  timeoutMs?: number;
}

function lockStateFromValue(value: unknown): LockState {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new OpError("bad_response", "lock op returned no value");
  }
  const rec = value as Record<string, unknown>;
  if (typeof rec.locked !== "boolean") {
    throw new OpError("bad_response", "lock op returned no locked flag");
  }
  const overlay = rec.overlay;
  if (overlay !== null && overlay !== "accessibility" && overlay !== "application") {
    throw new OpError("bad_response", "lock op returned an unknown overlay type");
  }
  const state: LockState = { locked: rec.locked, overlay };
  if (typeof rec.expiresAt === "number" && Number.isFinite(rec.expiresAt)) {
    state.expiresAt = rec.expiresAt;
  } else if (rec.locked) {
    throw new OpError("bad_response", "locked input has no expiry");
  }
  if (rec.locked && state.overlay === null) {
    throw new OpError("bad_response", "locked input has no overlay type");
  }
  return state;
}

/** Locks or unlocks input, or reports the current state when `on` is omitted. */
export async function inputLock(client: BridgeClient, opts: LockOptions = {}): Promise<LockState> {
  const args: LockArgs = {};
  if (opts.on !== undefined) args.on = opts.on;
  if (opts.message !== undefined) args.message = opts.message;
  if (opts.timeoutMs !== undefined) {
    if (!Number.isInteger(opts.timeoutMs) || opts.timeoutMs < 1 || opts.timeoutMs > 600_000) {
      throw new OpError("bad_request", "timeoutMs must be an integer in 1..600000");
    }
    args.timeoutMs = opts.timeoutMs;
  }
  const res = await client.call("lock", args, 10000);
  checkV3Result(res, "lock");
  return lockStateFromValue(res.value);
}

export interface LockedRunOptions {
  message?: string;
  timeoutMs?: number;
  /** Unlock handler on SIGINT/SIGTERM before the process exits. */
  signals?: boolean;
  onLocked?: (state: LockState) => void;
  onUnlocked?: () => void;
  onUnlockError?: (err: unknown) => void;
}

/**
 * Locks input, runs `fn`, and always unlocks afterwards. When `signals` is set,
 * SIGINT/SIGTERM unlock before exiting so the overlay cannot trap the user.
 */
export async function withLock<T>(
  client: BridgeClient,
  opts: LockedRunOptions,
  fn: () => Promise<T>,
): Promise<T> {
  const signals = opts.signals === true;
  const onSignal = (signal: "SIGINT" | "SIGTERM"): void => {
    void (async () => {
      try {
        await inputLock(client, { on: false });
      } catch {
        // The overlay also expires on its own if the bridge cannot answer.
      } finally {
        process.exit(signal === "SIGINT" ? 130 : 143);
      }
    })();
  };
  const onInt = (): void => onSignal("SIGINT");
  const onTerm = (): void => onSignal("SIGTERM");
  if (signals) {
    process.on("SIGINT", onInt);
    process.on("SIGTERM", onTerm);
  }
  try {
    const state = await inputLock(client, {
      on: true,
      ...(opts.message === undefined ? {} : { message: opts.message }),
      ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
    });
    try {
      opts.onLocked?.(state);
      return await fn();
    } finally {
      try {
        await inputLock(client, { on: false });
        opts.onUnlocked?.();
      } catch (err) {
        opts.onUnlockError?.(err);
      }
    }
  } finally {
    if (signals) {
      process.off("SIGINT", onInt);
      process.off("SIGTERM", onTerm);
    }
  }
}

/** Maps an old bridge's "unknown op" reply to an actionable unsupported error. */
function checkV3Result(res: { ok: boolean; code?: string; error?: string }, op: string): void {
  if (!res.ok && res.code === "bad_request" && (res.error ?? "").toLowerCase().includes("unknown op")) {
    const minimum = op === "lock"
      ? "0.3.0 (input lock)"
      : op === "scrollUntil"
        ? "0.3.4 (scrollUntil)"
        : "0.2.0 (protocol v3)";
    throw new OpError("unsupported", `${op} needs axbridge >= ${minimum}; reinstall the APK`);
  }
  checkResult(res);
}

const HUD_POLL_MS = 300;
const HUD_TIMEOUT_MS = 600_000;

export interface HudSessionOptions {
  /** Also release the input lock when a signal aborts the process. */
  lock?: boolean;
  /** Unlock the device and remove the HUD on SIGINT/SIGTERM before exiting. */
  signals?: boolean;
}

/**
 * Lifecycle for the on-device HUD: show it, poll `abort` while a run is active,
 * and always remove it and clear the abort flag afterwards. All calls are
 * best-effort so an older bridge never breaks a run.
 */
export class HudSession {
  private timer: ReturnType<typeof setInterval> | undefined;
  private aborted = false;
  private pollRun: Promise<void> | undefined;
  private stopped = false;
  private started = false;
  private ending: Promise<void> | undefined;
  private pending: Promise<boolean> | undefined;
  private readonly onInt: () => void;
  private readonly onTerm: () => void;

  constructor(
    private readonly client: BridgeClient,
    private readonly opts: HudSessionOptions = {},
  ) {
    this.onInt = (): void => {
      void this.onSignal(130);
    };
    this.onTerm = (): void => {
      void this.onSignal(143);
    };
    if (opts.signals === true) {
      process.on("SIGINT", this.onInt);
      process.on("SIGTERM", this.onTerm);
    }
  }

  /** Clears any stale abort, shows the HUD, and starts abort polling. */
  async start(text: string): Promise<void> {
    if (this.stopped) return;
    this.started = true;
    try {
      await this.client.call("abort", { clear: true }, 3000);
    } catch {
      // Old bridge: the HUD is unavailable too.
    }
    await this.update(text);
    if (this.stopped) return;
    // Poll even if the first `hud` call timed out: the bridge may have shown
    // the window, and abort must not depend on that reply succeeding.
    this.timer = setInterval(() => {
      void this.poll();
    }, HUD_POLL_MS);
  }

  /** Refreshes the HUD text and re-arms its timeout; best-effort. */
  async update(text: string): Promise<boolean> {
    if (this.stopped) return false;
    const call = (async (): Promise<boolean> => {
      try {
        const res = await this.client.call("hud", { on: true, text, timeoutMs: HUD_TIMEOUT_MS }, 3000);
        return res.ok;
      } catch {
        return false;
      }
    })();
    this.pending = call;
    const shown = await call;
    if (this.pending === call) this.pending = undefined;
    return shown;
  }

  /** True once the device reported an abort; safe to read between awaits. */
  isAborted(): boolean {
    return this.aborted;
  }

  /** One abort read for step boundaries, on top of the 300 ms poller. */
  async check(): Promise<boolean> {
    await this.poll();
    return this.aborted;
  }

  /** Removes the HUD, clears the abort flag, and drops signal handlers. */
  async end(): Promise<void> {
    this.ending ??= this.cleanup();
    await this.ending;
    this.detachSignals();
  }

  private detachSignals(): void {
    process.off("SIGINT", this.onInt);
    process.off("SIGTERM", this.onTerm);
  }

  private async cleanup(): Promise<void> {
    this.stopped = true;
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (this.pending !== undefined) {
      try {
        await this.pending;
      } catch {
        // The update is already best-effort.
      }
    }
    if (!this.started) return;
    try {
      await this.client.call("hud", { on: false }, 3000);
    } catch {
      // Bridge went away; the window dies with the service.
    }
    try {
      await this.client.call("abort", { clear: true }, 3000);
    } catch {
      // Best-effort: the service also clears the flag on reconnect.
    }
  }

  private poll(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.pollRun !== undefined) return this.pollRun;
    const run = (async (): Promise<void> => {
      try {
        const res = await this.client.call("abort", {}, 1500);
        const value = res.value;
        if (res.ok && value !== null && typeof value === "object" && !Array.isArray(value)) {
          const rec = value as Record<string, unknown>;
          if (rec.aborted === true) {
            this.aborted = true;
          }
        }
      } catch {
        // Transient failure: retry on the next tick.
      }
    })();
    this.pollRun = run;
    void run.then(() => {
      if (this.pollRun === run) this.pollRun = undefined;
    });
    return run;
  }

  private async onSignal(code: number): Promise<void> {
    this.ending ??= this.cleanup();
    await this.ending;
    if (this.opts.lock === true) {
      try {
        await inputLock(this.client, { on: false });
      } catch {
        // The overlay also expires on its own.
      }
    }
    this.detachSignals();
    process.exit(code);
  }
}

function boundsFromValue(value: unknown): Bounds | null {
  if (!Array.isArray(value) || value.length !== 4) return null;
  const [l, t, r, b] = value;
  if (typeof l !== "number" || typeof t !== "number" || typeof r !== "number" || typeof b !== "number") {
    return null;
  }
  return [l, t, r, b];
}

function clickedFromValue(value: unknown): Clicked | null {
  if (!value || typeof value !== "object") return null;
  const clicked = (value as Record<string, unknown>).clicked;
  if (!clicked || typeof clicked !== "object") return null;
  const rec = clicked as Record<string, unknown>;
  const bounds = boundsFromValue(rec.bounds);
  if (typeof rec.key !== "string" || typeof rec.text !== "string" || !bounds) return null;
  return { key: rec.key, text: rec.text, bounds, byCoord: rec.byCoord === true };
}

function keyFromValue(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const key = (value as Record<string, unknown>).key;
  return typeof key === "string" && key !== "" ? key : null;
}

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost);
    }
    previous = current;
  }
  return previous[b.length];
}

export function expectOf(node: UiNode): Expect {
  return { text: node.text, id: node.id, cls: node.cls, bounds: node.bounds };
}

/** One app lookup for every caller: exact package, then exact label, else substring label. */
export type AppResolution =
  | { ok: true; pkg: string }
  | { ok: false; code: "ambiguous"; candidates: AppInfo[] }
  | { ok: false; code: "not_found"; suggestions: string[] };

/** Lists launchable apps through the bridge `apps` op. */
export async function listApps(
  client: BridgeClient,
  opts: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<AppInfo[]> {
  const res = await client.call("apps", {}, opts.timeoutMs, opts.signal === undefined ? {} : { signal: opts.signal });
  checkResult(res);
  return appsFromValue(res.value);
}

/**
 * Resolves a package or human label through the bridge `apps` op.
 * Case-insensitive labels; duplicate matches are reported, never guessed.
 * Callers with a package fast path (a dotted target, `PACKAGE_RE`) keep it.
 */
export async function resolveAppPackage(
  client: BridgeClient,
  query: string,
): Promise<AppResolution> {
  const apps = await listApps(client);
  const exactPkg = apps.find((app) => app.pkg === query);
  if (exactPkg) return { ok: true, pkg: exactPkg.pkg };
  const lowered = query.toLowerCase();
  const exact = apps.filter((app) => app.label.toLowerCase() === lowered);
  const exactOnly = exact[0];
  if (exact.length === 1 && exactOnly) return { ok: true, pkg: exactOnly.pkg };
  if (exact.length > 1) return { ok: false, code: "ambiguous", candidates: exact };
  const partial = apps.filter((app) => app.label.toLowerCase().includes(lowered));
  const partialOnly = partial[0];
  if (partial.length === 1 && partialOnly) return { ok: true, pkg: partialOnly.pkg };
  if (partial.length > 1) return { ok: false, code: "ambiguous", candidates: partial };
  const suggestions = apps
    .map((app) => app.label)
    .sort((a, b) => editDistance(a.toLowerCase(), lowered) - editDistance(b.toLowerCase(), lowered))
    .slice(0, 3);
  return { ok: false, code: "not_found", suggestions };
}

export function appsFromValue(value: unknown): AppInfo[] {
  if (!value || typeof value !== "object") throw new OpError("bad_response", "apps op returned malformed value");
  const raw = (value as Record<string, unknown>).apps;
  if (!Array.isArray(raw)) throw new OpError("bad_response", "apps op returned no app list");
  const apps: AppInfo[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.pkg !== "string") continue;
    const app: AppInfo = { pkg: rec.pkg, label: typeof rec.label === "string" ? rec.label : rec.pkg };
    if (typeof rec.versionName === "string") app.versionName = rec.versionName;
    if (typeof rec.versionCode === "number" && Number.isFinite(rec.versionCode)) app.versionCode = rec.versionCode;
    apps.push(app);
  }
  return apps;
}

export async function dumpTree(
  client: BridgeClient,
  opts: TreeArgs = {},
): Promise<TreeInfo> {
  const res = await client.call("tree", opts);
  checkResult(res);
  return treeFromValue(res.value);
}

export interface TreeQueryResult {
  unchanged: boolean;
  hash: string;
  tree?: TreeInfo;
}

/** Dump with `since`; returns `{unchanged:true, hash}` when the device reports no change. */
export async function treeQuery(client: BridgeClient, opts: TreeArgs): Promise<TreeQueryResult> {
  const res = await client.call("tree", opts);
  checkResult(res);
  const value = res.value;
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    if (rec.unchanged === true) {
      return { unchanged: true, hash: typeof rec.hash === "string" ? rec.hash : "" };
    }
  }
  const tree = treeFromValue(value);
  return { unchanged: false, hash: tree.hash, tree };
}

/** One round trip executing an ordered sequence of device ops. */
export async function batch(client: BridgeClient, args: BatchArgs): Promise<BatchResult> {
  const timeoutMs = Math.min(Math.max(args.timeoutMs ?? 15000, 1), 55000);
  const res = await client.call(
    "batch",
    { steps: args.steps, continueOnError: args.continueOnError, timeoutMs },
    Math.min(timeoutMs + 5000, 60000),
  );
  checkV3Result(res, "batch");
  return batchFromValue(res.value);
}

export interface ClickedResult {
  clicked: Clicked | null;
  ms: number;
}

export interface ClickOptions {
  long?: boolean;
  timeoutMs?: number;
  expectedPkg?: string;
  /** Reject when the selector matches more than one node in the live tree. */
  requireUnique?: boolean;
  /** Reject when the resolved node's sid differs from this identity. */
  expectedSid?: string;
  /** Reject when the resolved node is not this exact control (sid, else cls+bounds+gid). */
  expectedIdentity?: { sid?: string; gid?: string; cls: string; bounds: Bounds };
  /** Reject when the resolved node's label is crawler-unsafe. */
  rejectUnsafe?: boolean;
}

/**
 * Finds a selector match and clicks its nearest clickable target, retrying on
 * stale keys until timeoutMs. Matches with no clickable ancestor keep the
 * coordinate-tap fallback. The v3 `act` op is not a drop-in replacement:
 * permission dialogs and locked devices rely on this exact click ladder.
 */
export async function clickMatch(
  client: BridgeClient,
  selector: Selector,
  opts: ClickOptions = {},
): Promise<ClickedResult> {
  const long = opts.long === true;
  const timeoutMs = opts.timeoutMs ?? 5000;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const tree = await dumpTree(client);
    if (opts.expectedPkg !== undefined && tree.pkg !== opts.expectedPkg) {
      throw new OpError("landed_other_pkg", `foreground switched from ${opts.expectedPkg} to ${tree.pkg}`);
    }
    const matches = opts.requireUnique === true ? AxSelect.find(tree.root, selector, { limit: 2 }) : [];
    const entry = matches[0] ?? AxSelect.first(tree.root, selector);
    if (!entry) {
      if (Date.now() >= deadline) throw new OpError("not_found", "no matching node");
      await sleep(120);
      continue;
    }
    if (opts.requireUnique === true && matches.length > 1) {
      throw new OpError("not_unique", `selector matched ${matches.length} nodes`);
    }
    if (opts.expectedSid !== undefined && entry.node.sid !== opts.expectedSid) {
      throw new OpError("stale_identity", `selector resolved sid ${JSON.stringify(entry.node.sid)}, expected ${JSON.stringify(opts.expectedSid)}`);
    }
    const identity = opts.expectedIdentity;
    if (identity !== undefined) {
      const node = entry.node;
      if (identity.sid !== undefined && identity.sid !== "") {
        if (node.sid !== identity.sid) {
          throw new OpError("stale_identity", `selector resolved sid ${JSON.stringify(node.sid)}, expected ${JSON.stringify(identity.sid)}`);
        }
      } else {
        const sameBounds =
          node.bounds[0] === identity.bounds[0] &&
          node.bounds[1] === identity.bounds[1] &&
          node.bounds[2] === identity.bounds[2] &&
          node.bounds[3] === identity.bounds[3];
        const sameGid = identity.gid === undefined || identity.gid === "" || node.gid === identity.gid;
        if (node.cls !== identity.cls || !sameBounds || !sameGid) {
          throw new OpError(
            "stale_identity",
            `selector resolved ${node.cls} bounds=[${node.bounds.join(",")}] gid=${JSON.stringify(node.gid)}, expected ${identity.cls} bounds=[${identity.bounds.join(",")}] gid=${JSON.stringify(identity.gid ?? "")}`,
          );
        }
      }
    }
    if (opts.rejectUnsafe === true && isCrawlerUnsafeLabel(entry.node.text, entry.node.desc, entry.node.id)) {
      throw new OpError("unsafe_target", `refusing crawler-unsafe target ${JSON.stringify(entry.node.text || entry.node.desc || entry.node.id)}`);
    }
    const target = AxSelect.clickTarget(entry);
    if (!target) throw new OpError("not_found", "match has no clickable target");
    if (target.byCoord && opts.expectedPkg !== undefined) {
      throw new OpError("not_found", "expectedPkg click requires a clickable node target");
    }
    if (target.byCoord && !target.point) throw new OpError("not_found", "match has no tappable bounds");
    const point = target.point;
    const res = target.byCoord
      ? await client.call("click", { x: point?.[0] ?? 0, y: point?.[1] ?? 0, long })
      : await client.call("click", {
          key: target.node.key,
          long,
          expect: opts.expectedPkg === undefined ? expectOf(target.node) : { ...expectOf(target.node), pkg: opts.expectedPkg },
        });
    if (res.ok) {
      return { clicked: clickedFromValue(res.value), ms: res.ms };
    }
    if ((res.code === "stale_key" || res.code === "not_found") && Date.now() < deadline) {
      await sleep(120);
      continue;
    }
    checkResult(res);
  }
}

export async function clickXY(client: BridgeClient, x: number, y: number, opts: ClickOptions = {}): Promise<ClickedResult> {
  const res = await client.call("click", { x, y, long: opts.long === true });
  checkResult(res);
  return { clicked: clickedFromValue(res.value), ms: res.ms };
}

export interface TypeOptions {
  selector?: Selector;
  key?: string;
  expect?: Expect;
  /** Reuse an already-fetched tree for the first selector evaluation. */
  tree?: TreeInfo;
  text: string;
  clear?: boolean;
  timeoutMs?: number;
}

export interface TypedResult {
  key: string | null;
  target: "key" | "selector" | "focused";
  ms: number;
}

/**
 * Types into a keyed editable, a selector match, or the focused editable.
 * Falls back to clicking a match then typing into whatever gained focus.
 */
export async function typeText(client: BridgeClient, opts: TypeOptions): Promise<TypedResult> {
  const started = Date.now();
  const deadline = started + (opts.timeoutMs ?? 5000);
  const selector = opts.selector ?? [];
  const text = opts.text;
  const clear = opts.clear === true;

  if (opts.key !== undefined) {
    for (;;) {
      const res = await client.call("setText", {
        key: opts.key,
        ...(opts.expect === undefined ? {} : { expect: opts.expect }),
        text,
        clear,
      });
      if (res.ok) return { key: keyFromValue(res.value) ?? opts.key, target: "key", ms: Date.now() - started };
      if ((res.code === "stale_key" || res.code === "not_found") && Date.now() < deadline) {
        await sleep(120);
        continue;
      }
      checkResult(res);
    }
  }

  if (selector.length === 0) {
    const res = await client.call("setText", { text, clear });
    checkResult(res);
    return { key: keyFromValue(res.value), target: "focused", ms: Date.now() - started };
  }

  let seedTree = opts.tree;
  for (;;) {
    const tree = seedTree ?? (await dumpTree(client));
    seedTree = undefined;
    const entry = AxSelect.first(tree.root, selector);
    if (!entry) {
      if (Date.now() >= deadline) throw new OpError("not_found", "no matching node");
      await sleep(120);
      continue;
    }
    const editable = AxSelect.editableTarget(entry);
    if (editable) {
      const res = await client.call("setText", { key: editable.key, expect: expectOf(editable), text, clear });
      if (res.ok) return { key: editable.key, target: "selector", ms: Date.now() - started };
      if ((res.code === "stale_key" || res.code === "not_found") && Date.now() < deadline) {
        await sleep(120);
        continue;
      }
      checkResult(res);
    }

    const target = AxSelect.clickTarget(entry);
    if (!target) throw new OpError("not_found", "match has no clickable target");
    if (target.byCoord && !target.point) throw new OpError("not_found", "match has no tappable bounds");
    const point = target.point;
    const clickArgs = target.byCoord
      ? { x: point?.[0] ?? 0, y: point?.[1] ?? 0 }
      : { key: target.node.key, expect: expectOf(target.node) };
    const clickRes = await client.call("click", clickArgs);
    if (!clickRes.ok) {
      if ((clickRes.code === "stale_key" || clickRes.code === "not_found") && Date.now() < deadline) {
        await sleep(120);
        continue;
      }
      checkResult(clickRes);
    }
    const res = await client.call("setText", { text, clear });
    if (res.ok) return { key: keyFromValue(res.value), target: "focused", ms: Date.now() - started };
    if (res.code === "stale_key" && Date.now() < deadline) {
      await sleep(120);
      continue;
    }
    checkResult(res);
  }
}

export interface WaitOptions {
  gone?: boolean;
  timeoutMs?: number;
  intervalMs?: number;
  visibleOnly?: boolean;
  /** Called on each poll; may throw to stop the wait (user abort). */
  checkAbort?: () => void;
}

export interface WaitResult {
  found: boolean;
  node?: UiNode;
  ms: number;
}

/** Polls the tree until the selector appears (or disappears with `gone`). */
export async function waitForSelector(
  client: BridgeClient,
  selector: Selector,
  opts: WaitOptions = {},
): Promise<WaitResult> {
  const started = Date.now();
  const timeoutMs = opts.timeoutMs ?? 10000;
  const intervalMs = Math.max(0, opts.intervalMs ?? 250);
  const deadline = started + timeoutMs;
  for (;;) {
    opts.checkAbort?.();
    const tree = await dumpTree(client, { visibleOnly: opts.visibleOnly !== false });
    const entry = AxSelect.first(tree.root, selector);
    const present = entry !== null;
    if (opts.gone === true ? !present : present) {
      return { found: true, node: entry?.node, ms: Date.now() - started };
    }
    if (Date.now() >= deadline) return { found: false, ms: Date.now() - started };
    await sleep(Math.min(intervalMs, Math.max(0, deadline - Date.now())));
  }
}

export async function swipe(
  client: BridgeClient,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  ms: number,
): Promise<{ ms: number }> {
  const res = await client.call("swipe", { x1, y1, x2, y2, ms });
  checkResult(res);
  return { ms: res.ms };
}

/**
 * Swipe endpoints along one axis: offset = span/divisor from the center.
 * `minOffset` clamps the (normally non-negative) offset; omit it for no clamp.
 */
export function swipePoints(
  bounds: Bounds,
  direction: "up" | "down" | "left" | "right",
  divisor: number,
  minOffset?: number,
): { x1: number; y1: number; x2: number; y2: number } {
  const [left, top, right, bottom] = bounds;
  const cx = Math.round((left + right) / 2);
  const cy = Math.round((top + bottom) / 2);
  const horizontal = direction === "left" || direction === "right";
  const raw = Math.round((horizontal ? right - left : bottom - top) / divisor);
  const offset = minOffset === undefined ? raw : Math.max(minOffset, raw);
  switch (direction) {
    case "up":
      return { x1: cx, y1: cy + offset, x2: cx, y2: cy - offset };
    case "down":
      return { x1: cx, y1: cy - offset, x2: cx, y2: cy + offset };
    case "left":
      return { x1: cx + offset, y1: cy, x2: cx - offset, y2: cy };
    case "right":
      return { x1: cx - offset, y1: cy, x2: cx + offset, y2: cy };
  }
}

export async function pressKey(client: BridgeClient, name: KeyName): Promise<{ name: KeyName }> {
  const res = await client.call("key", { name });
  checkResult(res);
  return { name };
}

export interface LaunchOptions {
  timeoutMs?: number;
  /** How long to wait for the launched window to bind and render; defaults to min(4000, timeoutMs). */
  readyTimeoutMs?: number;
  /** Extra ms for the first content to settle; 0 skips the settle poll. Default 100. */
  settleMs?: number;
  /** Called once per changed foreign window during binding; return true when it acted. */
  onWait?: (tree: TreeInfo) => Promise<boolean | void>;
  /** http(s) URI passed to the bridge launch op; `target` still resolves a package when set. */
  uri?: string;
  /** Cancels the launch call and stops the readiness wait. */
  signal?: AbortSignal;
}

export interface LaunchResult {
  pkg: string;
  ms: number;
  /** Last tree observed for the launched package, when the readiness wait saw one. */
  tree?: TreeInfo;
}

const URI_SCHEME = /^([A-Za-z][A-Za-z0-9+.-]*):/;

function hasUnsafeHostChar(host: string): boolean {
  for (let i = 0; i < host.length; i++) {
    const code = host.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Client-side mirror of the bridge launch(uri) validation: http/https only,
 * non-empty safe host, lowercased scheme. Other schemes never reach the bridge.
 */
export function normalizeHttpUri(raw: string): string {
  const match = URI_SCHEME.exec(raw);
  if (!match) throw new OpError("bad_request", "invalid uri");
  const rawScheme = match[1] ?? "";
  const scheme = rawScheme.toLowerCase();
  if (scheme !== "http" && scheme !== "https") {
    throw new OpError("bad_request", `unsupported uri scheme: ${scheme}`);
  }
  try {
    new URL(raw);
  } catch {
    throw new OpError("bad_request", "invalid uri");
  }
  const rest = raw.slice(match[0].length);
  const authority = rest.startsWith("//") ? rest.slice(2).split(/[/?#]/, 1)[0] ?? "" : "";
  const at = authority.lastIndexOf("@");
  const hostPort = at >= 0 ? authority.slice(at + 1) : authority;
  let host = hostPort;
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    host = end >= 0 ? host.slice(0, end + 1) : host;
  } else {
    const colon = host.indexOf(":");
    if (colon >= 0) host = host.slice(0, colon);
  }
  let decoded = host;
  try {
    decoded = decodeURIComponent(host);
  } catch {
    throw new OpError("bad_request", "invalid uri");
  }
  if (decoded === "" || hasUnsafeHostChar(decoded) || hasUnsafeHostChar(host)) {
    throw new OpError("bad_request", "invalid uri");
  }
  return scheme + raw.slice(rawScheme.length);
}

async function resolveLaunchPackage(client: BridgeClient, target: string): Promise<string> {
  if (target.includes(".")) return target;
  const resolved = await resolveAppPackage(client, target);
  if (!resolved.ok && resolved.code === "ambiguous") {
    throw new OpError(
      "ambiguous",
      `app label ${JSON.stringify(target)} is ambiguous: ${resolved.candidates.map((app) => app.pkg).join(", ")}`,
    );
  }
  if (!resolved.ok) {
    const hint = resolved.suggestions.length ? `; did you mean ${resolved.suggestions.join(", ")}?` : "";
    throw new OpError("not_found", `no app label matches ${JSON.stringify(target)}${hint}`);
  }
  return resolved.pkg;
}

const READY_POLL_MS = 100;
const SPLASH_WAIT_MS = 1500;
const SETTLE_MS = 100;

function isReadyNode(node: UiNode): boolean {
  if (!node.enabled || !node.visible) return false;
  return node.text !== "" || node.desc !== "" || node.clickable || node.editable || node.scrollable;
}

/** True once the window shows anything past an empty splash frame. */
export function hasAppContent(root: UiNode): boolean {
  const queue: UiNode[] = [root];
  while (queue.length > 0) {
    const node = queue.pop();
    if (node === undefined) continue;
    if (isReadyNode(node)) return true;
    for (const child of node.children) queue.push(child);
  }
  return false;
}

async function pollLaunchTree(
  client: BridgeClient,
  readyBy: number,
  signal?: AbortSignal,
): Promise<TreeInfo | null> {
  const remaining = Math.max(1, readyBy - Date.now());
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    // Abort at the readiness deadline: the bridge client otherwise adds 2000ms
    // and retries busy responses. The race also covers a stalled response body,
    // where the request listener has already been removed.
    const calls: Promise<unknown>[] = [
      client.call("tree", {}, remaining, { signal: signal ?? AbortSignal.timeout(remaining) }),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), remaining);
      }),
    ];
    if (signal !== undefined) {
      calls.push(
        new Promise<null>((resolve) => {
          onAbort = () => resolve(null);
          if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort, { once: true });
        }),
      );
    }
    const res = (await Promise.race(calls)) as unknown as { ok: boolean; value: unknown } | null;
    if (res === null || !res.ok) return null;
    return treeFromValue(res.value);
  } catch {
    // The tree is advisory; keep the launch result and retry within the budget.
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (signal !== undefined && onAbort !== undefined) signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Waits for the launched app in three stages: the foreground package binds,
 * the window shows content past an empty splash, then the UI settles briefly.
 * Canvas/WebView apps that never expose content still return their last tree.
 */
async function waitForAppReady(
  client: BridgeClient,
  pkg: string,
  readyMs: number,
  opts: LaunchOptions,
): Promise<TreeInfo | undefined> {
  const deadline = Date.now() + Math.max(0, readyMs);
  const settleMs = Math.min(opts.settleMs ?? SETTLE_MS, SETTLE_MS);
  let targetTree: TreeInfo | undefined;
  let lastTree: TreeInfo | undefined;
  let lastForeign = "";
  let splashDeadline = 0;
  let legacyPolls = 0;
  let settleHash = "";
  let settleTicks = 0;
  while (Date.now() < deadline) {
    if (opts.signal?.aborted) return targetTree;
    const tree = await pollLaunchTree(client, deadline, opts.signal);
    if (tree === null) {
      await sleep(Math.min(READY_POLL_MS, Math.max(0, deadline - Date.now())));
      continue;
    }
    lastTree = tree;
    if (tree.pkg !== pkg) {
      // A switch away invalidates the previous target window: never report a
      // stale tree that would make a caller verify the wrong app.
      targetTree = undefined;
      splashDeadline = 0;
      legacyPolls = 0;
      settleHash = "";
      settleTicks = 0;
      const key = `${tree.pkg}|${tree.hash}`;
      if (opts.onWait !== undefined && key !== lastForeign) {
        lastForeign = key;
        if ((await opts.onWait(tree)) === true) continue;
      }
      await sleep(Math.min(READY_POLL_MS, Math.max(0, deadline - Date.now())));
      continue;
    }
    targetTree = tree;
    // A stub/legacy bridge can report neither a hash nor children; nothing is
    // observable, so never spin on it.
    if (tree.hash === "" && tree.root.children.length === 0) return targetTree;
    if (!hasAppContent(tree.root)) {
      settleHash = "";
      settleTicks = 0;
      // Without a hash there is no progress signal; poll once, then return.
      if (tree.hash === "") {
        if (legacyPolls++ > 0) return targetTree;
        await sleep(Math.min(READY_POLL_MS, Math.max(0, deadline - Date.now())));
        continue;
      }
      if (splashDeadline === 0) splashDeadline = Date.now() + SPLASH_WAIT_MS;
      if (Date.now() >= Math.min(splashDeadline, deadline)) return targetTree;
      await sleep(Math.min(READY_POLL_MS, Math.max(0, deadline - Date.now())));
      continue;
    }
    if (tree.hash === "" || settleMs <= 0) return targetTree;
    // Content is up; allow at most two short ticks for animations/inflations.
    if (settleTicks > 0 && tree.hash === settleHash) return targetTree;
    if (settleTicks >= 2) return targetTree;
    settleHash = tree.hash;
    settleTicks++;
    await sleep(Math.min(settleMs, Math.max(0, deadline - Date.now())));
  }
  return targetTree ?? lastTree;
}

/**
 * Launches a package/label, an http(s) URI, or both (the URI is restricted to
 * the package). A positional scheme-looking target is treated as a URI so
 * file/content/intent/javascript/data are rejected before any device call.
 */
export async function launchApp(
  client: BridgeClient,
  target?: string,
  opts: LaunchOptions = {},
): Promise<LaunchResult> {
  const timeoutMs = Math.min(opts.timeoutMs ?? 20000, 58000);
  let uri: string | undefined;
  let pkg: string | undefined;
  if (opts.uri !== undefined) {
    uri = normalizeHttpUri(opts.uri);
    if (target !== undefined && target !== "") pkg = await resolveLaunchPackage(client, target);
  } else if (target !== undefined && target !== "") {
    if (URI_SCHEME.test(target)) uri = normalizeHttpUri(target);
    else pkg = await resolveLaunchPackage(client, target);
  }
  if (uri === undefined && pkg === undefined) {
    throw new OpError("bad_request", "launch needs a package or uri");
  }

  const startedAt = Date.now();
  const args: Record<string, unknown> = { timeoutMs };
  if (uri !== undefined) args.uri = uri;
  if (pkg !== undefined) args.pkg = pkg;
  // The bridge enforces timeoutMs device-side; the HTTP deadline must outlast it.
  const res = await client.call("launch", args, Math.max(15000, timeoutMs + 2000), { signal: opts.signal });
  checkResult(res);
  const value = res.value && typeof res.value === "object" ? (res.value as Record<string, unknown>) : {};
  const ms = typeof value.ms === "number" ? value.ms : res.ms;
  const reportedPkg = typeof value.pkg === "string" && value.pkg !== "" ? value.pkg : undefined;
  const resolvedPkg = pkg ?? reportedPkg;
  if (resolvedPkg === undefined) throw new OpError("bad_response", "launch op returned no active package");
  const remainingMs = Math.max(0, startedAt + timeoutMs - Date.now());
  if (remainingMs === 0) return { pkg: resolvedPkg, ms };
  const readyMs = Math.min(opts.readyTimeoutMs ?? 4000, remainingMs, 58000);
  const tree = await waitForAppReady(client, resolvedPkg, readyMs, opts);
  return tree === undefined ? { pkg: resolvedPkg, ms } : { pkg: resolvedPkg, ms, tree };
}

/** Crop rectangle in raw display bitmap pixels; applied before scaling. */
export interface CropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ScreenshotOptions {
  scale?: number;
  crop?: CropRect;
  signal?: AbortSignal;
}

export interface ScreenshotInfo {
  png: string;
  width?: number;
  height?: number;
  scale: number;
  /** Unscaled display bitmap size reported by the device. */
  screen?: { width: number; height: number };
  /** Applied crop bounds, present only when a crop was requested. */
  crop?: CropRect;
}

function checkedCrop(crop: CropRect): CropRect {
  const fields: Array<[string, number]> = [
    ["x", crop.x],
    ["y", crop.y],
    ["width", crop.width],
    ["height", crop.height],
  ];
  for (const [name, value] of fields) {
    if (!Number.isInteger(value)) throw new OpError("bad_request", `crop ${name} must be an integer`);
  }
  if (crop.x < 0 || crop.y < 0) throw new OpError("bad_request", "crop x and y must be >= 0");
  if (crop.width <= 0 || crop.height <= 0) {
    throw new OpError("bad_request", "crop width and height must be > 0");
  }
  for (const [name, value] of fields) {
    if (value > 2147483647) throw new OpError("bad_request", `crop ${name} exceeds 2147483647`);
  }
  return { x: crop.x, y: crop.y, width: crop.width, height: crop.height };
}

export async function screenshot(
  client: BridgeClient,
  opts: ScreenshotOptions = {},
): Promise<ScreenshotInfo> {
  const args: Record<string, unknown> = {};
  if (opts.scale !== undefined) args.scale = opts.scale;
  const requestedCrop = opts.crop === undefined ? undefined : checkedCrop(opts.crop);
  if (requestedCrop !== undefined) args.crop = requestedCrop;
  const res = await client.call(
    "screenshot",
    args,
    15000,
    opts.signal === undefined ? undefined : { signal: opts.signal },
  );
  checkResult(res);
  if (!res.value || typeof res.value !== "object") {
    throw new OpError("bad_response", "screenshot op returned no value");
  }
  const value = res.value as Record<string, unknown>;
  const png = value.png;
  if (typeof png !== "string" || png === "") throw new OpError("bad_response", "screenshot op returned no png");
  // Keep the 12 MB base64 cap and the PNG magic check in one place: both the
  // CLI and the MCP server consume screenshots through this function.
  if (png.length > 12 * 1024 * 1024) {
    throw new OpError("bad_response", "screenshot PNG exceeds the 12 MB limit");
  }
  const bytes = Buffer.from(png, "base64");
  if (
    bytes.length < 8 ||
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47
  ) {
    throw new OpError("bad_response", "screenshot payload is not a PNG");
  }
  const info: ScreenshotInfo = {
    png,
    scale: typeof value.scale === "number" ? value.scale : opts.scale ?? 1,
  };
  if (typeof value.width === "number") info.width = value.width;
  if (typeof value.height === "number") info.height = value.height;
  const screen = value.screen;
  if (screen && typeof screen === "object" && !Array.isArray(screen)) {
    const rec = screen as Record<string, unknown>;
    if (typeof rec.width === "number" && typeof rec.height === "number") {
      info.screen = { width: rec.width, height: rec.height };
    }
  }
  if (requestedCrop !== undefined) {
    const raw = value.crop;
    const rec = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined;
    if (
      rec === undefined ||
      typeof rec.x !== "number" ||
      typeof rec.y !== "number" ||
      typeof rec.width !== "number" ||
      typeof rec.height !== "number"
    ) {
      throw new OpError("bad_response", "screenshot op did not report the applied crop bounds");
    }
    info.crop = { x: rec.x, y: rec.y, width: rec.width, height: rec.height };
  }
  return info;
}

// --- protocol v3: idle, act, windows --------------------------------------

export interface IdleOptions {
  timeoutMs?: number;
  quietMs?: number;
}

/** Waits until the active screen hash and the event stream have both been quiet. */
export async function idle(client: BridgeClient, opts: IdleOptions = {}): Promise<IdleResult> {
  const timeoutMs = Math.min(opts.timeoutMs ?? 2000, 58000);
  const quietMs = opts.quietMs ?? 300;
  // The device polls for up to timeoutMs; the HTTP deadline must outlast it.
  const res = await client.call("idle", { timeoutMs, quietMs }, timeoutMs + 2000);
  checkV3Result(res, "idle");
  return idleFromValue(res.value);
}

/** Performs one verified action. See docs/PROTOCOL.md §3.3. */
export async function act(client: BridgeClient, args: ActArgs): Promise<ActResult> {
  // Leave room for the 1 s check poll, the settle window and the observed dump.
  const verifyTimeout = Math.min(args.verify?.timeoutMs ?? 0, 55000);
  const settleTimeout = args.settle
    ? Math.min(Math.max(args.settle.timeoutMs ?? 700, 0), 10000)
    : 0;
  if (verifyTimeout + settleTimeout > 55000) {
    throw new OpError(
      "bad_request",
      "verify.timeoutMs + settle.timeoutMs must be <= 55000",
    );
  }
  const res = await client.call(
    "act",
    args,
    Math.min(60000, Math.max(15000, verifyTimeout + settleTimeout + 5000)),
  );
  checkV3Result(res, "act");
  return actFromValue(res.value);
}

/** Scrolls until a predicate matches, or the scroll budget runs out. */
export async function scrollUntil(
  client: BridgeClient,
  args: ScrollUntilArgs,
  opts: { timeoutMs?: number } = {},
): Promise<ScrollUntilResult> {
  // 25 scrolls with a settle window each need more than the default 15 s.
  const timeoutMs = Math.min(Math.max(opts.timeoutMs ?? 30000, 1), 60000);
  const res = await client.call("scrollUntil", args, timeoutMs);
  checkV3Result(res, "scrollUntil");
  return scrollUntilFromValue(res.value);
}

/** Convenience wrapper: scroll the node (or its nearest scrollable ancestor). */
export async function scroll(
  client: BridgeClient,
  node: UiNode,
  direction: ScrollDirection,
): Promise<ActResult> {
  return act(
    client,
    node.sid
      ? { sid: node.sid, action: "scroll", direction }
      : { key: node.key, action: "scroll", direction },
  );
}

/** Lists accessibility windows and the active window id. */
export async function windows(client: BridgeClient): Promise<WindowsResult> {
  const res = await client.call("windows");
  checkV3Result(res, "windows");
  return windowsFromValue(res.value);
}

/** First node (pre-order) with the given stable id, or null. */
export function findBySid(tree: TreeInfo, sid: string): UiNode | null {
  if (!sid) return null;
  const stack: UiNode[] = [tree.root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    if (node.sid === sid) return node;
    for (let i = node.children.length - 1; i >= 0; i--) {
      const child = node.children[i];
      if (child) stack.push(child);
    }
  }
  return null;
}

/** Every node with this structural id, in pre-order; ids can repeat across siblings. */
export function findByGid(tree: TreeInfo, gid: string): UiNode[] {
  if (!gid) return [];
  const out: UiNode[] = [];
  const stack: UiNode[] = [tree.root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    if (node.gid === gid) out.push(node);
    for (let i = node.children.length - 1; i >= 0; i--) {
      const child = node.children[i];
      if (child) stack.push(child);
    }
  }
  return out;
}

function idleFromValue(value: unknown): IdleResult {
  if (!value || typeof value !== "object") throw new OpError("bad_response", "idle op returned no value");
  const rec = value as Record<string, unknown>;
  const stable = rec.stable;
  const hash = rec.hash;
  const waitedMs = rec.waitedMs;
  if (typeof stable !== "boolean" || typeof hash !== "string" || typeof waitedMs !== "number") {
    throw new OpError("bad_response", "idle op returned a malformed value");
  }
  return { stable, hash, waitedMs };
}

function actFromValue(value: unknown): ActResult {
  if (!value || typeof value !== "object") throw new OpError("bad_response", "act op returned no value");
  const rec = value as Record<string, unknown>;
  const rawActed = rec.acted;
  const rawObserved = rec.observed;
  if (!rawActed || typeof rawActed !== "object" || !rawObserved || typeof rawObserved !== "object") {
    throw new OpError("bad_response", "act op returned a malformed value");
  }
  const acted = rawActed as Record<string, unknown>;
  const observed = rawObserved as Record<string, unknown>;
  const key = acted.key;
  const sid = acted.sid;
  const action = acted.action;
  const text = acted.text;
  const byCoord = acted.byCoord;
  const bounds = boundsFromValue(acted.bounds);
  if (
    typeof key !== "string" ||
    typeof sid !== "string" ||
    typeof action !== "string" ||
    typeof text !== "string" ||
    typeof byCoord !== "boolean" ||
    !bounds
  ) {
    throw new OpError("bad_response", "act op returned a malformed acted node");
  }
  const verified = rec.verified;
  const ms = rec.ms;
  const pkg = observed.pkg;
  const activity = observed.activity;
  const hash = observed.hash;
  if (
    typeof verified !== "boolean" ||
    typeof ms !== "number" ||
    typeof pkg !== "string" ||
    typeof activity !== "string" ||
    typeof hash !== "string"
  ) {
    throw new OpError("bad_response", "act op returned a malformed result");
  }
  const result: ActResult = {
    acted: { key, sid, action, text, bounds, byCoord },
    verified,
    observed: { pkg, activity, hash },
    ms,
  };
  if (rec.deduped === true) result.deduped = true;
  if (rec.settled !== undefined) result.settled = idleFromValue(rec.settled);
  return result;
}

function scrollUntilNodeFromValue(value: unknown): ScrollUntilNode | null {
  if (!value || typeof value !== "object") return null;
  const rec = value as Record<string, unknown>;
  const bounds = boundsFromValue(rec.bounds);
  if (
    typeof rec.key !== "string" ||
    typeof rec.sid !== "string" ||
    typeof rec.gid !== "string" ||
    typeof rec.cls !== "string" ||
    typeof rec.text !== "string" ||
    typeof rec.desc !== "string" ||
    !bounds
  ) {
    return null;
  }
  return {
    key: rec.key,
    sid: rec.sid,
    gid: rec.gid,
    cls: rec.cls,
    text: rec.text,
    desc: rec.desc,
    bounds,
  };
}

function scrollUntilFromValue(value: unknown): ScrollUntilResult {
  if (!value || typeof value !== "object") {
    throw new OpError("bad_response", "scrollUntil op returned no value");
  }
  const rec = value as Record<string, unknown>;
  const found = rec.found;
  const scrolls = rec.scrolls;
  const rawObserved = rec.observed;
  if (
    typeof found !== "boolean" ||
    typeof scrolls !== "number" ||
    !Number.isFinite(scrolls) ||
    !rawObserved ||
    typeof rawObserved !== "object"
  ) {
    throw new OpError("bad_response", "scrollUntil op returned a malformed value");
  }
  const observed = rawObserved as Record<string, unknown>;
  if (
    typeof observed.pkg !== "string" ||
    typeof observed.activity !== "string" ||
    typeof observed.hash !== "string"
  ) {
    throw new OpError("bad_response", "scrollUntil op returned malformed observed state");
  }
  const result: ScrollUntilResult = {
    found,
    scrolls,
    observed: { pkg: observed.pkg, activity: observed.activity, hash: observed.hash },
  };
  if (rec.node !== undefined) {
    const node = scrollUntilNodeFromValue(rec.node);
    if (!node) throw new OpError("bad_response", "scrollUntil op returned a malformed node");
    result.node = node;
  }
  return result;
}

function windowsFromValue(value: unknown): WindowsResult {
  if (!value || typeof value !== "object") throw new OpError("bad_response", "windows op returned no value");
  const rec = value as Record<string, unknown>;
  const activeId = rec.activeId;
  if (typeof activeId !== "number" || !Array.isArray(rec.windows)) {
    throw new OpError("bad_response", "windows op returned a malformed value");
  }
  const windows: WindowInfo[] = [];
  for (const item of rec.windows) {
    if (!item || typeof item !== "object") continue;
    const w = item as Record<string, unknown>;
    const id = w.id;
    const type = w.type;
    const typeName = w.typeName;
    const active = w.active;
    const focused = w.focused;
    const pkg = w.pkg;
    const title = w.title;
    if (
      typeof id !== "number" ||
      typeof type !== "number" ||
      typeof typeName !== "string" ||
      typeof active !== "boolean" ||
      typeof focused !== "boolean" ||
      typeof pkg !== "string" ||
      typeof title !== "string"
    ) {
      continue;
    }
    windows.push({
      id,
      type,
      typeName,
      active,
      focused,
      pkg,
      title,
      bounds: boundsFromValue(w.bounds) ?? [0, 0, 0, 0],
    });
  }
  return { activeId, windows };
}

function batchFromValue(value: unknown): BatchResult {
  if (!value || typeof value !== "object") throw new OpError("bad_response", "batch op returned no value");
  const rec = value as Record<string, unknown>;
  const rawResults = rec.results;
  const ok = rec.ok;
  const ms = rec.ms;
  if (!Array.isArray(rawResults) || typeof ok !== "boolean" || typeof ms !== "number") {
    throw new OpError("bad_response", "batch op returned a malformed value");
  }
  const results: BatchStepResult[] = [];
  for (const item of rawResults) {
    if (!item || typeof item !== "object") throw new OpError("bad_response", "batch step is not an object");
    const step = item as Record<string, unknown>;
    const op = step.op;
    const stepOk = step.ok;
    const stepMs = step.ms;
    if (typeof op !== "string" || typeof stepOk !== "boolean" || typeof stepMs !== "number") {
      throw new OpError("bad_response", "batch step is malformed");
    }
    const parsed: BatchStepResult = { op, ok: stepOk, ms: stepMs };
    if (step.result !== undefined) parsed.result = step.result;
    if (typeof step.code === "string") parsed.code = step.code;
    if (typeof step.error === "string") parsed.error = step.error;
    results.push(parsed);
  }
  const result: BatchResult = { results, ok, ms };
  if (rec.timedOut === true) result.timedOut = true;
  return result;
}

// --- recorder support: current app, clipboard, gesture ----------------------

export interface CurrentApp {
  pkg: string;
  activity: string;
}

/** Reads the foreground package/activity from the accessibility service. */
export async function currentApp(client: BridgeClient): Promise<CurrentApp> {
  const res = await client.call("currentApp");
  checkResult(res);
  if (!res.value || typeof res.value !== "object") {
    throw new OpError("bad_response", "currentApp op returned no value");
  }
  const rec = res.value as Record<string, unknown>;
  if (typeof rec.pkg !== "string" || typeof rec.activity !== "string") {
    throw new OpError("bad_response", "currentApp op returned a malformed value");
  }
  return { pkg: rec.pkg, activity: rec.activity };
}

export interface ClipboardOptions {
  get?: boolean;
  set?: string;
}

/** Reads the primary clip, or writes `set` and returns the resulting text. */
export async function clipboard(client: BridgeClient, opts: ClipboardOptions = {}): Promise<string> {
  const args: { get?: boolean; set?: string } = {};
  if (opts.get === true) args.get = true;
  if (opts.set !== undefined) args.set = opts.set;
  const res = await client.call("clipboard", args);
  checkResult(res);
  if (!res.value || typeof res.value !== "object") {
    throw new OpError("bad_response", "clipboard op returned no value");
  }
  const text = (res.value as Record<string, unknown>).text;
  if (typeof text !== "string") throw new OpError("bad_response", "clipboard op returned no text");
  return text;
}

/** Traces one continuous gesture through the given screen points. */
export async function gesture(
  client: BridgeClient,
  points: [number, number][],
  ms: number,
): Promise<{ ms: number }> {
  const res = await client.call("gesture", { points, ms });
  checkResult(res);
  return { ms };
}
