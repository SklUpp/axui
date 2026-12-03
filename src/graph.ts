// Structural graph store, queries, and the bounded safe crawler.
// Design contract: docs/STRUCTURAL.md M2–M4. Only structural identities and
// static labels are persisted; bounds, transient text, tokens, and screenshots
// never reach disk.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { BridgeClient } from "./client.ts";
import {
  checkResult,
  clickMatch,
  currentApp,
  dumpTree,
  findByGid,
  idle,
  launchApp,
  listApps,
  pressKey,
  resolveAppPackage,
  sleep,
} from "./ops.ts";
import { isCrawlerUnsafeLabel } from "./safety.ts";
import { AxSelect } from "./select.ts";
import { roleOf } from "./screen.ts";
import type {
  Condition,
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
function sanitizeName(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  if (cleaned === "") return fallback;
  return cleaned.slice(0, 120).replace(/[-.]+$/g, "") || fallback;
}

export function graphFilePath(deviceKey: string, pkg: string, dir = graphDir()): string {
  return join(dir, `${sanitizeName(deviceKey, "default")}-${sanitizeName(pkg, "unknown")}.json`);
}

function emptyGraph(device: string, pkg: string, appVersion?: string): GraphFile {
  const graph: GraphFile = { schema: GRAPH_SCHEMA, device, pkg, updatedAt: Date.now(), screens: [], edges: [] };
  if (appVersion !== undefined && appVersion !== "") graph.appVersion = appVersion;
  return graph;
}

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Best effort: some mounts reject chmod; the mode on mkdir is still correct.
  }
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

function normalizeEdges(raw: unknown): GraphEdge[] {
  if (!Array.isArray(raw)) return [];
  const edges: GraphEdge[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.from !== "string" || typeof rec.to !== "string") continue;
    if (!rec.action || typeof rec.action !== "object") continue;
    const action = rec.action as GraphAction;
    if (typeof (action as { kind?: unknown }).kind !== "string") continue;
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
function readGraphFile(path: string, opts: GraphFileLoadOptions): GraphFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code !== "ENOENT") opts.onWarn?.(`cannot read graph ${path}: ${err instanceof Error ? err.message : String(err)}`);
    return emptyGraph(opts.deviceKey ?? "", opts.pkg ?? "", opts.appVersion);
  }
  const graph = normalizeGraph(parsed);
  if (graph === undefined) {
    opts.onWarn?.(`ignoring malformed graph ${path}`);
    return emptyGraph(opts.deviceKey ?? "", opts.pkg ?? "", opts.appVersion);
  }
  if (
    opts.appVersion !== undefined &&
    opts.appVersion !== "" &&
    graph.appVersion !== undefined &&
    graph.appVersion !== "" &&
    graph.appVersion !== opts.appVersion
  ) {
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
    return readGraphFile(path, {
      deviceKey: first,
      pkg: second,
      appVersion: third.appVersion,
      onWarn: third.onWarn,
    });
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
  const path = graphFilePath(deviceKey, pkg, opts.dir ?? graphDir());
  return loadGraph(path, { deviceKey, pkg, appVersion: opts.appVersion, onWarn: opts.onWarn });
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
function capGraph(graph: GraphFile): void {
  while (graph.screens.length > MAX_SCREENS) evictOldestScreen(graph);
  const ids = new Set(graph.screens.map((screen) => screen.id));
  graph.edges = graph.edges.filter((edge) => ids.has(edge.from) && ids.has(edge.to));
  while (graph.screens.length > 0 && Buffer.byteLength(JSON.stringify(graph)) > MAX_BYTES) {
    evictOldestScreen(graph);
  }
}

export interface GraphSaveOptions {
  dir?: string;
}

/** Atomically writes a graph (0600, temp + rename) after applying caps. */
export function saveGraph(graph: GraphFile, opts: GraphSaveOptions = {}): string {
  graph.updatedAt = Date.now();
  capGraph(graph);
  const dir = opts.dir ?? graphDir();
  ensureDir(dir);
  const path = graphFilePath(graph.device, graph.pkg, dir);
  const tmp = `${path}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(tmp, JSON.stringify(graph), { mode: 0o600, encoding: "utf8" });
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // Already renamed or never created.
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
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const entries: GraphListEntry[] = [];
  for (const name of names.sort()) {
    if (!name.endsWith(".json")) continue;
    const path = join(dir, name);
    try {
      const graph = normalizeGraph(JSON.parse(readFileSync(path, "utf8")));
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

export async function resolveDeviceKey(client: BridgeClient): Promise<string> {
  try {
    const health = await client.health(1500);
    const agent = health.agent;
    const brand = typeof agent.brand === "string" && agent.brand !== "" ? agent.brand : agent.manufacturer;
    const model = typeof agent.model === "string" ? agent.model : "";
    const sdk = typeof agent.sdk === "number" && Number.isFinite(agent.sdk) ? `sdk${agent.sdk}` : "";
    const key = [brand, model, sdk].filter((part): part is string => typeof part === "string" && part !== "").join("-");
    return sanitizeName(key, "default");
  } catch {
    return "default";
  }
}

export async function resolveAppVersion(client: BridgeClient, pkg: string): Promise<string | undefined> {
  try {
    const apps = await listApps(client);
    const app = apps.find((entry) => entry.pkg === pkg);
    if (app === undefined) return undefined;
    return `${app.versionCode ?? ""}:${app.versionName ?? ""}`;
  } catch {
    return undefined;
  }
}

function isSkippablePkg(pkg: string | undefined): boolean {
  if (pkg === undefined || pkg === "") return true;
  return /systemui|permissioncontroller/i.test(pkg);
}

function staticLabel(node: UiNode): string | undefined {
  const label = (node.text || node.desc).trim();
  if (label === "" || label.length > 80) return undefined;
  if (/\d/.test(label)) return undefined;
  return label;
}

interface ScreenIdentity {
  id: string;
  fingerprint: string;
  labels: string[];
}

/** Fingerprint = ordered (depth,role,id) skeleton + sorted static labels. */
function screenIdentity(tree: TreeInfo): ScreenIdentity {
  const parts: string[] = [];
  const labels = new Set<string>();
  const walk = (node: UiNode): void => {
    parts.push(`${node.depth}:${roleOf(node)}:${node.id}`);
    const label = staticLabel(node);
    if (label !== undefined) labels.add(label);
    for (const child of node.children) walk(child);
  };
  walk(tree.root);
  const labelList = [...labels].sort();
  const fingerprint = sha1(`${parts.join("\u001f")}\u001e${labelList.join("\u001f")}`).slice(0, 12);
  return {
    id: sha1(`${tree.pkg}|${tree.activity}|${fingerprint}`).slice(0, 12),
    fingerprint,
    labels: labelList,
  };
}

function nodeSummary(node: UiNode): GraphNodeSummary {
  const text = node.text.trim();
  const desc = node.desc.trim();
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
  const label = text !== "" ? text : desc;
  if (label !== "") summary.label = label;
  if (desc !== "") summary.desc = desc;
  return summary;
}

function summarizeTree(tree: TreeInfo): GraphNodeSummary[] {
  const nodes: GraphNodeSummary[] = [];
  const walk = (node: UiNode): void => {
    nodes.push(nodeSummary(node));
    for (const child of node.children) walk(child);
  };
  walk(tree.root);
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
export function recordScreen(graph: GraphFile, tree: TreeInfo): GraphScreen | undefined {
  if (tree.pkg === "" || tree.pkg !== graph.pkg || isSkippablePkg(tree.pkg)) return undefined;
  const identity = screenIdentity(tree);
  const nodes = summarizeTree(tree);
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
  if (screen.id === identity.id) screen.labels = identity.labels;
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

function dialogLabels(tree: TreeInfo): string[] {
  const labels = new Set<string>();
  const walk = (node: UiNode): void => {
    if (roleOf(node) === "dialog") {
      const label = (node.text || node.desc).trim();
      if (label !== "" && label.length <= 80) labels.add(label);
    }
    for (const child of node.children) walk(child);
  };
  walk(tree.root);
  return [...labels].sort().slice(0, 5);
}

function guardsOf(before: TreeInfo, after: TreeInfo): string[] {
  const prior = new Set(dialogLabels(before));
  return dialogLabels(after).filter((label) => !prior.has(label));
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
    return { kind: "type", gid, valueHash: sha1(step.target ?? step.label ?? "").slice(0, 12) };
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
}

export interface GraphRecorder {
  recordScreen(tree: TreeInfo): Promise<GraphScreen | undefined>;
  recordTransition(beforeTree: TreeInfo, afterTree: TreeInfo, step: GraphTransitionStep): Promise<void>;
  flush(): Promise<void>;
}

function transitionIsMeaningful(step: GraphTransitionStep): boolean {
  return step.selector !== undefined || step.gid !== undefined || step.target !== undefined || step.label !== undefined;
}

/**
 * Per-run edge recorder. Best effort: every failure is reported through
 * `onWarn` and never breaks the automation that produced the transition.
 */
export function createGraphRecorder(client: BridgeClient, opts: GraphRecorderOptions = {}): GraphRecorder {
  const enabled = opts.enabled !== false;
  const dir = opts.dir ?? graphDir();
  const warn = (err: unknown): void => {
    opts.onWarn?.(err instanceof Error ? err.message : String(err));
  };
  const deviceKey =
    opts.deviceKey !== undefined
      ? Promise.resolve(opts.deviceKey)
      : resolveDeviceKey(client).catch(() => "default");
  const versions = new Map<string, Promise<string | undefined>>();
  const graphs = new Map<string, GraphFile>();

  const versionOf = (pkg: string): Promise<string | undefined> => {
    let version = versions.get(pkg);
    if (version === undefined) {
      version = resolveAppVersion(client, pkg).catch(() => undefined);
      versions.set(pkg, version);
    }
    return version;
  };

  const graphFor = async (pkg: string): Promise<GraphFile> => {
    const device = await deviceKey;
    const appVersion = await versionOf(pkg);
    const cacheKey = `${device}\u0000${pkg}`;
    let graph = graphs.get(cacheKey);
    if (graph === undefined) {
      graph = loadGraphByKeys(device, pkg, { dir, appVersion, onWarn: warn });
      graphs.set(cacheKey, graph);
    } else if (
      appVersion !== undefined &&
      appVersion !== "" &&
      graph.appVersion !== undefined &&
      graph.appVersion !== "" &&
      graph.appVersion !== appVersion
    ) {
      graph = emptyGraph(graph.device, graph.pkg, appVersion);
      graphs.set(cacheKey, graph);
    }
    return graph;
  };

  const persist = (graph: GraphFile): void => {
    try {
      saveGraph(graph, { dir });
    } catch (err) {
      warn(err);
    }
  };

  return {
    async recordScreen(tree) {
      if (!enabled || isSkippablePkg(tree.pkg)) return undefined;
      try {
        const graph = await graphFor(tree.pkg);
        const screen = recordScreen(graph, tree);
        if (screen !== undefined) persist(graph);
        return screen;
      } catch (err) {
        warn(err);
        return undefined;
      }
    },

    async recordTransition(beforeTree, afterTree, step) {
      if (!enabled) return;
      try {
        if (beforeTree.pkg === "" || afterTree.pkg === "" || beforeTree.pkg !== afterTree.pkg) return;
        if (isSkippablePkg(beforeTree.pkg) || isSkippablePkg(afterTree.pkg)) return;
        const graph = await graphFor(afterTree.pkg);
        const beforeScreen = recordScreen(graph, beforeTree);
        const afterScreen = recordScreen(graph, afterTree);
        if (beforeScreen === undefined || afterScreen === undefined) return;
        const meaningful =
          beforeScreen.id !== afterScreen.id ||
          (beforeTree.hash !== afterTree.hash && transitionIsMeaningful(step));
        if (!meaningful) return;

        const action = actionOf(step, beforeTree, afterTree);
        const delta = deltaOf(beforeTree, afterTree);
        const guards = guardsOf(beforeTree, afterTree);
        const now = Date.now();
        const key = edgeKey({ from: beforeScreen.id, to: afterScreen.id, action });
        const existing = graph.edges.find((edge) => edgeKey(edge) === key);
        if (existing !== undefined) {
          existing.seen += 1;
          existing.ok += 1;
          existing.lastSeen = now;
          existing.delta = delta;
          if (guards.length > 0) existing.guards = guards;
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
      } catch (err) {
        warn(err);
      }
    },

    async flush() {
      if (!enabled) return;
      for (const graph of graphs.values()) persist(graph);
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
    for (const edge of graph.edges) {
      if (edge.from !== current || edge.ok <= 0) continue;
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
}

function pruneCandidates(dir: string, opts: GraphPruneOptions): string[] {
  if (opts.deviceKey !== undefined && opts.pkg !== undefined) {
    return [graphFilePath(opts.deviceKey, opts.pkg, dir)];
  }
  try {
    return readdirSync(dir)
      .filter((name: string) => name.endsWith(".json"))
      .map((name: string) => join(dir, name));
  } catch {
    return [];
  }
}

/** Drops stale edges/screens; `olderThanMs` also bounds screen recency. */
export function pruneGraphs(opts: GraphPruneOptions = {}): GraphPruneResult {
  const dir = opts.dir ?? graphDir();
  const cutoff = opts.olderThanMs === undefined ? undefined : Date.now() - Math.max(0, opts.olderThanMs);
  const result: GraphPruneResult = { files: 0, removedScreens: 0, removedEdges: 0, removedFiles: 0 };
  for (const path of pruneCandidates(dir, opts)) {
    let graph: GraphFile;
    try {
      graph = loadGraph(path);
    } catch {
      continue;
    }
    if ((graph.device === "" && graph.pkg === "") || graph.schema !== GRAPH_SCHEMA) continue;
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
    result.removedScreens += beforeScreens - graph.screens.length;
    result.removedEdges += beforeEdges - graph.edges.length;
    if (graph.screens.length === 0 && graph.edges.length === 0) {
      try {
        unlinkSync(path);
        result.removedFiles += 1;
      } catch {
        // Already gone.
      }
      continue;
    }
    result.files += 1;
    if (beforeScreens !== graph.screens.length || beforeEdges !== graph.edges.length) {
      try {
        saveGraph(graph, { dir });
      } catch {
        // Best effort: keep the existing file when a rewrite fails.
      }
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

function crawlCandidates(tree: TreeInfo, allowToggles: boolean, skip: () => void): CrawlCandidate[] {
  const candidates: CrawlCandidate[] = [];
  const walk = (node: UiNode): void => {
    if (node.clickable && node.enabled && node.visible !== false) {
      const label = (node.text || node.desc).trim();
      const role = roleOf(node);
      const toggle = node.checkable || role === "switch" || role === "check" || role === "radio";
      if (node.editable || role === "edit") skip();
      else if (isCrawlerUnsafeLabel(node.text, node.desc, node.id)) skip();
      else if (toggle && !allowToggles) skip();
      else if (node.pkg !== "" && tree.pkg !== "" && node.pkg !== tree.pkg) skip();
      else {
        const selector = uniqueSelector(tree, node);
        const gidUnique = node.gid !== "" && findByGid(tree, node.gid).length === 1;
        if (selector === undefined && !gidUnique) skip();
        else {
          const candidate: CrawlCandidate = {
            node,
            key: node.gid !== "" ? node.gid : `${node.id}|${node.text}|${node.desc}|${node.key}`,
            label,
          };
          if (selector !== undefined) candidate.selector = selector;
          candidates.push(candidate);
        }
      }
    }
    for (const child of node.children) walk(child);
  };
  walk(tree.root);
  return candidates;
}

async function settle(client: BridgeClient): Promise<void> {
  try {
    await idle(client, { timeoutMs: 1200, quietMs: 300 });
  } catch {
    await sleep(300);
  }
}

/** Bounded DFS crawl. Never types, never follows destructive/session controls. */
export async function buildGraph(client: BridgeClient, opts: GraphBuildRunOptions): Promise<GraphBuildResult> {
  const started = Date.now();
  const maxScreens = opts.maxScreens ?? 20;
  const maxActions = opts.maxActions ?? 60;
  const maxDepth = opts.maxDepth ?? 3;
  const timeoutMs = opts.timeoutMs ?? opts.budgetMs ?? 60000;
  const deadline = started + Math.max(0, timeoutMs);
  const onWarn = opts.onWarn ?? (() => {});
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

  let targetPkg = "";
  let tree: TreeInfo | undefined;
  try {
    if (opts.app !== undefined && opts.app !== "") {
      if (opts.dryRun === true) {
        const resolution = await resolveAppPackage(client, opts.app);
        if (!resolution.ok) throw new Error(`cannot resolve app ${opts.app}`);
        targetPkg = resolution.pkg;
      } else {
        const launched = await launchApp(client, opts.app);
        targetPkg = launched.pkg;
        tree = launched.tree;
      }
    } else {
      targetPkg = (await currentApp(client)).pkg;
    }
    result.pkg = targetPkg;
    if (isSkippablePkg(targetPkg)) {
      result.failures.push({ reason: `refusing to crawl system package ${targetPkg}` });
      return result;
    }
    if (tree === undefined) tree = await dumpTree(client);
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
    });
    const visited = new Set<string>();
    const explored = new Map<string, Set<string>>();
    let actions = 0;
    let stopped = false;

    const backTo = async (screenId: string): Promise<TreeInfo | undefined> => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          await pressKey(client, "back");
        } catch (err) {
          onWarn(err instanceof Error ? err.message : String(err));
          return undefined;
        }
        const current = await dumpTree(client);
        if (current.pkg !== targetPkg) continue;
        if (screenIdentity(current).id === screenId) return current;
      }
      return undefined;
    };

    const tap = async (candidate: CrawlCandidate): Promise<void> => {
      if (candidate.selector !== undefined) {
        await clickMatch(client, candidate.selector, { timeoutMs: 2000 });
        return;
      }
      const fresh = await dumpTree(client);
      const matches = findByGid(fresh, candidate.node.gid);
      const only = matches.length === 1 ? matches[0] : undefined;
      if (only === undefined) throw new Error("control is no longer uniquely addressable");
      const res = await client.call("click", { key: only.key });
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
        if (actions >= maxActions || Date.now() >= deadline) {
          stopped = true;
          result.failures.push({ screenId, reason: "crawl budget exhausted" });
          break;
        }
        if (seen.has(candidate.key)) continue;
        seen.add(candidate.key);
        actions += 1;
        try {
          await tap(candidate);
          await settle(client);
          const after = await dumpTree(client);
          if (after.pkg !== targetPkg) {
            result.failures.push({
              screenId,
              gid: candidate.node.gid,
              label: candidate.label,
              reason: "left the target app",
            });
            const returned = await backTo(screenId);
            if (returned === undefined) {
              stopped = true;
              break;
            }
            continue;
          }
          const afterIdentity = screenIdentity(after);
          if (afterIdentity.id !== screenId && !visited.has(afterIdentity.id) && visited.size >= maxScreens) {
            result.skipped += 1;
            const returned = await backTo(screenId);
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
          if (afterId === screenId) continue;
          result.edges += 1;
          if (!visited.has(afterId)) await explore(after, depth + 1);
          const returned = await backTo(screenId);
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
          try {
            const now = await dumpTree(client);
            if (now.pkg !== targetPkg) {
              const returned = await backTo(screenId);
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
    await recorder.flush();
    result.saved = true;
  } catch (err) {
    result.failures.push({ reason: err instanceof Error ? err.message : String(err) });
  }
  result.elapsedMs = Date.now() - started;
  return result;
}
