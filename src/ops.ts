// Reusable device operations shared by the CLI and the MCP server.
// Functions here return data; they never print. Human/JSON rendering is the
// caller's job so `--json` stays pure.
import { BridgeClient } from "./client.ts";
import { AxSelect, treeFromValue } from "./select.ts";
import type { AppInfo, Bounds, Clicked, Expect, KeyName, Selector, TreeInfo, UiNode } from "./types.ts";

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

function expectOf(node: UiNode): Expect {
  return { text: node.text, id: node.id, cls: node.cls, bounds: node.bounds };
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

export function appsFromValue(value: unknown): AppInfo[] {
  if (!value || typeof value !== "object") throw new OpError("bad_response", "apps op returned malformed value");
  const raw = (value as Record<string, unknown>).apps;
  if (!Array.isArray(raw)) throw new OpError("bad_response", "apps op returned no app list");
  const apps: AppInfo[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.pkg !== "string") continue;
    apps.push({ pkg: rec.pkg, label: typeof rec.label === "string" ? rec.label : rec.pkg });
  }
  return apps;
}

export async function dumpTree(
  client: BridgeClient,
  opts: { depth?: number; visibleOnly?: boolean } = {},
): Promise<TreeInfo> {
  const res = await client.call("tree", opts);
  checkResult(res);
  return treeFromValue(res.value);
}

export interface ClickedResult {
  clicked: Clicked | null;
  ms: number;
}

export interface ClickOptions {
  long?: boolean;
  timeoutMs?: number;
}

/** Finds a selector match and clicks it, retrying on stale keys until timeoutMs. */
export async function clickSelector(
  client: BridgeClient,
  selector: Selector,
  opts: ClickOptions = {},
): Promise<ClickedResult> {
  const long = opts.long === true;
  const timeoutMs = opts.timeoutMs ?? 5000;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const tree = await dumpTree(client);
    const entry = AxSelect.first(tree.root, selector);
    if (!entry) {
      if (Date.now() >= deadline) throw new OpError("not_found", "no matching node");
      await sleep(120);
      continue;
    }
    const target = AxSelect.clickTarget(entry);
    if (!target) throw new OpError("not_found", "match has no clickable target");
    if (target.byCoord && !target.point) throw new OpError("not_found", "match has no tappable bounds");
    const point = target.point;
    const res = target.byCoord
      ? await client.call("click", { x: point?.[0] ?? 0, y: point?.[1] ?? 0, long })
      : await client.call("click", { key: target.node.key, long, expect: expectOf(target.node) });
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

export async function clickKey(client: BridgeClient, key: string, opts: ClickOptions = {}): Promise<ClickedResult> {
  const res = await client.call("click", { key, long: opts.long === true });
  checkResult(res);
  return { clicked: clickedFromValue(res.value), ms: res.ms };
}

export async function clickXY(client: BridgeClient, x: number, y: number, opts: ClickOptions = {}): Promise<ClickedResult> {
  const res = await client.call("click", { x, y, long: opts.long === true });
  checkResult(res);
  return { clicked: clickedFromValue(res.value), ms: res.ms };
}

export interface TypeOptions {
  selector?: Selector;
  key?: string;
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
      const res = await client.call("setText", { key: opts.key, text, clear });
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

  for (;;) {
    const tree = await dumpTree(client);
    const entry = AxSelect.first(tree.root, selector);
    if (!entry) {
      if (Date.now() >= deadline) throw new OpError("not_found", "no matching node");
      await sleep(120);
      continue;
    }
    const editable = AxSelect.editableTarget(entry);
    if (editable) {
      const res = await client.call("setText", { key: editable.key, text, clear });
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

export async function pressKey(client: BridgeClient, name: KeyName): Promise<{ name: KeyName }> {
  const res = await client.call("key", { name });
  checkResult(res);
  return { name };
}

export interface LaunchOptions {
  timeoutMs?: number;
}

export interface LaunchResult {
  pkg: string;
  ms: number;
}

/** Resolves a package label through the apps op, then launches by package. */
export async function launchApp(
  client: BridgeClient,
  target: string,
  opts: LaunchOptions = {},
): Promise<LaunchResult> {
  const timeoutMs = opts.timeoutMs ?? 10000;
  let pkg = target;
  if (!target.includes(".")) {
    const appsRes = await client.call("apps");
    checkResult(appsRes);
    const apps = appsFromValue(appsRes.value);
    const lowered = target.toLowerCase();
    const exact = apps.find((app) => app.label.toLowerCase() === lowered);
    const partial = apps.find((app) => app.label.toLowerCase().includes(lowered));
    const match = exact ?? partial;
    if (!match) throw new OpError("not_found", `no app label matches ${JSON.stringify(target)}`);
    pkg = match.pkg;
  }

  // The bridge enforces timeoutMs device-side; the HTTP deadline must outlast it.
  const res = await client.call("launch", { pkg, timeoutMs }, Math.max(15000, timeoutMs + 2000));
  checkResult(res);
  const value = res.value && typeof res.value === "object" ? (res.value as Record<string, unknown>) : {};
  const ms = typeof value.ms === "number" ? value.ms : res.ms;
  return { pkg, ms };
}

export async function screenshot(client: BridgeClient): Promise<{ png: string }> {
  const res = await client.call("screenshot");
  checkResult(res);
  if (!res.value || typeof res.value !== "object") {
    throw new OpError("bad_response", "screenshot op returned no value");
  }
  const png = (res.value as Record<string, unknown>).png;
  if (typeof png !== "string" || png === "") throw new OpError("bad_response", "screenshot op returned no png");
  return { png };
}
