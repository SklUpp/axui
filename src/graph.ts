// Structural graph store, queries, and the bounded safe crawler.
// Design contract: docs/STRUCTURAL.md M2–M4. Only structural identities and
// static labels are persisted; bounds, transient text, tokens, and screenshots
// never reach disk.
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve as resolvePath, sep } from "node:path";
import type { BridgeClient } from "./client.ts";
import {
  checkResult,
  currentApp,
  dumpTree,
  expectOf,
  findByGid,
  idle,
  launchApp,
  listApps,
  resolveAppPackage,
  sleep,
} from "./ops.ts";
import { isPermissionPackage, permissionTarget } from "./recover.ts";
import { isCrawlerUnsafeLabel, sanitizeDeviceText } from "./safety.ts";
import { AxSelect } from "./select.ts";
import { roleOf } from "./screen.ts";
import type {
  Condition,
  Flow,
  FlowStep,
  GraphAction,
  GraphBuildOptions,
  GraphBuildResult,
  GraphDelta,
  GraphEdge,
  GraphFile,
  GraphFindHit,
  GraphNodeSummary,
  GraphPathStep,
  GraphScreen,
  Health,
  ScrollDirection,
  Selector,
  TreeInfo,
  UiNode,
} from "./types.ts";

export const GRAPH_SCHEMA = 1;
export const MAX_SCREENS = 200;
export const MAX_BYTES = 2 * 1024 * 1024;

function sha1(text: string): string {
  return createHash("sha1").update(text).digest("hex");
}

/** Graph directory: `AX_GRAPH_DIR`, else `$XDG_DATA_HOME/axui/graph`. */
export function graphDir(): string {
  const explicit = process.env.AX_GRAPH_DIR;
  if (explicit !== undefined && explicit !== "") return explicit;
  const base = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  return join(base, "axui", "graph");
}

/** Strict filename component: `[A-Za-z0-9._-]+`, no separators, fallback when empty. */
function sanitizeName(raw: string | undefined, fallback: string, maxLength = 80): string {
  const cleaned = (raw ?? "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  if (cleaned === "") return fallback;
  return cleaned.slice(0, maxLength).replace(/[-.]+$/g, "") || fallback;
}

/** Collision-resistant, bounded filename: `<safeDevice>__<safePkg>-<8hex>.json`. */
export function graphFilePath(deviceKey: string, pkg: string, dir = graphDir()): string {
  const digest = sha1(`${deviceKey}\u0000${pkg}`).slice(0, 8);
  const device = sanitizeName(deviceKey, "default", 64);
  const app = sanitizeName(pkg, "unknown", 64);
  return join(dir, `${device}__${app}-${digest}.json`);
}

function emptyGraph(device: string, pkg: string, appVersion?: string): GraphFile {
  const graph: GraphFile = { schema: GRAPH_SCHEMA, device, pkg, updatedAt: Date.now(), screens: [], edges: [] };
  if (appVersion !== undefined && appVersion !== "") graph.appVersion = appVersion;
  return graph;
}

/** Android app-sandbox root; its group bits are managed by the OS. */
function androidSandboxRoot(): string | undefined {
  const match = /^(\/data\/(?:data|user\/\d+)\/[^/]+\/files)(?:\/|$)/.exec(resolvePath(homedir()));
  return match?.[1];
}

/** The leaf graph directory must stay private to the current user. */
function assertLeafDir(entry: Stats, label: string): void {
  if (entry.isSymbolicLink() || !entry.isDirectory()) throw new Error(`unsafe graph directory ${label}`);
  const uid = process.getuid?.();
  if (uid !== undefined && entry.uid !== uid) throw new Error(`graph directory not owned by user: ${label}`);
  if ((entry.mode & 0o077) !== 0) throw new Error(`graph directory is group/world-accessible: ${label}`);
}

/** Ancestors may be standard 0755, but never group/world-writable or symlinked. */
function assertSafeAncestor(entry: Stats, label: string): void {
  if (entry.isSymbolicLink() || !entry.isDirectory()) throw new Error(`unsafe graph directory ${label}`);
  const mode = entry.mode & 0o7777;
  if (entry.uid === 0 && (mode & 0o1000) !== 0) return;
  const uid = process.getuid?.();
  if (uid !== undefined && entry.uid !== uid && entry.uid !== 0) {
    throw new Error(`graph ancestor not owned by user or root: ${label}`);
  }
  if ((mode & 0o022) !== 0) throw new Error(`graph ancestor is group/world-writable: ${label}`);
}

/** Walks `start` and every parent to `/`, stopping at an OS-sticky or app-sandbox root. */
function assertSafeAncestors(start: string): void {
  const sandbox = androidSandboxRoot();
  let cursor = start;
  for (;;) {
    const entry = lstatSync(cursor);
    if (sandbox !== undefined && cursor === sandbox) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) throw new Error(`unsafe graph directory ${cursor}`);
      return;
    }
    assertSafeAncestor(entry, cursor);
    if (cursor === sep) return;
    const parent = dirname(cursor);
    if (parent === cursor) return;
    cursor = parent;
  }
}

/** Verifies the leaf strictly, then every ancestor. */
function assertSafeDirChain(dir: string): void {
  const cleanDir = resolvePath(dir);
  assertLeafDir(lstatSync(cleanDir), cleanDir);
  assertSafeAncestors(dirname(cleanDir));
}

function assertSafeExistingDir(dir: string): void {
  assertSafeDirChain(dir);
}

function dirIsSafe(dir: string): boolean {
  try {
    assertSafeExistingDir(dir);
    return true;
  } catch {
    return false;
  }
}

function hasParentTraversal(path: string): boolean {
  return path.split(/[\\/]/).includes("..");
}

function assertNoParentTraversal(dir: string): void {
  if (dir.split(/[\\/]/).includes("..")) throw new Error(`unsafe graph directory ${dir}`);
}

/** Normalizes once, validates existing ancestors first, then creates missing 0700 segments. */
function ensureSafeGraphDir(dir: string): string {
  assertNoParentTraversal(dir);
  const cleanDir = resolvePath(dir);
  const missing: string[] = [];
  let cursor = cleanDir;
  for (;;) {
    try {
      const entry = lstatSync(cursor);
      if (entry.isSymbolicLink() || !entry.isDirectory()) throw new Error(`unsafe graph directory ${cursor}`);
      break;
    } catch (err) {
      if ((err as { code?: string }).code !== "ENOENT") throw err;
      missing.push(cursor);
      const parent = dirname(cursor);
      if (parent === cursor) throw err;
      cursor = parent;
    }
  }
  // Never create anything until every existing ancestor is trusted.
  assertSafeAncestors(cursor);
  for (const created of missing.reverse()) {
    mkdirSync(created, { mode: 0o700 });
    chmodSync(created, 0o700);
  }
  assertSafeDirChain(cleanDir);
  return cleanDir;
}

function strings(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((entry): entry is string => typeof entry === "string") : [];
}

function finite(raw: unknown, fallback: number): number {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : fallback;
}

function normalizeNodes(raw: unknown): GraphNodeSummary[] {
  if (!Array.isArray(raw)) return [];
  const nodes: GraphNodeSummary[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.gid !== "string" || typeof rec.cls !== "string") continue;
    const node: GraphNodeSummary = {
      gid: rec.gid,
      role: (typeof rec.role === "string" ? rec.role : "unknown") as GraphNodeSummary["role"],
      cls: rec.cls,
      id: typeof rec.id === "string" ? rec.id : "",
      clickable: rec.clickable === true,
      longClickable: rec.longClickable === true,
      scrollable: rec.scrollable === true,
      editable: rec.editable === true,
      depth: finite(rec.depth, 0),
    };
    if (typeof rec.label === "string" && rec.label !== "") node.label = rec.label;
    if (typeof rec.desc === "string" && rec.desc !== "") node.desc = rec.desc;
    nodes.push(node);
  }
  return nodes;
}

function normalizeAction(raw: unknown): GraphAction | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const rec = raw as Record<string, unknown>;
  switch (rec.kind) {
    case "launch":
      return typeof rec.pkg === "string" ? { kind: "launch", pkg: rec.pkg } : undefined;
    case "click":
      return typeof rec.gid === "string" ? { kind: "click", gid: rec.gid } : undefined;
    case "long":
      return typeof rec.gid === "string" ? { kind: "long", gid: rec.gid } : undefined;
    case "scroll": {
      const dir = scrollDirection(typeof rec.dir === "string" ? rec.dir : undefined);
      const container = typeof rec.containerGid === "string" ? rec.containerGid : undefined;
      return container === undefined ? { kind: "scroll", dir } : { kind: "scroll", dir, containerGid: container };
    }
    case "key":
      return { kind: "key", name: rec.name === "home" ? "home" : "back" };
    case "type":
      return typeof rec.gid === "string" ? { kind: "type", gid: rec.gid } : undefined;
    default:
      return undefined;
  }
}

function normalizeEdges(raw: unknown): GraphEdge[] {
  if (!Array.isArray(raw)) return [];
  const edges: GraphEdge[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.from !== "string" || typeof rec.to !== "string") continue;
    if (!rec.action || typeof rec.action !== "object") continue;
    const action = normalizeAction(rec.action);
    if (action === undefined) continue;
    const edge: GraphEdge = {
      from: rec.from,
      to: rec.to,
      action,
      seen: finite(rec.seen, 0),
      ok: finite(rec.ok, 0),
      lastSeen: finite(rec.lastSeen, 0),
    };
    if (rec.delta && typeof rec.delta === "object") {
      const delta = rec.delta as Record<string, unknown>;
      edge.delta = { added: strings(delta.added), removed: strings(delta.removed) };
    }
    const guards = strings(rec.guards);
    if (guards.length > 0) edge.guards = guards;
    if (typeof rec.appVersion === "string" && rec.appVersion !== "") edge.appVersion = rec.appVersion;
    if (typeof rec.device === "string" && rec.device !== "") edge.device = rec.device;
    edges.push(edge);
  }
  return edges;
}

function normalizeGraph(raw: unknown): GraphFile | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const rec = raw as Record<string, unknown>;
  if (rec.schema !== GRAPH_SCHEMA) return undefined;
  if (typeof rec.device !== "string" || typeof rec.pkg !== "string") return undefined;
  const screens: GraphScreen[] = [];
  if (Array.isArray(rec.screens)) {
    for (const item of rec.screens) {
      if (!item || typeof item !== "object") continue;
      const entry = item as Record<string, unknown>;
      if (
        typeof entry.id !== "string" ||
        typeof entry.fingerprint !== "string" ||
        typeof entry.pkg !== "string" ||
        typeof entry.activity !== "string"
      ) {
        continue;
      }
      const screen: GraphScreen = {
        id: entry.id,
        fingerprint: entry.fingerprint,
        pkg: entry.pkg,
        activity: entry.activity,
        windowType: finite(entry.windowType, 0),
        labels: strings(entry.labels),
        nodes: normalizeNodes(entry.nodes),
        seen: finite(entry.seen, 0),
        lastSeen: finite(entry.lastSeen, 0),
      };
      const variants = strings(entry.variants);
      if (variants.length > 0) screen.variants = variants;
      screens.push(screen);
    }
  }
  const graph: GraphFile = {
    schema: GRAPH_SCHEMA,
    device: rec.device,
    pkg: rec.pkg,
    updatedAt: finite(rec.updatedAt, 0),
    screens,
    edges: normalizeEdges(rec.edges),
  };
  if (typeof rec.appVersion === "string" && rec.appVersion !== "") graph.appVersion = rec.appVersion;
  return graph;
}

export interface GraphFileLoadOptions {
  deviceKey?: string;
  pkg?: string;
  appVersion?: string;
  onWarn?: (msg: string) => void;
}

/**
 * Reads one graph file. Missing/corrupt/old-schema files and a changed
 * non-empty appVersion yield an empty graph instead of failing automation.
 */
/** Single hardened descriptor read used by load, list, and prune. */
function readSafeGraphFile(filePath: string, dir: string): string | undefined {
  if (hasParentTraversal(filePath) || hasParentTraversal(dir)) return undefined;
  const cleanPath = resolvePath(filePath);
  const cleanDir = resolvePath(dir);
  if (dirname(cleanPath) !== cleanDir) return undefined;
  try {
    assertSafeExistingDir(cleanDir);
  } catch {
    return undefined;
  }
  let fd: number | undefined;
  try {
    fd = openSync(
      cleanPath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_BYTES) return undefined;
    const chunks: Buffer[] = [];
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let total = 0;
    for (;;) {
      const read = readSync(fd, chunk, 0, chunk.length, null);
      if (read <= 0) break;
      total += read;
      if (total > MAX_BYTES) return undefined;
      chunks.push(Buffer.from(chunk.subarray(0, read)));
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Nothing to recover here.
      }
    }
  }
}

function readGraphFile(path: string, opts: GraphFileLoadOptions, dir = dirname(path)): GraphFile {
  const fallback = (): GraphFile => emptyGraph(opts.deviceKey ?? "", opts.pkg ?? "", opts.appVersion);
  if (hasParentTraversal(path) || hasParentTraversal(dir)) return fallback();
  const cleanPath = resolvePath(path);
  const cleanDir = resolvePath(dir);
  const text = readSafeGraphFile(cleanPath, cleanDir);
  if (text === undefined) return fallback();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    opts.onWarn?.(`ignoring malformed graph ${cleanPath}: ${err instanceof Error ? err.message : String(err)}`);
    return fallback();
  }
  const graph = normalizeGraph(parsed);
  if (graph === undefined) {
    opts.onWarn?.(`ignoring malformed graph ${cleanPath}`);
    return fallback();
  }
  if (
    (opts.deviceKey !== undefined && graph.device !== opts.deviceKey) ||
    (opts.pkg !== undefined && graph.pkg !== opts.pkg)
  ) {
    opts.onWarn?.(`ignoring graph with mismatched identity ${cleanPath}`);
    return fallback();
  }
  if (opts.appVersion !== undefined && opts.appVersion !== "" && graph.appVersion !== opts.appVersion) {
    // An unversioned cache is just as stale as one from another version.
    return emptyGraph(graph.device, graph.pkg, opts.appVersion);
  }
  if (opts.appVersion !== undefined && opts.appVersion !== "") graph.appVersion = opts.appVersion;
  return graph;
}

/** Reads one graph file; explicit identity is used when the file is missing. */
export function loadGraph(path: string, opts?: GraphFileLoadOptions): GraphFile;
/** Convenience key form: resolves the file name from sanitized device/app keys. */
export function loadGraph(deviceKey: string, pkg: string, opts?: GraphLoadOptions): GraphFile;
export function loadGraph(
  first: string,
  second?: string | GraphFileLoadOptions,
  third: GraphLoadOptions = {},
): GraphFile {
  if (typeof second === "string") {
    const path = graphFilePath(first, second, third.dir ?? graphDir());
    return readGraphFile(
      path,
      {
        deviceKey: first,
        pkg: second,
        appVersion: third.appVersion,
        onWarn: third.onWarn,
      },
      third.dir ?? graphDir(),
    );
  }
  return readGraphFile(first, second ?? {});
}

export interface GraphLoadOptions {
  dir?: string;
  appVersion?: string;
  onWarn?: (msg: string) => void;
}

/** Loads the graph for a sanitized `(deviceKey, pkg)` pair. */
export function loadGraphByKeys(deviceKey: string, pkg: string, opts: GraphLoadOptions = {}): GraphFile {
  const dir = opts.dir ?? graphDir();
  const path = graphFilePath(deviceKey, pkg, dir);
  return readGraphFile(path, { deviceKey, pkg, appVersion: opts.appVersion, onWarn: opts.onWarn }, dir);
}

function evictOldestScreen(graph: GraphFile): void {
  if (graph.screens.length === 0) return;
  let oldest = 0;
  for (let i = 1; i < graph.screens.length; i += 1) {
    const candidate = graph.screens[i];
    const current = graph.screens[oldest];
    if (candidate && current && candidate.lastSeen < current.lastSeen) oldest = i;
  }
  const [removed] = graph.screens.splice(oldest, 1);
  if (removed === undefined) return;
  graph.edges = graph.edges.filter((edge) => edge.from !== removed.id && edge.to !== removed.id);
}

/** Applies screen-count and byte caps, evicting the least recently seen screens. */
function graphBytes(graph: GraphFile): number {
  return Buffer.byteLength(JSON.stringify(graph));
}

function capGraph(graph: GraphFile): void {
  while (graph.screens.length > MAX_SCREENS) evictOldestScreen(graph);
  const ids = new Set(graph.screens.map((screen) => screen.id));
  graph.edges = graph.edges.filter((edge) => ids.has(edge.from) && ids.has(edge.to));
  while (graph.screens.length > 0 && graphBytes(graph) > MAX_BYTES) evictOldestScreen(graph);
  while (graph.edges.length > 0 && graphBytes(graph) > MAX_BYTES) {
    let oldest = 0;
    for (let i = 1; i < graph.edges.length; i += 1) {
      const edge = graph.edges[i];
      const current = graph.edges[oldest];
      if (edge && current && edge.lastSeen < current.lastSeen) oldest = i;
    }
    graph.edges.splice(oldest, 1);
  }
  if (graphBytes(graph) > MAX_BYTES) throw new Error("graph exceeds MAX_BYTES after eviction");
}

export interface GraphSaveOptions {
  dir?: string;
  /** Keep vetted static UI labels; default strips all persisted UI text. */
  persistLabels?: boolean;
}

/** Removes any UI text that may have been loaded from a legacy label-enabled graph. */
function stripUiText(graph: GraphFile): void {
  for (const screen of graph.screens) {
    screen.labels = [];
    for (const node of screen.nodes) {
      delete node.label;
      delete node.desc;
    }
  }
  for (const edge of graph.edges) delete edge.guards;
}

/** Atomically writes a graph (0600, temp + rename) after applying caps. */
export function saveGraph(graph: GraphFile, opts: GraphSaveOptions = {}): string {
  if (opts.persistLabels !== true) stripUiText(graph);
  graph.updatedAt = Date.now();
  capGraph(graph);
  const dir = ensureSafeGraphDir(opts.dir ?? graphDir());
  const path = graphFilePath(graph.device, graph.pkg, dir);
  try {
    const existing = lstatSync(path);
    if (existing.isSymbolicLink()) throw new Error(`refusing symlink graph file ${path}`);
  } catch (err) {
    if ((err as { code?: string }).code !== "ENOENT") throw err;
  }
  const tmp = join(dir, `.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`);
  let fd: number | undefined;
  let created = false;
  try {
    fd = openSync(
      tmp,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    created = true;
    fchmodSync(fd, 0o600);
    writeFileSync(fd, Buffer.from(JSON.stringify(graph)));
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, path);
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Already closed by writeFileSync failure.
      }
    }
    if (created) {
      try {
        unlinkSync(tmp);
      } catch {
        // Never created or already renamed.
      }
    }
    throw err;
  }
  return path;
}

export interface GraphListEntry {
  path: string;
  device: string;
  pkg: string;
  appVersion?: string;
  screens: number;
  edges: number;
  updatedAt: number;
}

/** Lists readable graph files in `dir`. */
export function listGraphs(dir = graphDir()): GraphListEntry[] {
  if (hasParentTraversal(dir)) return [];
  const cleanDir = resolvePath(dir);
  if (!dirIsSafe(cleanDir)) return [];
  let names: string[];
  try {
    names = readdirSync(cleanDir);
  } catch {
    return [];
  }
  const entries: GraphListEntry[] = [];
  for (const name of names.sort()) {
    if (!name.endsWith(".json")) continue;
    const path = join(cleanDir, name);
    try {
      const text = readSafeGraphFile(path, cleanDir);
      if (text === undefined) continue;
      const graph = normalizeGraph(JSON.parse(text));
      if (graph === undefined) continue;
      const entry: GraphListEntry = {
        path,
        device: graph.device,
        pkg: graph.pkg,
        screens: graph.screens.length,
        edges: graph.edges.length,
        updatedAt: graph.updatedAt,
      };
      if (graph.appVersion !== undefined) entry.appVersion = graph.appVersion;
      entries.push(entry);
    } catch {
      continue;
    }
  }
  return entries.sort((a, b) => a.pkg.localeCompare(b.pkg) || a.device.localeCompare(b.device));
}

function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error("aborted"));
  return new Promise<T>((resolvePromise, reject) => {
    const abort = (): void => reject(new Error("aborted"));
    signal.addEventListener("abort", abort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolvePromise(value);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(err);
      },
    );
  });
}

export async function resolveDeviceKey(
  client: BridgeClient,
  opts: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<string> {
  const ms = Math.max(1, Math.min(opts.timeoutMs ?? 1500, 1500));
  const signal = opts.signal ?? AbortSignal.timeout(ms);
  try {
    const health = await raceAbort(client.health(ms), signal);
    return deviceKeyFromHealth(health);
  } catch {
    return "default";
  }
}

/** Stable device label from a health payload; "default" means discovery failed. */
function deviceKeyFromHealth(health: Health): string {
  const agent = health.agent;
  const brand = typeof agent.brand === "string" && agent.brand !== "" ? agent.brand : agent.manufacturer;
  const model = typeof agent.model === "string" ? agent.model : "";
  const sdk = typeof agent.sdk === "number" && Number.isFinite(agent.sdk) ? `sdk${agent.sdk}` : "";
  const key = [brand, model, sdk].filter((part): part is string => typeof part === "string" && part !== "").join("-");
  return sanitizeName(key, "default");
}

export async function resolveAppVersion(
  client: BridgeClient,
  pkg: string,
  opts: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<string | undefined> {
  const ms = Math.max(1, Math.min(opts.timeoutMs ?? 15_000, 15_000));
  const signal = opts.signal ?? AbortSignal.timeout(ms);
  try {
    const apps = await listApps(client, { timeoutMs: ms, signal });
    const app = apps.find((entry) => entry.pkg === pkg);
    if (app === undefined) return undefined;
    return `${app.versionCode ?? ""}:${app.versionName ?? ""}`;
  } catch {
    return undefined;
  }
}

export function isBlockedPkg(pkg: string | undefined): boolean {
  if (pkg === undefined || pkg === "") return true;
  if (pkg === "com.android.systemui" || /systemui/i.test(pkg)) return true;
  return pkg !== "com.miui.securitycenter" && isPermissionPackage(pkg);
}

export function isBlockedTree(tree: TreeInfo): boolean {
  if (isBlockedPkg(tree.pkg)) return true;
  if (tree.pkg === "com.miui.securitycenter") {
    return permissionTarget(tree) !== null || /permission/i.test(tree.activity);
  }
  return false;
}

const MAX_STORED_LABEL = 32;

/** Password fields, editors, and secret-looking ids must never reach disk. */
function isPrivateNode(node: UiNode): boolean {
  if (node.editable) return true;
  return /password|passcode|passwd|otp|token|secret/i.test(`${node.id} ${node.cls}`);
}

function isInteractiveNode(node: UiNode): boolean {
  return node.clickable || node.longClickable || node.checkable;
}

function isToggleNode(node: UiNode): boolean {
  const role = roleOf(node);
  return node.checkable || role === "switch" || role === "check" || role === "radio";
}

/** Static control names only: short, no contact/URL/code-like content. */
function safeStaticLabel(value: string): string | undefined {
  const label = sanitizeDeviceText(value);
  if (label === "" || label.length > MAX_STORED_LABEL) return undefined;
  if (label.includes("@") || label.includes("://") || /\d{4,}/.test(label)) return undefined;
  if (label.split(/\s+/).filter(Boolean).length > 3) return undefined;
  return label;
}

function isSuppressedLabel(label: string, suppressHashes?: ReadonlySet<string>): boolean {
  if (suppressHashes === undefined || suppressHashes.size === 0) return false;
  if (suppressHashes.has(sha1(label)) || suppressHashes.has(sha1(label.toLowerCase()))) return true;
  for (const token of label.toLowerCase().split(/[\s:;,.!?/\\|()[\]{}<>"']+/).filter((t) => t.length >= 3)) {
    if (suppressHashes.has(sha1(token))) return true;
  }
  return false;
}

/** Persisted labels are limited to interactive, non-secret control names. */
function staticLabel(
  node: UiNode,
  insideScrollable: boolean,
  suppressHashes?: ReadonlySet<string>,
): string | undefined {
  if (!isInteractiveNode(node) || isPrivateNode(node)) return undefined;
  const role = roleOf(node);
  if (role === "edit") return undefined;
  if (insideScrollable) return undefined;
  const label = safeStaticLabel(node.text) ?? safeStaticLabel(node.desc);
  if (label !== undefined && isSuppressedLabel(label, suppressHashes)) return undefined;
  return label;
}
interface ScreenIdentity {
  id: string;
  fingerprint: string;
  labels: string[];
}

/** Structural (or label-aware when enabled) screen fingerprint. */
export function screenFingerprint(tree: TreeInfo, persistLabels = false): string {
  return screenIdentity(tree, persistLabels).fingerprint;
}

/** Stored graph screen identity (`sha1(pkg|activity|fingerprint)`). */
export function graphScreenIdOf(tree: TreeInfo, persistLabels = false): string {
  return screenIdentity(tree, persistLabels).id;
}

/** Fingerprint = ordered (depth,role,id) skeleton + sorted optional static labels. */
function screenIdentity(
  tree: TreeInfo,
  persistLabels = false,
  suppressHashes?: ReadonlySet<string>,
): ScreenIdentity {
  const parts: string[] = [];
  const labels = new Set<string>();
  const walk = (node: UiNode, insideScrollable: boolean): void => {
    parts.push(`${node.depth}:${roleOf(node)}:${node.id}`);
    const label = persistLabels ? staticLabel(node, insideScrollable, suppressHashes) : undefined;
    if (label !== undefined) labels.add(label);
    const childInside = insideScrollable || node.scrollable;
    for (const child of node.children) walk(child, childInside);
  };
  walk(tree.root, false);
  const labelList = [...labels].sort();
  const fingerprint = sha1(`${parts.join("\u001f")}\u001e${labelList.join("\u001f")}`).slice(0, 12);
  return {
    id: sha1(`${tree.pkg}|${tree.activity}|${fingerprint}`).slice(0, 12),
    fingerprint,
    labels: labelList,
  };
}

function nodeSummary(
  node: UiNode,
  insideScrollable: boolean,
  persistLabels: boolean,
  suppressHashes?: ReadonlySet<string>,
): GraphNodeSummary {
  const summary: GraphNodeSummary = {
    gid: node.gid,
    role: roleOf(node),
    cls: node.cls,
    id: node.id,
    clickable: node.clickable,
    longClickable: node.longClickable,
    scrollable: node.scrollable,
    editable: node.editable,
    depth: node.depth,
  };
  if (persistLabels) {
    const label = staticLabel(node, insideScrollable, suppressHashes);
    if (label !== undefined) summary.label = label;
  }
  return summary;
}

function summarizeTree(
  tree: TreeInfo,
  persistLabels = false,
  suppressHashes?: ReadonlySet<string>,
): GraphNodeSummary[] {
  const nodes: GraphNodeSummary[] = [];
  const walk = (node: UiNode, insideScrollable: boolean): void => {
    nodes.push(nodeSummary(node, insideScrollable, persistLabels, suppressHashes));
    const childInside = insideScrollable || node.scrollable;
    for (const child of node.children) walk(child, childInside);
  };
  walk(tree.root, false);
  return nodes;
}

function sameGids(nodes: GraphNodeSummary[], fresh: GraphNodeSummary[]): boolean {
  const a = nodes.map((node) => node.gid).filter((gid) => gid !== "").sort();
  const b = fresh.map((node) => node.gid).filter((gid) => gid !== "").sort();
  if (a.length !== b.length || a.length === 0) return false;
  return a.every((gid, index) => gid === b[index]);
}

/**
 * Adds or refreshes a screen's summaries in `graph`; returns the stored screen.
 * Screens with a shifted label-only fingerprint are recorded as variants when
 * their gid set still matches, instead of creating a duplicate screen.
 */
export interface RecordScreenOptions {
  /** Persist vetted static control labels; default stores structure only. */
  persistLabels?: boolean;
  /** In-memory SHA-1 hashes of recently typed inputs to avoid persisting echoed secrets. */
  suppressHashes?: ReadonlySet<string>;
  /** Allow storing a destination screen from another non-blocked package in this graph. */
  allowCrossPkg?: boolean;
}

export function recordScreen(
  graph: GraphFile,
  tree: TreeInfo,
  opts: RecordScreenOptions = {},
): GraphScreen | undefined {
  if (tree.pkg === "" || isBlockedTree(tree)) return undefined;
  if (opts.allowCrossPkg !== true && tree.pkg !== graph.pkg) return undefined;
  const persistLabels = opts.persistLabels === true;
  const identity = screenIdentity(tree, persistLabels, opts.suppressHashes);
  const nodes = summarizeTree(tree, persistLabels, opts.suppressHashes);
  const now = Date.now();
  let screen = graph.screens.find((entry) => entry.id === identity.id);
  if (screen === undefined) {
    screen = graph.screens.find(
      (entry) => entry.pkg === tree.pkg && entry.activity === tree.activity && sameGids(entry.nodes, nodes),
    );
    if (screen !== undefined) {
      screen.variants ??= [];
      if (!screen.variants.includes(identity.fingerprint)) screen.variants.push(identity.fingerprint);
    } else {
      screen = {
        id: identity.id,
        fingerprint: identity.fingerprint,
        pkg: tree.pkg,
        activity: tree.activity,
        windowType: 0,
        labels: identity.labels,
        nodes,
        seen: 0,
        lastSeen: now,
      };
      graph.screens.push(screen);
    }
  }
  screen.seen += 1;
  screen.lastSeen = now;
  screen.nodes = nodes;
  if (!persistLabels || screen.id === identity.id) screen.labels = identity.labels;
  graph.updatedAt = now;
  return screen;
}

function roleSet(tree: TreeInfo): Set<string> {
  const roles = new Set<string>();
  const walk = (node: UiNode): void => {
    roles.add(roleOf(node));
    for (const child of node.children) walk(child);
  };
  walk(tree.root);
  return roles;
}

function deltaOf(before: TreeInfo, after: TreeInfo): GraphDelta {
  const beforeRoles = roleSet(before);
  const afterRoles = roleSet(after);
  return {
    added: [...afterRoles].filter((role) => !beforeRoles.has(role)).sort(),
    removed: [...beforeRoles].filter((role) => !afterRoles.has(role)).sort(),
  };
}

const DISMISS_LABELS = new Set([
  "ok",
  "okay",
  "close",
  "dismiss",
  "cancel",
  "allow",
  "deny",
  "got it",
  "continue",
  "agree",
  "accept",
  "хорошо",
  "продолжить",
  "отмена",
  "закрыть",
  "разрешить",
  "запретить",
]);

/** Only short allowlisted dismiss-button labels, never dialog body text. */
function dismissLabels(tree: TreeInfo): string[] {
  const labels = new Set<string>();
  const walk = (node: UiNode, inDialog: boolean): void => {
    const dialog = inDialog || roleOf(node) === "dialog";
    if (dialog && node.clickable) {
      const label = (node.text || node.desc).trim();
      if (label.length <= 24 && DISMISS_LABELS.has(label.toLowerCase())) labels.add(label);
    }
    for (const child of node.children) walk(child, dialog);
  };
  walk(tree.root, false);
  return [...labels].sort().slice(0, 5);
}

function guardsOf(before: TreeInfo, after: TreeInfo, suppressHashes?: ReadonlySet<string>): string[] {
  const prior = new Set(dismissLabels(before));
  return dismissLabels(after).filter((label) => !prior.has(label) && !isSuppressedLabel(label, suppressHashes));
}

function scrollDirection(value: string | undefined): ScrollDirection {
  return value === "backward" || value === "left" || value === "right" || value === "forward" ? value : "forward";
}

function selectorGid(tree: TreeInfo, selector: Selector | undefined): string | undefined {
  if (selector === undefined) return undefined;
  return AxSelect.first(tree.root, selector)?.node.gid;
}

function actionOf(step: GraphTransitionStep, before: TreeInfo, after: TreeInfo): GraphAction {
  const kind = step.action.trim().toLowerCase();
  const gid = step.gid ?? selectorGid(before, step.selector) ?? "";
  if (kind === "launch") return { kind: "launch", pkg: step.target ?? after.pkg };
  if (kind === "long" || kind === "longclick" || kind === "long-click") return { kind: "long", gid };
  if (kind === "scroll" || kind === "swipe") {
    return gid === ""
      ? { kind: "scroll", dir: scrollDirection(step.target) }
      : { kind: "scroll", dir: scrollDirection(step.target), containerGid: gid };
  }
  if (kind === "key" || kind === "back" || kind === "home") {
    return { kind: "key", name: step.target === "home" || kind === "home" ? "home" : "back" };
  }
  if (kind === "type" || kind === "settext" || kind === "set-text") {
    return { kind: "type", gid };
  }
  return { kind: "click", gid };
}

function edgeKey(edge: Pick<GraphEdge, "from" | "to" | "action">): string {
  return `${edge.from}\u0000${edge.to}\u0000${JSON.stringify(edge.action)}`;
}

export interface GraphTransitionStep {
  /** `click`, `long`, `scroll`, `key`, `type`, or `launch` (case-insensitive). */
  action: string;
  selector?: Selector;
  target?: string;
  gid?: string;
  label?: string;
}

export interface GraphRecorderOptions {
  enabled?: boolean;
  deviceKey?: string;
  dir?: string;
  onWarn?: (msg: string) => void;
  /** Absolute epoch deadline; device and version lookups are capped by it. */
  deadline?: number;
  /** Persist vetted static UI labels; default stores structure only. */
  persistLabels?: boolean;
  /** Share the device/version/loaded-graph cache across recorders for the same client; default true. */
  sharedCache?: boolean;
}

export interface GraphRecorder {
  recordScreen(tree: TreeInfo): Promise<GraphScreen | undefined>;
  recordTransition(beforeTree: TreeInfo, afterTree: TreeInfo, step: GraphTransitionStep): Promise<void>;
  /** Returns the cached/loaded graph for pkg without creating empty disk files. */
  peekGraph(pkg: string): Promise<GraphFile | undefined>;
  /** Registers typed text (hashed only in RAM) so echoed controls never persist under persistLabels. */
  noteInput(text: string): void;
  /** True when every cached graph was written successfully. */
  flush(): Promise<boolean>;
}
function transitionIsMeaningful(step: GraphTransitionStep): boolean {
  return step.selector !== undefined || step.gid !== undefined || step.target !== undefined || step.label !== undefined;
}

interface CachedClientGraph {
  graph: GraphFile;
  /** File mtime when loaded/saved, or null while the file has never existed. */
  mtimeMs: number | null;
}

interface ClientGraphCache {
  /** Cleared on failed discovery so the next call retries instead of pinning a fallback. */
  deviceKey?: Promise<string>;
  graphs: Map<string, CachedClientGraph>;
}

/** Warm per-client cache so MCP/REPL calls reuse one discovery and one file read. */
const clientGraphCaches = new WeakMap<BridgeClient, ClientGraphCache>();

function graphCacheKey(dir: string, device: string, pkg: string): string {
  return `${dir}\u0000${device}\u0000${pkg}`;
}

function graphMtimeMs(device: string, pkg: string, dir: string): number | null {
  try {
    const stat = statSync(graphFilePath(device, pkg, dir));
    // NaN never matches a cached mtime, so a replaced non-file path is invalidated.
    return stat.isFile() ? stat.mtimeMs : Number.NaN;
  } catch {
    return null;
  }
}

function newClientGraphCache(deviceKey?: string): ClientGraphCache {
  return {
    ...(deviceKey === undefined ? {} : { deviceKey: Promise.resolve(deviceKey) }),
    graphs: new Map(),
  };
}

function clientGraphCache(
  client: BridgeClient,
  opts: { deviceKey?: string; sharedCache?: boolean },
): ClientGraphCache {
  // An explicit device must never leak into the shared per-client cache.
  if (opts.sharedCache === false || opts.deviceKey !== undefined) {
    return newClientGraphCache(opts.deviceKey);
  }
  let cache = clientGraphCaches.get(client);
  if (cache === undefined) {
    cache = newClientGraphCache();
    clientGraphCaches.set(client, cache);
  }
  return cache;
}

function clientDeviceKey(
  client: BridgeClient,
  cache: ClientGraphCache,
  deadline?: number,
): Promise<string> {
  if (cache.deviceKey !== undefined) return cache.deviceKey;
  const ms = deadline === undefined ? 500 : Math.max(1, Math.min(500, deadline - Date.now()));
  if (typeof client.health !== "function") return Promise.resolve("default");
  const probe = client
    .health(ms)
    .then((health) => {
      const key = deviceKeyFromHealth(health);
      // "default" is the failure label; never keep it across calls.
      if (key === "default") cache.deviceKey = undefined;
      return key;
    })
    .catch(() => {
      // Includes malformed health payloads that make derivation throw.
      cache.deviceKey = undefined;
      return "default";
    });
  cache.deviceKey = probe;
  return probe;
}

/** Throws on a bridge failure (unlike resolveAppVersion) so the caller can retry later. */
async function fetchAppVersion(
  client: BridgeClient,
  pkg: string,
  timeoutMs: number,
): Promise<string | undefined> {
  const apps = await listApps(client, { timeoutMs });
  const app = apps.find((entry) => entry.pkg === pkg);
  if (app === undefined) return undefined;
  return `${app.versionCode ?? ""}:${app.versionName ?? ""}`;
}

/** Per-recorder version cache: one `apps()` per run, fresh on every new run. */
function clientAppVersion(
  client: BridgeClient,
  versions: Map<string, Promise<string | undefined>>,
  pkg: string,
  deadline?: number,
): Promise<string | undefined> {
  let version = versions.get(pkg);
  if (version === undefined) {
    const ms = deadline === undefined ? 800 : Math.max(1, Math.min(800, deadline - Date.now()));
    version = fetchAppVersion(client, pkg, ms).catch(() => {
      // Transport failures must not poison the run cache; retry on the next call.
      versions.delete(pkg);
      return undefined;
    });
    versions.set(pkg, version);
  }
  return version;
}

function loadCachedGraph(
  cache: ClientGraphCache,
  dir: string,
  device: string,
  pkg: string,
  appVersion: string | undefined,
  onWarn?: (msg: string) => void,
): GraphFile {
  const key = graphCacheKey(dir, device, pkg);
  const entry = cache.graphs.get(key);
  const diskMtime = graphMtimeMs(device, pkg, dir);
  // Disk truth first: an externally updated file must be reloaded before any
  // in-memory version mismatch can replace it with an empty graph.
  if (entry !== undefined && diskMtime === entry.mtimeMs) {
    const versionChanged =
      appVersion !== undefined &&
      appVersion !== "" &&
      entry.graph.appVersion !== appVersion;
    if (!versionChanged) return entry.graph;
    const graph = emptyGraph(entry.graph.device, entry.graph.pkg, appVersion);
    cache.graphs.set(key, { graph, mtimeMs: diskMtime });
    return graph;
  }
  if (entry !== undefined) cache.graphs.delete(key);
  const graph = loadGraphByKeys(device, pkg, { dir, appVersion, onWarn });
  cache.graphs.set(key, { graph, mtimeMs: graphMtimeMs(device, pkg, dir) });
  return graph;
}

/**
 * Returns the warm cached graph for `pkg` on this client, loading from disk
 * only when nothing is cached or the file changed externally. `appVersion`
 * lets callers skip the `apps` lookup when they already know it.
 */
export async function peekClientGraph(
  client: BridgeClient,
  pkg: string,
  opts: GraphRecorderOptions & { appVersion?: string } = {},
): Promise<GraphFile | undefined> {
  if (opts.enabled === false || pkg === "" || isBlockedPkg(pkg)) return undefined;
  if (opts.deadline !== undefined && Date.now() >= opts.deadline) return undefined;
  const dir = opts.dir ?? graphDir();
  const cache = clientGraphCache(client, opts);
  const versions = new Map<string, Promise<string | undefined>>();
  try {
    const device = await clientDeviceKey(client, cache, opts.deadline);
    const appVersion =
      opts.appVersion !== undefined
        ? opts.appVersion
        : await clientAppVersion(client, versions, pkg, opts.deadline);
    const graph = loadCachedGraph(cache, dir, device, pkg, appVersion, opts.onWarn);
    return graph.screens.length > 0 ? graph : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Per-run edge recorder. Best effort: every failure is reported through
 * `onWarn` and never breaks the automation that produced the transition.
 */
export function createGraphRecorder(client: BridgeClient, opts: GraphRecorderOptions = {}): GraphRecorder {
  const enabled = opts.enabled !== false;
  const persistLabels = opts.persistLabels === true;
  const dir = opts.dir ?? graphDir();
  const suppressedHashes = new Set<string>();
  const warn = (err: unknown): void => {
    opts.onWarn?.(err instanceof Error ? err.message : String(err));
  };
  const expired = (): boolean => opts.deadline !== undefined && Date.now() >= opts.deadline;
  const cache = clientGraphCache(client, opts);
  /** Graphs this recorder loaded, so flush never rewrites peek-only entries. */
  const touched = new Set<string>();
  /** App version is per run: a new recorder always re-checks for upgrades. */
  const versions = new Map<string, Promise<string | undefined>>();

  const versionOf = (pkg: string): Promise<string | undefined> =>
    clientAppVersion(client, versions, pkg, opts.deadline);

  const graphFor = async (pkg: string): Promise<GraphFile> => {
    const device = await clientDeviceKey(client, cache, opts.deadline);
    const key = graphCacheKey(dir, device, pkg);
    const appVersion = await versionOf(pkg);
    const graph = loadCachedGraph(cache, dir, device, pkg, appVersion, warn);
    touched.add(key);
    return graph;
  };

  const persist = (graph: GraphFile): boolean => {
    if (expired()) return false;
    try {
      saveGraph(graph, { dir, persistLabels });
      cache.graphs.set(graphCacheKey(dir, graph.device, graph.pkg), {
        graph,
        mtimeMs: graphMtimeMs(graph.device, graph.pkg, dir),
      });
      return true;
    } catch (err) {
      warn(err);
      return false;
    }
  };

  return {
    async recordScreen(tree) {
      if (!enabled || expired() || isBlockedTree(tree)) return undefined;
      try {
        const graph = await graphFor(tree.pkg);
        if (expired()) return undefined;
        const screen = recordScreen(graph, tree, { persistLabels, suppressHashes: suppressedHashes });
        if (screen !== undefined) persist(graph);
        return screen;
      } catch (err) {
        warn(err);
        return undefined;
      }
    },

    async recordTransition(beforeTree, afterTree, step) {
      if (!enabled || expired()) return;
      try {
        if (beforeTree.pkg === "" || afterTree.pkg === "") return;
        if (isBlockedTree(beforeTree) || isBlockedTree(afterTree)) return;
        const crossPkg = beforeTree.pkg !== afterTree.pkg;
        if (crossPkg && step.action.trim().toLowerCase() === "launch") return;
        const graph = await graphFor(beforeTree.pkg);
        if (expired()) return;
        const beforeScreen = recordScreen(graph, beforeTree, { persistLabels, suppressHashes: suppressedHashes });
        const afterScreen = recordScreen(graph, afterTree, {
          persistLabels,
          suppressHashes: suppressedHashes,
          allowCrossPkg: crossPkg,
        });
        if (beforeScreen === undefined || afterScreen === undefined) return;
        const meaningful =
          crossPkg ||
          beforeScreen.id !== afterScreen.id ||
          (beforeTree.hash !== afterTree.hash && transitionIsMeaningful(step));
        if (!meaningful) return;

        const action = actionOf(step, beforeTree, afterTree);
        const delta = deltaOf(beforeTree, afterTree);
        const guards = persistLabels ? guardsOf(beforeTree, afterTree, suppressedHashes) : [];
        const now = Date.now();
        const key = edgeKey({ from: beforeScreen.id, to: afterScreen.id, action });
        const existing = graph.edges.find((edge) => edgeKey(edge) === key);
        if (existing !== undefined) {
          existing.seen += 1;
          existing.ok += 1;
          existing.lastSeen = now;
          existing.delta = delta;
          if (guards.length > 0) existing.guards = guards;
          else delete existing.guards;
          if (graph.appVersion !== undefined) existing.appVersion = graph.appVersion;
        } else {
          const edge: GraphEdge = {
            from: beforeScreen.id,
            to: afterScreen.id,
            action,
            seen: 1,
            ok: 1,
            lastSeen: now,
            delta,
          };
          if (guards.length > 0) edge.guards = guards;
          if (graph.appVersion !== undefined) edge.appVersion = graph.appVersion;
          graph.edges.push(edge);
        }
        persist(graph);
        if (crossPkg) {
          const destGraph = await graphFor(afterTree.pkg);
          if (expired()) return;
          if (recordScreen(destGraph, afterTree, { persistLabels, suppressHashes: suppressedHashes }) !== undefined) {
            persist(destGraph);
          }
        }
      } catch (err) {
        warn(err);
      }
    },
    async peekGraph(pkg) {
      if (!enabled || expired() || pkg === "" || isBlockedPkg(pkg)) return undefined;
      try {
        const device = await clientDeviceKey(client, cache, opts.deadline);
        const appVersion = await versionOf(pkg);
        const loaded = loadCachedGraph(cache, dir, device, pkg, appVersion, warn);
        return loaded.screens.length > 0 ? loaded : undefined;
      } catch (err) {
        warn(err);
        return undefined;
      }
    },

    noteInput(text) {
      const clean = sanitizeDeviceText(text);
      if (clean === "") return;
      if (suppressedHashes.size >= 512) suppressedHashes.clear();
      suppressedHashes.add(sha1(clean));
      suppressedHashes.add(sha1(clean.toLowerCase()));
      for (const token of clean.toLowerCase().split(/[\s:;,.!?/\\|()[\]{}<>"']+/).filter((t) => t.length >= 3)) {
        suppressedHashes.add(sha1(token));
      }
    },

    async flush() {
      if (!enabled) return true;
      if (expired()) return false;
      let ok = true;
      for (const key of touched) {
        const entry = cache.graphs.get(key);
        if (entry !== undefined && !persist(entry.graph)) ok = false;
      }
      return ok;
    },
  };
}

/** Screens newest first, ties broken by id for determinism. */
export function listScreens(graph: GraphFile): GraphScreen[] {
  return [...graph.screens].sort((a, b) => b.lastSeen - a.lastSeen || a.id.localeCompare(b.id));
}

export function showScreen(graph: GraphFile, screenId: string): GraphScreen | undefined {
  return graph.screens.find((screen) => screen.id === screenId);
}

function matchesNode(node: GraphNodeSummary, needle: string): GraphFindHit["matched"] | undefined {
  if (node.label?.toLowerCase().includes(needle) || node.desc?.toLowerCase().includes(needle)) return "label";
  if (node.id.toLowerCase().includes(needle)) return "id";
  if (node.gid.toLowerCase().includes(needle)) return "gid";
  if (node.role.toLowerCase().includes(needle)) return "role";
  return undefined;
}

/** Structural/text search across stored screens and their nodes. */
export function findInGraph(graph: GraphFile, query: string): GraphFindHit[] {
  const needle = query.trim().toLowerCase();
  if (needle === "") return [];
  const hits: GraphFindHit[] = [];
  for (const screen of graph.screens) {
    if (screen.labels.some((label) => label.toLowerCase().includes(needle))) {
      hits.push({ screenId: screen.id, matched: "label" });
    }
    for (const node of screen.nodes) {
      const matched = matchesNode(node, needle);
      if (matched !== undefined) hits.push({ screenId: screen.id, node, matched });
    }
  }
  return hits.sort(
    (a, b) =>
      a.screenId.localeCompare(b.screenId) ||
      (a.node?.depth ?? -1) - (b.node?.depth ?? -1) ||
      (a.node?.gid ?? "").localeCompare(b.node?.gid ?? ""),
  );
}

export interface GraphPathTarget {
  toScreenId?: string;
  query?: string;
  /** Alias for `query`, matching the CLI flag name. */
  toQuery?: string;
  matchScreen?: (screen: GraphScreen) => boolean;
}

export interface GraphPathOptions {
  maxSteps?: number;
}

function targetMatcher(graph: GraphFile, target: string | GraphPathTarget): ((screen: GraphScreen) => boolean) | undefined {
  const spec: GraphPathTarget =
    typeof target === "string"
      ? graph.screens.some((screen) => screen.id === target)
        ? { toScreenId: target }
        : { query: target }
      : target;
  const rawQuery = spec.query ?? spec.toQuery;
  const hasTarget =
    spec.toScreenId !== undefined ||
    (rawQuery !== undefined && rawQuery.trim() !== "") ||
    spec.matchScreen !== undefined;
  if (!hasTarget) return undefined;
  const needle = rawQuery?.trim().toLowerCase();
  return (screen) => {
    if (spec.toScreenId !== undefined && screen.id === spec.toScreenId) return true;
    if (spec.matchScreen?.(screen) === true) return true;
    if (needle !== undefined && needle !== "") {
      if (screen.labels.some((label) => label.toLowerCase().includes(needle))) return true;
      return screen.nodes.some((node) => matchesNode(node, needle) !== undefined);
    }
    return false;
  };
}

/**
 * BFS over verified edges (`ok > 0`). A string target is an exact screenId
 * when it exists, otherwise a text query; an object exposes both explicitly.
 * Returns `[]` when already there and `null` when unreachable.
 */
export function shortestPath(
  graph: GraphFile,
  fromScreenId: string,
  target: string | GraphPathTarget,
  opts: GraphPathOptions = {},
): GraphPathStep[] | null {
  const matches = targetMatcher(graph, target);
  if (matches === undefined) return null;
  const screens = new Map(graph.screens.map((screen) => [screen.id, screen]));
  const start = screens.get(fromScreenId);
  if (start === undefined) return null;
  if (matches(start)) return [];

  const maxSteps = opts.maxSteps ?? graph.screens.length + 1;
  const parents = new Map<string, { prev: string; edge: GraphEdge }>();
  const visited = new Set<string>([fromScreenId]);
  const queue: string[] = [fromScreenId];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) break;
    const outgoing = graph.edges
      .filter((edge) => edge.from === current && edge.ok > 0)
      .sort((a, b) => b.seen - a.seen || b.ok - a.ok);
    for (const edge of outgoing) {
      if (!screens.has(edge.to) || visited.has(edge.to)) continue;
      visited.add(edge.to);
      parents.set(edge.to, { prev: current, edge });
      const screen = screens.get(edge.to);
      if (screen !== undefined && matches(screen)) {
        const steps: GraphPathStep[] = [];
        let cursor = edge.to;
        while (cursor !== fromScreenId) {
          const parent = parents.get(cursor);
          if (parent === undefined) break;
          const step: GraphPathStep = {
            from: parent.prev,
            to: cursor,
            action: parent.edge.action,
            guards: parent.edge.guards ?? [],
          };
          if (parent.edge.delta !== undefined) step.delta = parent.edge.delta;
          steps.push(step);
          cursor = parent.prev;
        }
        steps.reverse();
        return steps.length > maxSteps ? null : steps;
      }
      queue.push(edge.to);
    }
  }
  return null;
}

export interface GraphPruneOptions {
  dir?: string;
  deviceKey?: string;
  pkg?: string;
  olderThanMs?: number;
}

export interface GraphPruneResult {
  files: number;
  removedScreens: number;
  removedEdges: number;
  removedFiles: number;
  errors?: string[];
}

function pruneCandidates(cleanDir: string, opts: GraphPruneOptions): string[] {
  if (opts.deviceKey !== undefined && opts.pkg !== undefined) {
    return [graphFilePath(opts.deviceKey, opts.pkg, cleanDir)];
  }
  try {
    return readdirSync(cleanDir)
      .filter((name: string) => name.endsWith(".json"))
      .map((name: string) => join(cleanDir, name));
  } catch {
    return [];
  }
}

/** Drops stale edges/screens; `olderThanMs` also bounds screen recency. */
export function pruneGraphs(opts: GraphPruneOptions = {}): GraphPruneResult {
  const result: GraphPruneResult = { files: 0, removedScreens: 0, removedEdges: 0, removedFiles: 0 };
  const rawDir = opts.dir ?? graphDir();
  if (hasParentTraversal(rawDir)) return result;
  const dir = resolvePath(rawDir);
  if (!dirIsSafe(dir)) return result;
  if (opts.olderThanMs !== undefined && (!Number.isFinite(opts.olderThanMs) || opts.olderThanMs < 0)) {
    return result;
  }
  const cutoff = opts.olderThanMs === undefined ? undefined : Date.now() - Math.min(opts.olderThanMs, Date.now());
  for (const path of pruneCandidates(dir, opts)) {
    const text = readSafeGraphFile(path, dir);
    if (text === undefined) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      continue;
    }
    const graph = normalizeGraph(parsed);
    if (graph === undefined || (graph.device === "" && graph.pkg === "")) continue;
    if (resolvePath(path) !== resolvePath(graphFilePath(graph.device, graph.pkg, dir))) continue;
    if (opts.deviceKey !== undefined && graph.device !== opts.deviceKey) continue;
    if (opts.pkg !== undefined && graph.pkg !== opts.pkg) continue;
    const beforeScreens = graph.screens.length;
    const beforeEdges = graph.edges.length;
    if (cutoff !== undefined) graph.edges = graph.edges.filter((edge) => edge.lastSeen >= cutoff);
    const ids = new Set(graph.screens.map((screen) => screen.id));
    graph.edges = graph.edges.filter((edge) => ids.has(edge.from) && ids.has(edge.to));
    const referenced = new Set(graph.edges.flatMap((edge) => [edge.from, edge.to]));
    graph.screens = graph.screens.filter(
      (screen) => referenced.has(screen.id) || cutoff === undefined || screen.lastSeen >= cutoff,
    );
    const removedScreens = beforeScreens - graph.screens.length;
    const removedEdges = beforeEdges - graph.edges.length;
    if (graph.screens.length === 0 && graph.edges.length === 0) {
      try {
        unlinkSync(path);
        result.removedScreens += removedScreens;
        result.removedEdges += removedEdges;
        result.removedFiles += 1;
      } catch (err) {
        (result.errors ??= []).push(err instanceof Error ? err.message : String(err));
      }
      continue;
    }
    if (removedScreens > 0 || removedEdges > 0) {
      try {
        saveGraph(graph, { dir, persistLabels: true });
        result.files += 1;
        result.removedScreens += removedScreens;
        result.removedEdges += removedEdges;
      } catch (err) {
        (result.errors ??= []).push(err instanceof Error ? err.message : String(err));
      }
    } else {
      result.files += 1;
    }
  }
  return result;
}

export type GraphBuildRunOptions = Omit<GraphBuildOptions, "app"> & {
  /** Package or label to launch; absent crawls the current app. */
  app?: string;
  dir?: string;
  deviceKey?: string;
  onWarn?: (msg: string) => void;
  /** Wall-clock budget; falls back to `budgetMs`, then 60 s. */
  timeoutMs?: number;
};

interface CrawlCandidate {
  node: UiNode;
  selector?: Selector;
  key: string;
  label: string;
}

function uniqueSelector(tree: TreeInfo, node: UiNode): Selector | undefined {
  const conditions: Condition[] = [];
  if (node.id.trim() !== "") conditions.push({ id: node.id });
  if (node.text.trim() !== "") conditions.push({ text: node.text });
  if (node.desc.trim() !== "") conditions.push({ desc: node.desc });
  for (const condition of conditions) {
    const matches = AxSelect.find(tree.root, [condition]);
    if (matches.length === 1 && matches[0]?.node.gid === node.gid) return [condition];
  }
  return undefined;
}

function isCrawlEligible(node: UiNode, allowToggles: boolean): boolean {
  const role = roleOf(node);
  if (node.visible === false || !node.enabled || node.editable || role === "edit") return false;
  if (isToggleNode(node) && !allowToggles) return false;
  if (node.pkg !== "" && isBlockedPkg(node.pkg)) return false;
  return !isCrawlerUnsafeSubtree(node);
}
function crawlCandidates(tree: TreeInfo, allowToggles: boolean, skip: () => void): CrawlCandidate[] {
  const candidates: CrawlCandidate[] = [];
  const walk = (node: UiNode): void => {
    if (node.clickable && isCrawlEligible(node, allowToggles)) {
      const selector = uniqueSelector(tree, node);
      const gidUnique = node.gid !== "" && findByGid(tree, node.gid).length === 1;
      if (selector === undefined && !gidUnique) skip();
      else {
        const candidate: CrawlCandidate = {
          node,
          key: node.gid !== "" ? node.gid : `${node.id}|${node.text}|${node.desc}|${node.key}`,
          label: (node.text || node.desc).trim(),
        };
        if (selector !== undefined) candidate.selector = selector;
        candidates.push(candidate);
      }
    } else if (node.clickable) {
      skip();
    }
    for (const child of node.children) walk(child);
  };
  walk(tree.root);
  return candidates;
}

function isCrawlerUnsafeSubtree(node: UiNode): boolean {
  if (isCrawlerUnsafeLabel(node.text, node.desc, node.id)) return true;
  return node.children.some((child) => isCrawlerUnsafeSubtree(child));
}

/** Bounded DFS crawl. Never types, never follows destructive/session controls. */
export async function buildGraph(client: BridgeClient, opts: GraphBuildRunOptions): Promise<GraphBuildResult> {
  const started = Date.now();
  const maxScreens = opts.maxScreens ?? 20;
  const maxActions = opts.maxActions ?? 60;
  const maxDepth = opts.maxDepth ?? 3;
  const timeoutMs = opts.timeoutMs ?? opts.budgetMs ?? 60000;
  const deadline = started + Math.max(0, timeoutMs);
  const remaining = (): number => deadline - Date.now();
  const onWarn = opts.onWarn ?? (() => {});
  const persistLabels = opts.persistLabels === true;
  const result: GraphBuildResult = {
    pkg: "",
    dryRun: opts.dryRun === true,
    screens: 0,
    edges: 0,
    skipped: 0,
    failures: [],
    elapsedMs: 0,
    saved: false,
  };

  const withDeadline = async <T>(work: Promise<T>, ms: number): Promise<T | undefined> => {
    if (ms <= 0) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), Math.max(1, ms));
    });
    try {
      return await Promise.race([work, timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  let targetPkg = "";
  let tree: TreeInfo | undefined;
  try {
    if (opts.app !== undefined && opts.app !== "" && isBlockedPkg(opts.app)) {
      result.failures.push({ reason: `refusing to crawl system package ${opts.app}` });
      result.elapsedMs = Date.now() - started;
      return result;
    }
    if (opts.app !== undefined && opts.app !== "") {
      const resolveBudget = Math.max(1, Math.min(20_000, remaining()));
      const resolution = await withDeadline(resolveAppPackage(client, opts.app), resolveBudget);
      if (resolution === undefined || !resolution.ok) throw new Error(`cannot resolve app ${opts.app}`);
      targetPkg = resolution.pkg;
      result.pkg = targetPkg;
      if (isBlockedPkg(targetPkg)) {
        result.failures.push({ reason: `refusing to crawl system package ${targetPkg}` });
        return result;
      }
      if (opts.dryRun !== true) {
        const launchBudget = Math.max(1, Math.min(20_000, remaining()));
        const launchSignal = AbortSignal.timeout(launchBudget);
        const launched = await withDeadline(
          launchApp(client, targetPkg, { timeoutMs: launchBudget, signal: launchSignal }),
          launchBudget,
        );
        if (launched === undefined) throw new Error("launch timed out");
        if (Date.now() >= deadline) {
          result.failures.push({ reason: "crawl budget exhausted after launch" });
          return result;
        }
        targetPkg = launched.pkg;
        tree = launched.tree;
        result.pkg = targetPkg;
        if (isBlockedPkg(targetPkg)) {
          result.failures.push({ reason: `refusing to crawl system package ${targetPkg}` });
          return result;
        }
      }
    } else {
      const app = await withDeadline(currentApp(client), Math.max(1, Math.min(5_000, remaining())));
      if (app === undefined) throw new Error("cannot read the foreground app");
      targetPkg = app.pkg;
      result.pkg = targetPkg;
    }
    if (isBlockedPkg(targetPkg)) {
      result.failures.push({ reason: `refusing to crawl system package ${targetPkg}` });
      return result;
    }
    if (tree === undefined) {
      const dumped = await withDeadline(dumpTree(client), remaining());
      if (dumped === undefined) throw new Error("initial tree dump timed out");
      tree = dumped;
    }
    if (tree.pkg === "" || isBlockedTree(tree)) {
      result.failures.push({ reason: `refusing to crawl system window ${tree.pkg}` });
      return result;
    }
    if (tree.pkg !== targetPkg) {
      result.failures.push({ reason: `foreground is ${tree.pkg}, expected ${targetPkg}` });
      return result;
    }
    if (opts.dryRun === true) {
      result.screens = 1;
      result.elapsedMs = Date.now() - started;
      return result;
    }

    const recorder = createGraphRecorder(client, {
      deviceKey: opts.deviceKey,
      dir: opts.dir,
      onWarn,
      deadline,
      persistLabels,
    });
    const visited = new Set<string>();
    const explored = new Map<string, Set<string>>();
    let actions = 0;
    let stopped = false;

    const dump = async (): Promise<TreeInfo> => {
      const value = await withDeadline(dumpTree(client), Math.max(1, Math.min(15_000, remaining())));
      if (value === undefined) throw new Error("crawl budget exhausted");
      return value;
    };

    const settle = async (): Promise<void> => {
      try {
        await withDeadline(idle(client, { timeoutMs: 1200, quietMs: 300 }), Math.max(1, Math.min(1_500, remaining())));
      } catch {
        await sleep(200);
      }
    };

    const backTo = async (screenId: string, expectedFingerprint: string): Promise<TreeInfo | undefined> => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (stopped) return undefined;
        if (actions >= maxActions || remaining() <= 0) return undefined;
        actions += 1;
        try {
          const rem = Math.max(1, Math.min(15_000, remaining()));
          const res = await client.call("key", { name: "back" }, rem, { signal: AbortSignal.timeout(rem) });
          checkResult(res);
        } catch (err) {
          onWarn(err instanceof Error ? err.message : String(err));
          return undefined;
        }
        let current: TreeInfo;
        try {
          current = await dump();
        } catch (err) {
          onWarn(err instanceof Error ? err.message : String(err));
          return undefined;
        }
        if (current.pkg === "" || isBlockedTree(current)) {
          // One BACK from a blocked/system window; never repeat it there.
          return undefined;
        }
        await recorder.recordScreen(current);
        const currentId = screenIdentity(current, persistLabels).id;
        if (currentId === screenId && screenFingerprint(current, persistLabels) === expectedFingerprint) {
          return current;
        }
      }
      return undefined;
    };

    const tap = async (candidate: CrawlCandidate): Promise<void> => {
      if (stopped) throw new Error("crawl stopped");
      if (remaining() <= 0) throw new Error("crawl budget exhausted");
      const fresh = await dump();
      if (fresh.pkg === "" || isBlockedTree(fresh)) {
        throw new Error("foreground window is blocked");
      }
      const matches =
        candidate.selector !== undefined
          ? AxSelect.find(fresh.root, candidate.selector).map((entry) => entry.node)
          : findByGid(fresh, candidate.node.gid);
      const liveMatches = matches.filter((entry) => entry.pkg === "" || !isBlockedPkg(entry.pkg));
      const live = liveMatches.length === 1 ? liveMatches[0] : undefined;
      if (live === undefined) throw new Error("control is no longer uniquely addressable");
      if (candidate.node.gid !== "" && live.gid !== candidate.node.gid) {
        throw new Error("control changed before the tap");
      }
      if (!live.clickable || !isCrawlEligible(live, opts.allowToggles === true)) {
        throw new Error("control is no longer eligible");
      }
      const callMs = Math.max(1, Math.min(15_000, remaining()));
      const expectPkg = live.pkg !== "" ? live.pkg : fresh.pkg;
      const res = await withDeadline(
        client.call(
          "click",
          { key: live.key, expect: { ...expectOf(live), pkg: expectPkg } },
          callMs,
          { signal: AbortSignal.timeout(callMs) },
        ),
        callMs,
      );
      if (res === undefined) throw new Error("click timed out");
      checkResult(res);
    };

    const explore = async (current: TreeInfo, depth: number): Promise<void> => {
      if (stopped) return;
      const identity = screenIdentity(current);
      if (!visited.has(identity.id) && visited.size >= maxScreens) {
        result.skipped += 1;
        return;
      }
      const screen = await recorder.recordScreen(current);
      const screenId = screen?.id ?? identity.id;
      const originFingerprint = screenFingerprint(current, persistLabels);
      if (visited.has(screenId)) return;
      visited.add(screenId);
      result.screens = visited.size;
      if (depth >= maxDepth) return;
      const candidates = crawlCandidates(current, opts.allowToggles === true, () => {
        result.skipped += 1;
      });
      const seen = explored.get(screenId) ?? new Set<string>();
      explored.set(screenId, seen);
      for (const candidate of candidates) {
        if (stopped) break;
        if (actions >= maxActions || remaining() <= 0) {
          stopped = true;
          result.failures.push({ screenId, reason: "crawl budget exhausted" });
          break;
        }
        if (seen.has(candidate.key)) continue;
        seen.add(candidate.key);
        actions += 1;
        try {
          await tap(candidate);
          await settle();
          const after = await dump();
          if (after.pkg === "" || isBlockedTree(after)) {
            result.failures.push({
              screenId,
              gid: candidate.node.gid,
              label: candidate.label,
              reason: "left the target app",
            });
            if (stopped) break;
            const returned = await backTo(screenId, originFingerprint);
            if (returned === undefined) {
              stopped = true;
              break;
            }
            continue;
          }
          const afterIdentity = screenIdentity(after, persistLabels);
          const afterFingerprint = afterIdentity.fingerprint;
          if (afterIdentity.id !== screenId && !visited.has(afterIdentity.id) && visited.size >= maxScreens) {
            result.skipped += 1;
            if (stopped) break;
            const returned = await backTo(screenId, originFingerprint);
            if (returned === undefined) {
              stopped = true;
              break;
            }
            continue;
          }
          const afterScreen = await recorder.recordScreen(after);
          const afterId = afterScreen?.id ?? afterIdentity.id;
          await recorder.recordTransition(current, after, {
            action: "click",
            ...(candidate.selector !== undefined ? { selector: candidate.selector } : {}),
            gid: candidate.node.gid,
            label: candidate.label,
          });
          if (afterId === screenId) {
            if (afterFingerprint !== originFingerprint) {
              const returned = await backTo(screenId, originFingerprint);
              if (returned === undefined) {
                stopped = true;
                break;
              }
            }
            continue;
          }
          result.edges += 1;
          if (!visited.has(afterId)) await explore(after, depth + 1);
          if (stopped) break;
          const returned = await backTo(screenId, originFingerprint);
          if (returned === undefined) {
            stopped = true;
            break;
          }
        } catch (err) {
          result.failures.push({
            screenId,
            gid: candidate.node.gid,
            label: candidate.label,
            reason: err instanceof Error ? err.message : String(err),
          });
          if (stopped) break;
          try {
            const now = await dump();
            if (now.pkg === "" || isBlockedTree(now)) {
              const returned = await backTo(screenId, originFingerprint);
              if (returned === undefined) {
                stopped = true;
                break;
              }
              continue;
            }
            const currentIdentity = screenIdentity(now, persistLabels);
            const currentScreen = await recorder.recordScreen(now);
            const currentScreenId = currentScreen?.id ?? currentIdentity.id;
            if (
              currentScreenId !== screenId ||
              screenFingerprint(now, persistLabels) !== originFingerprint
            ) {
              const returned = await backTo(screenId, originFingerprint);
              if (returned === undefined) {
                stopped = true;
                break;
              }
            }
          } catch {
            stopped = true;
            break;
          }
        }
      }
    };

    await explore(tree, 0);
    result.saved = await recorder.flush();
  } catch (err) {
    result.failures.push({ reason: err instanceof Error ? err.message : String(err) });
  }
  result.elapsedMs = Date.now() - started;
  return result;
}
function graphNodeLabel(screen: GraphScreen): string {
  const activity = screen.activity.includes("/") ? screen.activity.split("/").slice(1).join("/") : screen.activity;
  const label = screen.labels[0] ?? "";
  const parts = [screen.id];
  if (activity !== "" && activity !== screen.pkg) parts.push(activity);
  if (label !== "") parts.push(label);
  return parts.join("\\n");
}

function escapeMermaid(text: string): string {
  return text.replace(/["\r\n]/g, " ").replace(/\\n/g, "<br/>");
}

function escapeDot(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, " ");
}

function edgeLabel(action: GraphAction): string {
  switch (action.kind) {
    case "click":
    case "long":
    case "type":
      return `${action.kind}:${action.gid.slice(0, 6)}`;
    case "scroll":
      return `scroll:${action.dir}`;
    case "key":
      return `key:${action.name}`;
    case "launch":
      return `launch:${action.pkg}`;
  }
}

export function exportGraphMermaid(graph: GraphFile): string {
  const lines: string[] = ["flowchart LR"];
  for (const screen of listScreens(graph)) {
    const id = `s_${screen.id}`;
    const label = escapeMermaid(graphNodeLabel(screen));
    lines.push(`  ${id}["${label}"]`);
  }
  for (const edge of graph.edges) {
    lines.push(`  s_${edge.from} -->|"${escapeMermaid(edgeLabel(edge.action))}"| s_${edge.to}`);
  }
  return lines.join("\n") + "\n";
}

export function exportGraphDot(graph: GraphFile): string {
  const lines: string[] = [`digraph ${JSON.stringify(graph.pkg)} {`, "  rankdir=LR;"];
  for (const screen of listScreens(graph)) {
    const label = escapeDot(graphNodeLabel(screen).replace(/\\n/g, "\n"));
    lines.push(`  "s_${screen.id}" [label="${label}"];`);
  }
  for (const edge of graph.edges) {
    lines.push(`  "s_${edge.from}" -> "s_${edge.to}" [label="${escapeDot(edgeLabel(edge.action))}"];`);
  }
  lines.push("}");
  return lines.join("\n") + "\n";
}

function selectorForNode(graph: GraphFile, screenId: string, gid: string): Selector {
  const screen = graph.screens.find((item) => item.id === screenId);
  const node = screen?.nodes?.find((item) => item.gid === gid);
  if (node !== undefined) {
    if (node.id !== "") return [{ id: node.id }];
    if (node.desc !== undefined && node.desc !== "") return [{ desc: node.desc }];
    if (node.label !== undefined && node.label !== "") return [{ text: node.label }];
    if (node.cls !== "") return [{ cls: node.cls }];
  }
  return [{ text: gid }];
}

/** Converts a verified graph path into a runnable Flow JSON; scroll/type emit placeholder logs without inventing coords/text. */
export function pathToFlow(
  graph: GraphFile,
  path: GraphPathStep[],
  opts: { name?: string } = {},
): Flow {
  const steps: FlowStep[] = [{ launch: { app: graph.pkg } }];
  for (const step of path) {
    const action = step.action;
    if (action.kind === "click" || action.kind === "long") {
      steps.push({
        click: {
          sel: selectorForNode(graph, step.from, action.gid),
          ...(action.kind === "long" ? { long: true } : {}),
        },
      });
    } else if (action.kind === "key") {
      steps.push({ key: { name: action.name } });
    } else if (action.kind === "launch") {
      steps.push({ launch: { app: action.pkg } });
    } else if (action.kind === "type") {
      steps.push({ waitFor: { sel: selectorForNode(graph, step.from, action.gid) } });
    } else if (action.kind === "scroll") {
      steps.push({
        log: `scroll ${action.dir}${action.containerGid ? ` in ${action.containerGid}` : ""} (manual step: graphs store no coordinates)`,
      });
    }
  }
  return {
    name: opts.name ?? `graph path ${graph.pkg}`,
    app: graph.pkg,
    steps,
  };
}
