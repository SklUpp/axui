import { BridgeClient } from "./client.ts";
import type {
  AppInfo,
  Bounds,
  Clicked,
  CommandResult,
  Condition,
  Expect,
  KeyName,
  Selector,
  TreeInfo,
  UiNode,
} from "./types.ts";

// shared/selector.js is an ES5 CommonJS module without type declarations.
// @ts-expect-error -- untyped shared ES5 module, typed below via AxSelectLib.
import AxSelectModule from "../shared/selector.js";

interface SelectorEntry {
  node: UiNode;
  key: string;
  depth: number;
  ancestors: UiNode[];
}

interface ClickTarget {
  node: UiNode;
  byCoord: boolean;
  point: [number, number] | null;
}

interface AxSelectLib {
  find(
    rootNode: UiNode,
    selector: Selector,
    opts?: { limit?: number },
  ): SelectorEntry[];
  first(rootNode: UiNode, selector: Selector): SelectorEntry | null;
  clickTarget(entry: SelectorEntry): ClickTarget | null;
  editableTarget(entry: SelectorEntry): UiNode | null;
}

const AxSelect = AxSelectModule as unknown as AxSelectLib;

export const POLL_MS = 120;

export interface FindOptions {
  tree?: TreeInfo;
  limit?: number;
}

export interface ScreenshotValue {
  png: string;
  width: number;
  height: number;
}

export interface CurrentApp {
  pkg: string;
  activity: string;
}

/** A device-level or bridge-level operation failed. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** Selector polling timed out. */
export class WaitTimeoutError extends ApiError {
  constructor(selector: Selector, timeoutMs: number) {
    super(`selector not found within ${timeoutMs}ms: ${JSON.stringify(selector)}`, "timeout");
    this.name = "WaitTimeoutError";
  }
}

export class NotFoundError extends ApiError {
  constructor(selector: Selector) {
    super(`no node matched ${JSON.stringify(selector)}`, "not_found");
    this.name = "NotFoundError";
  }
}

/** Thrown by the `exit(code)` script global. */
export class ExitSignal extends Error {
  constructor(readonly code: number) {
    super(`exit(${code})`);
    this.name = "ExitSignal";
  }
}

export interface ClickValue {
  clicked: Clicked;
  ms: number;
}

export function expectOf(node: UiNode): Expect {
  return { text: node.text, id: node.id, cls: node.cls, bounds: node.bounds };
}

function resultValue<T>(res: CommandResult, op: string): T {
  if (!res.ok) throw new ApiError(res.error ?? `${op} failed`, res.code ?? "device_error");
  return res.value as T;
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

/**
 * `launch` accepts a package or a human label. Labels are resolved through the
 * bridge's `apps` op (case-insensitive, exact before substring).
 */
async function resolvePackage(client: BridgeClient, app: string): Promise<string> {
  if (app.includes(".")) return app;
  const value = resultValue<{ apps: AppInfo[] }>(await client.call("apps"), "apps");
  const query = app.toLowerCase();
  const exact = value.apps.find((entry) => entry.label.toLowerCase() === query);
  if (exact) return exact.pkg;
  const partial = value.apps.find((entry) => entry.label.toLowerCase().includes(query));
  if (partial) return partial.pkg;

  const closest = value.apps
    .map((entry) => entry.label)
    .sort((a, b) => editDistance(a.toLowerCase(), query) - editDistance(b.toLowerCase(), query))
    .slice(0, 3);
  const hint = closest.length ? `; did you mean ${closest.join(", ")}?` : "";
  throw new ApiError(`no app matching "${app}"${hint}`, "not_found");
}

export function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, Math.max(0, ms));
  return promise;
}

export async function dumpTree(client: BridgeClient): Promise<TreeInfo> {
  const res = await client.call("tree");
  return resultValue<TreeInfo>(res, "tree");
}

function locateSimilar(tree: TreeInfo, old: UiNode): UiNode | null {
  const first = (cond: Condition): UiNode | null => {
    const entry = AxSelect.first(tree.root, [cond]);
    return entry ? entry.node : null;
  };
  if (old.id) {
    if (old.text) {
      const both = first({ id: old.id, text: old.text });
      if (both) return both;
    }
    const byId = first({ id: old.id });
    if (byId) return byId;
  }
  if (old.text) {
    const byText = first({ text: old.text });
    if (byText) return byText;
  }
  return first({ cls: old.cls, boundsInside: old.bounds });
}

export function locateByKey(root: UiNode, key: string): UiNode | null {
  const parts = key.split(".");
  if (parts[0] !== "0") return null;
  let cur = root;
  for (const part of parts.slice(1)) {
    const idx = Number(part);
    if (!Number.isInteger(idx) || idx < 0 || idx >= cur.children.length) return null;
    cur = cur.children[idx];
  }
  return cur;
}

/**
 * Immutable, chainable selector builder. Each extra call adds a field to the
 * current AND-group; a builder always evaluates to a single group.
 */
export class SelectorBuilder {
  constructor(
    private readonly client: BridgeClient,
    readonly sel: Selector = [{}],
  ) {}

  private with(patch: Condition): SelectorBuilder {
    const groups = this.sel.length ? this.sel.map((g) => ({ ...g })) : [{}];
    groups[groups.length - 1] = { ...groups[groups.length - 1], ...patch };
    return new SelectorBuilder(this.client, groups);
  }

  text(value: string): SelectorBuilder {
    return this.with({ text: value });
  }
  textContains(value: string): SelectorBuilder {
    return this.with({ textContains: value });
  }
  textMatches(source: string): SelectorBuilder {
    return this.with({ textMatches: source });
  }
  desc(value: string): SelectorBuilder {
    return this.with({ desc: value });
  }
  descContains(value: string): SelectorBuilder {
    return this.with({ descContains: value });
  }
  id(value: string): SelectorBuilder {
    return this.with({ id: value });
  }
  idContains(value: string): SelectorBuilder {
    return this.with({ idContains: value });
  }
  cls(value: string): SelectorBuilder {
    return this.with({ cls: value });
  }
  clsContains(value: string): SelectorBuilder {
    return this.with({ clsContains: value });
  }
  pkg(value: string): SelectorBuilder {
    return this.with({ pkg: value });
  }
  boundsSel(bounds: Bounds): SelectorBuilder {
    return this.with({ boundsInside: bounds });
  }
  clickable(): SelectorBuilder {
    return this.with({ clickable: true });
  }
  scrollable(): SelectorBuilder {
    return this.with({ scrollable: true });
  }
  editable(): SelectorBuilder {
    return this.with({ editable: true });
  }
  checked(): SelectorBuilder {
    return this.with({ checked: true });
  }
  enabled(): SelectorBuilder {
    return this.with({ enabled: true });
  }

  /** Dumps a fresh tree unless one is supplied, then returns every match. */
  async find(opts: FindOptions = {}): Promise<NodeHandle[]> {
    const tree = opts.tree ?? (await dumpTree(this.client));
    const entries = AxSelect.find(tree.root, this.sel, opts.limit === undefined ? {} : { limit: opts.limit });
    return entries.map((entry) => new NodeHandle(this.client, tree, entry.node));
  }

  async findOne(opts: FindOptions = {}): Promise<NodeHandle | null> {
    const found = await this.find({ tree: opts.tree, limit: 1 });
    return found.length ? found[0] : null;
  }

  async waitFor(timeoutMs: number): Promise<NodeHandle> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    for (;;) {
      const found = await this.findOne();
      if (found) return found;
      const left = deadline - Date.now();
      if (left <= 0) throw new WaitTimeoutError(this.sel, timeoutMs);
      await sleep(Math.min(POLL_MS, left));
    }
  }

  async exists(): Promise<boolean> {
    return (await this.findOne()) !== null;
  }

  async count(): Promise<number> {
    return (await this.find()).length;
  }

  async click(): Promise<Clicked> {
    const node = await this.findOne();
    if (!node) throw new NotFoundError(this.sel);
    return node.click();
  }

  async setText(text: string): Promise<void> {
    const node = await this.findOne();
    if (!node) throw new NotFoundError(this.sel);
    await node.setText(text);
  }
}

/**
 * A node bound to the tree it was found in. Keyed actions carry an `expect`
 * guard; on `stale_key` the handle re-dumps, re-locates and retries once.
 */
export class NodeHandle {
  constructor(
    private readonly client: BridgeClient,
    public tree: TreeInfo,
    public node: UiNode,
  ) {}

  private entry(): SelectorEntry | null {
    const entries = AxSelect.find(this.tree.root, [], { limit: Infinity });
    return entries.find((entry) => entry.node === this.node) ?? null;
  }

  private staleResult(): CommandResult {
    return { ok: false, code: "stale_key", error: "node is not in the current tree", ms: 0 };
  }

  private async clickOnce(long: boolean): Promise<CommandResult> {
    const entry = this.entry();
    if (!entry) return this.staleResult();
    const target = AxSelect.clickTarget(entry);
    if (!target) return this.staleResult();
    if (target.byCoord) {
      // An editable target must be focused; a keyed action is more reliable
      // than a bare tap (and lets the bridge reject a stale node).
      if (entry.node.editable) {
        return this.client.call("click", { key: entry.node.key, long, expect: expectOf(entry.node) });
      }
      const point = target.point ?? [0, 0];
      return this.client.call("click", { x: point[0], y: point[1], long });
    }
    return this.client.call("click", { key: target.node.key, long, expect: expectOf(target.node) });
  }

  private async relocate(): Promise<void> {
    const tree = await dumpTree(this.client);
    const node = locateSimilar(tree, this.node);
    if (!node) {
      throw new ApiError(`node ${this.node.key} disappeared after the screen changed`, "not_found");
    }
    this.tree = tree;
    this.node = node;
  }

  async click(long = false): Promise<Clicked> {
    let res = await this.clickOnce(long);
    if (!res.ok && res.code === "stale_key") {
      await this.relocate();
      res = await this.clickOnce(long);
    }
    return resultValue<ClickValue>(res, "click").clicked;
  }

  async longClick(): Promise<Clicked> {
    return this.click(true);
  }

  private async setTextOnce(text: string, clear: boolean): Promise<CommandResult> {
    const entry = this.entry();
    if (!entry) return this.staleResult();
    const editable = AxSelect.editableTarget(entry);
    if (editable) return this.client.call("setText", { key: editable.key, text, clear });

    const target = AxSelect.clickTarget(entry);
    if (target) {
      if (target.byCoord) {
        const point = target.point ?? [0, 0];
        await this.client.call("click", { x: point[0], y: point[1] });
      } else {
        await this.client.call("click", { key: target.node.key, expect: expectOf(target.node) });
      }
    }
    return this.client.call("setText", { text, clear });
  }

  async setText(text: string, clear = false): Promise<void> {
    let res = await this.setTextOnce(text, clear);
    if (!res.ok && res.code === "stale_key") {
      await this.relocate();
      res = await this.setTextOnce(text, clear);
    }
    if (!res.ok) throw new ApiError(res.error ?? "setText failed", res.code ?? "device_error");
  }

  bounds(): Bounds {
    return this.node.bounds;
  }
  id(): string {
    return this.node.id;
  }
  text(): string {
    return this.node.text;
  }
  desc(): string {
    return this.node.desc;
  }
  cls(): string {
    return this.node.cls;
  }
  pkg(): string {
    return this.node.pkg;
  }
  key(): string {
    return this.node.key;
  }
  index(): number {
    return this.node.idx;
  }
  clickable(): boolean {
    return this.node.clickable;
  }

  parent(): NodeHandle | null {
    const entry = this.entry();
    if (!entry || entry.ancestors.length === 0) return null;
    return new NodeHandle(this.client, this.tree, entry.ancestors[entry.ancestors.length - 1]);
  }

  children(): NodeHandle[] {
    return this.node.children.map((child) => new NodeHandle(this.client, this.tree, child));
  }

  /** Re-dumps and reports whether the same node can still be found. */
  async exists(): Promise<boolean> {
    const tree = await dumpTree(this.client);
    return locateSimilar(tree, this.node) !== null;
  }
}

export type SelectorInput = SelectorBuilder | Selector;

export function selectorBuilder(client: BridgeClient, input: SelectorInput): SelectorBuilder {
  return input instanceof SelectorBuilder ? input : new SelectorBuilder(client, input);
}

export interface ApiGlobals {
  tree(): Promise<TreeInfo>;
  launch(app: string, timeoutMs?: number): Promise<void>;
  currentPackage(): Promise<string>;
  currentActivity(): Promise<string>;
  click(x: number, y: number): Promise<Clicked>;
  longClick(x: number, y: number): Promise<Clicked>;
  press(x: number, y: number, ms: number): Promise<void>;
  swipe(x1: number, y1: number, x2: number, y2: number, ms?: number): Promise<void>;
  key(name: KeyName): Promise<void>;
  sleep(ms: number): Promise<void>;
  toast(message: string): void;
  screenshot(): Promise<ScreenshotValue>;
  exists(sel: SelectorInput): Promise<boolean>;
  waitFor(sel: SelectorInput, ms: number): Promise<NodeHandle>;
  log(...args: unknown[]): void;
  exit(code?: number): never;
}

export interface Api extends ApiGlobals {
  text(value: string): SelectorBuilder;
  textContains(value: string): SelectorBuilder;
  textMatches(source: string): SelectorBuilder;
  desc(value: string): SelectorBuilder;
  descContains(value: string): SelectorBuilder;
  id(value: string): SelectorBuilder;
  idContains(value: string): SelectorBuilder;
  cls(value: string): SelectorBuilder;
  clsContains(value: string): SelectorBuilder;
  pkg(value: string): SelectorBuilder;
  boundsSel(bounds: Bounds): SelectorBuilder;
  clickable(): SelectorBuilder;
  scrollable(): SelectorBuilder;
  editable(): SelectorBuilder;
  checked(): SelectorBuilder;
  enabled(): SelectorBuilder;
}

export interface ApiOptions {
  /** Where `log()` writes; defaults to stdout for `ax script`. */
  log?: (...args: unknown[]) => void;
}

/** Builds the global surface injected into user scripts (docs/PROTOCOL.md §6). */
export function createApi(client: BridgeClient, options: ApiOptions = {}): Api {
  const builder = (): SelectorBuilder => new SelectorBuilder(client, [{}]);
  const writeLog = options.log ?? ((...args: unknown[]) => console.log(...args));

  const waitForSelector = (sel: SelectorInput, ms: number): Promise<NodeHandle> =>
    selectorBuilder(client, sel).waitFor(ms);

  return {
    text: (value) => builder().text(value),
    textContains: (value) => builder().textContains(value),
    textMatches: (source) => builder().textMatches(source),
    desc: (value) => builder().desc(value),
    descContains: (value) => builder().descContains(value),
    id: (value) => builder().id(value),
    idContains: (value) => builder().idContains(value),
    cls: (value) => builder().cls(value),
    clsContains: (value) => builder().clsContains(value),
    pkg: (value) => builder().pkg(value),
    boundsSel: (bounds) => builder().boundsSel(bounds),
    clickable: () => builder().clickable(),
    scrollable: () => builder().scrollable(),
    editable: () => builder().editable(),
    checked: () => builder().checked(),
    enabled: () => builder().enabled(),

    tree: () => dumpTree(client),

    async launch(app, timeoutMs) {
      const pkg = await resolvePackage(client, app);
      const args = timeoutMs === undefined ? { pkg } : { pkg, timeoutMs };
      const callTimeout = timeoutMs === undefined ? undefined : Math.max(15000, timeoutMs + 2000);
      resultValue(
        callTimeout === undefined
          ? await client.call("launch", args)
          : await client.call("launch", args, callTimeout),
        "launch",
      );
    },

    async currentPackage() {
      const value = resultValue<CurrentApp>(await client.call("currentApp"), "currentApp");
      return value.pkg;
    },

    async currentActivity() {
      const value = resultValue<CurrentApp>(await client.call("currentApp"), "currentApp");
      return value.activity;
    },

    async click(x, y) {
      return resultValue<ClickValue>(await client.call("click", { x, y }), "click").clicked;
    },

    async longClick(x, y) {
      return resultValue<ClickValue>(await client.call("click", { x, y, long: true }), "click").clicked;
    },

    async press(x, y, ms) {
      resultValue(
        await client.call("gesture", {
          points: [
            [x, y],
            [x + 1, y],
          ],
          ms,
        }),
        "gesture",
      );
    },

    async swipe(x1, y1, x2, y2, ms) {
      resultValue(await client.call("swipe", { x1, y1, x2, y2, ms }), "swipe");
    },

    async key(name) {
      resultValue(await client.call("key", { name }), "key");
    },

    sleep,

    toast(message) {
      process.stderr.write(`${message}\n`);
    },

    async screenshot() {
      return resultValue<ScreenshotValue>(await client.call("screenshot"), "screenshot");
    },

    async exists(sel) {
      return selectorBuilder(client, sel).exists();
    },

    waitFor: waitForSelector,

    log(...args) {
      writeLog(...args);
    },

    exit(code = 0) {
      throw new ExitSignal(code);
    },
  };
}
