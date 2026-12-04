// Deterministic goal executor: full-tree analysis, bounded scrolling, selector
// preference, one alternate retry, and verification after every action.
// The same engine serves the CLI string grammar and the MCP structured spec.
import { setTimeout as sleep } from "node:timers/promises";
import type { BridgeClient } from "./client.ts";
import { BridgeError } from "./client.ts";
import { UsageError } from "./args.ts";
import {
  HudSession,
  OpError,
  checkResult,
  clickMatch,
  dumpTree,
  findByGid,
  idle,
  inputLock,
  launchApp,
  resolveAppPackage,
  pressKey,
  screenshot,
  scroll,
  swipe,
  swipePoints,
  treeQuery,
  typeText,
  waitForSelector,
} from "./ops.ts";
import { readApkIndex, translatePhrase } from "./apk.ts";
import { createGraphRecorder, findInGraph, graphScreenIdOf, isBlockedPkg, isBlockedTree, shortestPath, type GraphRecorder } from "./graph.ts";
import { GuardRunner, isRecoverableAttemptError, validateGuards } from "./guards.ts";
import { DESTRUCTIVE_WORDS, isCrawlerUnsafeLabel } from "./safety.ts";
import { roleOf } from "./screen.ts";
import { expectOf } from "./api.ts";
import { AxSelect } from "./select.ts";
import {
  analyzeTree,
  resolveTarget,
  writeTempFlow,
  type MatchInfo,
  type ResolvedTarget,
} from "./analyze.ts";
import {
  AmbiguousError,
  ExhaustedError,
  Journal,
  RecoveryTimeoutError,
  candidateViews,
  dismissDialog,
  findByKey,
  grantPermission,
  isOffscreenNode,
  isPermissionPackage,
  nodeInScope,
  permissionTarget,
  resolveCandidates,
  resolveTargetCached,
  runWithRecovery,
  scrollableWithin,
  scrollablesWithin,
  type AttemptRecord,
  type CandidateView,
  type PermissionGrant,
} from "./recover.ts";
import type { Bounds, Condition, Flow, FlowGuard, FlowStep, GraphPathStep, Observed, ScrollDirection, Selector, TreeInfo, UiNode } from "./types.ts";

export type DoAction = "open" | "click" | "long" | "type" | "wait" | "swipe" | "sleep";
export type SwipeDirection = "up" | "down" | "left" | "right";

/** Structural constraints a task must satisfy; every present field must hold. */
export interface UntilSpec {
  sel?: Selector;
  pkg?: string;
  hash?: string;
  text?: string;
  textContains?: string;
  desc?: string;
  descContains?: string;
  id?: string;
  idContains?: string;
  cls?: string;
  clsContains?: string;
}

export type UntilCondition = Selector | UntilSpec;

export interface DoSegment {
  action: DoAction;
  app?: string;
  target?: string;
  text?: string;
  direction?: SwipeDirection;
  /** Milliseconds for a bare `wait <ms>` pause. */
  ms?: number;
}

export interface DoOptions {
  goal?: string;
  steps?: unknown;
  /** Exact phrase aliases applied to segment targets, e.g. RU goal label -> on-screen EN label. */
  aliases?: Record<string, string>;
  dryRun?: boolean;
  timeoutMs?: number;
  maxScroll?: number;
  maxActions?: number;
  keep?: boolean;
  lock?: boolean;
  /** Show the on-device HUD and poll its abort flag while the run is active. */
  hud?: boolean;
  /** Let the HUD session release the lock and clean up on SIGINT/SIGTERM. */
  hudSignals?: boolean;
  /** R1: launch this app (pkg or label) before the first segment. */
  app?: string;
  within?: Selector;
  strict?: boolean;
  first?: boolean;
  maxRecover?: number;
  maxBack?: number;
  allowBack?: boolean;
  allowDismiss?: boolean;
  /** Opt-in: tap allow controls on recognized system permission dialogs. */
  allowPermissions?: boolean;
  /** Open a navigation drawer or overflow menu once when the target is not visible (default on; false disables). */
  explore?: boolean;
  journal?: string;
  shotOnFail?: boolean;
  sid?: string;
  node?: string;
  /** Task goal: stop when this holds; otherwise retry up to `maxAttempts`. */
  until?: UntilCondition;
  /** Whole-run attempts in task mode (integer >= 1, default 1). */
  maxAttempts?: number;
  /** Trap handlers evaluated before segments; a matching guard acts once per cooldown. */
  guards?: FlowGuard[];
  /** Observes each act just before it executes; may throw to veto the action. */
  beforeAct?: (info: { action: DoAction | "guard"; target?: string; node?: UiNode; selector?: Selector }) => void;
  /** Record observed screens and verified transitions into the structural graph (default on). */
  graph?: boolean;
  /** Graph storage directory; defaults to the shared graph directory. */
  graphDir?: string;
  /** Persist vetted static UI labels in the graph; structure only by default. */
  persistLabels?: boolean;
  /** Opt-in: compare target bounds PNG crop before/after click when accessibility tree stays unchanged. */
  visual?: boolean;
}

export interface DoStepResult {
  action: DoAction;
  target?: string;
  ok: boolean;
  ms: number;
  verified: boolean;
  selector?: Selector;
  warnings?: string[];
  attempts?: number;
  recovered?: boolean;
}

export interface DoResult {
  ok: boolean;
  exitCode: number;
  steps: DoStepResult[];
  warnings: string[];
  errors?: string[];
  flow: Flow;
  tempPath: string;
  kept: boolean;
  code?: string;
  step?: number | string;
  candidates?: CandidateView[];
  observed?: Observed;
  attempts?: AttemptRecord[];
  /** Task-mode only: true when `until` was satisfied. */
  done?: boolean;
}

const DIRECTIONS: readonly SwipeDirection[] = ["up", "down", "left", "right"];
const PACKAGE_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/;
const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_MAX_SCROLL = 5;
const DEFAULT_MAX_ACTIONS = 25;
const WAIT_TIMEOUT_MS = 10000;

/** Predicates a replayed `scrollUntil` step can carry (flow validation rejects the rest). */
const SCROLL_REPLAY_PREDICATES = ["text", "textContains", "desc", "descContains", "id"] as const;
type ScrollReplayPredicate = Pick<Condition, (typeof SCROLL_REPLAY_PREDICATES)[number]>;

class DoAbort extends Error {
  constructor(
    readonly exitCode: number,
    message: string,
    readonly code?: string,
    readonly candidates?: CandidateView[],
    readonly observed?: Observed,
    readonly attempts?: AttemptRecord[],
  ) {
    super(message);
    this.name = "DoAbort";
  }
}

function fieldOf(record: Record<string, unknown>, name: string): string | undefined {
  const value = record[name];
  return typeof value === "string" ? value : undefined;
}

function directionOf(value: string): SwipeDirection | null {
  return (DIRECTIONS as readonly string[]).includes(value) ? (value as SwipeDirection) : null;
}

function unescape(value: string): string {
  return value.replace(/\\(.)/g, "$1");
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return unescape(trimmed.slice(1, -1));
  }
  return unescape(trimmed);
}

/** Splits a goal on `;`/`->`/`→` outside double quotes. */
function splitGoal(goal: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < goal.length; i++) {
    const char = goal[i] ?? "";
    if (char === "\\") {
      const next = goal[i + 1] ?? "";
      current += char + next;
      i++;
      continue;
    }
    if (char === '"') {
      quoted = !quoted;
      current += char;
      continue;
    }
    if (!quoted && char === ";") {
      parts.push(current);
      current = "";
      continue;
    }
    if (!quoted && char === "-" && goal[i + 1] === ">") {
      parts.push(current);
      current = "";
      i++;
      continue;
    }
    if (!quoted && char === "→") {
      parts.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  if (quoted) throw new UsageError("do goal has an unterminated double quote");
  parts.push(current);
  return parts.map((part) => part.trim()).filter((part) => part !== "");
}

/** Finds `keyword` outside double quotes; returns the two halves. */
function splitKeyword(input: string, keyword: string): [string, string] | null {
  const lower = input.toLowerCase();
  const needle = keyword.toLowerCase();
  let quoted = false;
  for (let i = 0; i <= input.length - needle.length; i++) {
    const char = input[i] ?? "";
    if (char === "\\") {
      i++;
      continue;
    }
    if (char === '"') {
      quoted = !quoted;
      continue;
    }
    if (!quoted && lower.startsWith(needle, i)) {
      return [input.slice(0, i), input.slice(i + needle.length)];
    }
  }
  return null;
}

/** Parses the CLI goal grammar into deterministic segments. */
export function parseGoal(goal: string): DoSegment[] {
  const parts = splitGoal(goal);
  if (parts.length === 0) throw new UsageError("do needs a non-empty goal");
  return parts.map((raw) => {
    const part = raw.startsWith('"') && raw.endsWith('"') ? unquote(raw) : raw;
    const open = /^open\s+(.+)$/i.exec(part);
    if (open) return { action: "open", app: unquote(open[1] ?? "") };
    if (/^type\s+/i.test(part)) {
      const typeEn = splitKeyword(part, " into ");
      if (!typeEn) throw new UsageError('type needs "<text> into <target>"');
      const prefix = typeEn[0].trim();
      if (!/^type\s+/i.test(prefix)) throw new UsageError('type needs "<text> into <target>"');
      const text = unquote(prefix.replace(/^type\s+/i, "")).trim();
      if (text === "") throw new UsageError('type needs "<text> into <target>"');
      return { action: "type", text, target: unquote(typeEn[1] ?? "") };
    }
    if (/^введи\s+/i.test(part)) {
      const typeRu = splitKeyword(part, " в ");
      if (!typeRu) throw new UsageError('type needs "<text> в <target>"');
      const prefix = typeRu[0].trim();
      if (!/^введи\s+/i.test(prefix)) throw new UsageError('type needs "<text> в <target>"');
      const text = unquote(prefix.replace(/^введи\s+/i, "")).trim();
      if (text === "") throw new UsageError('type needs "<text> в <target>"');
      return { action: "type", text, target: unquote(typeRu[1] ?? "") };
    }
    const click = /^(?:click|tap|открой|нажми)\s+(.+)$/i.exec(part);
    if (click) return { action: "click", target: unquote(click[1] ?? "") };
    const long = /^long\s+(.+)$/i.exec(part);
    if (long) return { action: "long", target: unquote(long[1] ?? "") };
    const pause = /^(?:wait|подожди)\s+(\d+)\s*(?:ms|мс)?$/i.exec(part);
    if (pause) {
      const ms = Number(pause[1]);
      return { action: "sleep", ms: Math.min(ms, 600_000) };
    }
    const wait = /^wait\s+(.+)$/i.exec(part);
    if (wait) return { action: "wait", target: unquote(wait[1] ?? "") };
    const swipeSeg = /^swipe\s+(up|down|left|right)$/i.exec(part);
    if (swipeSeg) {
      const direction = directionOf((swipeSeg[1] ?? "").toLowerCase());
      if (direction) return { action: "swipe", direction };
    }
    const scroll = /^scroll\s+(up|down)$/i.exec(part);
    if (scroll) {
      const intent = (scroll[1] ?? "").toLowerCase();
      const direction: SwipeDirection = intent === "down" ? "up" : "down";
      return { action: "swipe", direction, target: `scroll ${intent}` };
    }
    throw new UsageError(`unsupported goal segment ${JSON.stringify(part)}`);
  });
}

/** Validates the structured MCP spec into the same segment shape. */
export function parseSpec(raw: unknown): DoSegment[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new UsageError("do steps must be a non-empty array");
  }
  return raw.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new UsageError(`do step ${index + 1} must be an object`);
    }
    const record = item as Record<string, unknown>;
    const action = fieldOf(record, "action");
    if (action === "open") {
      const app = fieldOf(record, "app");
      if (!app) throw new UsageError(`do step ${index + 1}: open needs app`);
      return { action: "open", app };
    }
    if (action === "click" || action === "long") {
      const target = fieldOf(record, "target");
      if (!target) throw new UsageError(`do step ${index + 1}: ${action} needs target`);
      return { action, target };
    }
    if (action === "type") {
      const text = fieldOf(record, "text");
      if (text === undefined) throw new UsageError(`do step ${index + 1}: type needs text`);
      const target = fieldOf(record, "target");
      return target === undefined ? { action: "type", text } : { action: "type", text, target };
    }
    if (action === "wait") {
      const target = fieldOf(record, "target");
      if (!target) throw new UsageError(`do step ${index + 1}: wait needs target`);
      return { action: "wait", target };
    }
    if (action === "swipe") {
      const rawDirection = fieldOf(record, "direction");
      const direction = rawDirection === undefined ? null : directionOf(rawDirection);
      if (!direction) throw new UsageError(`do step ${index + 1}: swipe needs direction up|down|left|right`);
      return { action: "swipe", direction };
    }
    throw new UsageError(`do step ${index + 1}: unsupported action ${JSON.stringify(action)}`);
  });
}

function targetLabel(segment: DoSegment): string | undefined {
  return segment.target ?? segment.app ?? segment.direction;
}

function findScrollable(node: UiNode): UiNode | null {
  if (node.scrollable) return node;
  for (const child of node.children) {
    const found = findScrollable(child);
    if (found) return found;
  }
  return null;
}

/** Exact match first; masked/bullet text by length; weaker non-empty fallback. */
function verifyTyped(previous: string, actual: string, expected: string): { verified: boolean; warning?: string } {
  if (actual === expected) return { verified: true };
  if (expected.length > 0 && actual.length === expected.length && actual.trim() !== "" && !/[A-Za-z0-9]/.test(actual)) {
    return { verified: true, warning: "field shows masked text; verified by length" };
  }
  if (previous === "" && actual !== "") {
    return { verified: true, warning: "field was empty and is now non-empty; weaker verification" };
  }
  return { verified: false };
}

function findFocusedEditable(node: UiNode): UiNode | null {
  if (node.editable && node.focused) return node;
  for (const child of node.children) {
    const found = findFocusedEditable(child);
    if (found) return found;
  }
  return null;
}

/** Heuristic: never plan a dry-run type step against an obvious password field. */
function isPasswordField(node: UiNode): boolean {
  return /password|passwd|passcode|pwd/i.test(`${node.id} ${node.desc} ${node.cls}`);
}

/** Selector for the focused editable node, or null when absent/password. */
function focusedEditableSelector(tree: TreeInfo): Selector | null {
  const node = findFocusedEditable(tree.root);
  if (!node || isPasswordField(node)) return null;
  const cond: Condition = {};
  if (node.id) cond.id = node.id;
  else if (node.desc) cond.desc = node.desc;
  else if (node.text) cond.text = node.text;
  else if (node.cls) cond.cls = node.cls;
  else cond.boundsInside = node.bounds;
  return [cond];
}

function scrollBounds(tree: TreeInfo, within?: Selector, direction?: SwipeDirection): Bounds {
  if (within !== undefined) {
    const scope = AxSelect.first(tree.root, within);
    if (scope) return scope.node.bounds;
  }
  const scrollable =
    direction === "up" || direction === "down"
      ? (preferredScrollables(tree)[0] ?? null)
      : findScrollable(tree.root);
  return scrollable ? scrollable.bounds : [0, 0, tree.screen.width, tree.screen.height];
}

function assertScope(tree: TreeInfo, within: Selector | undefined): void {
  if (within === undefined) return;
  if (AxSelect.first(tree.root, within) !== null) return;
  throw new DoAbort(1, `within selector matched nothing: ${JSON.stringify(within)}`, "scope_not_found");
}

/** Nearest enabled clickable/long-clickable ancestor for a matched node, honoring `within`. */
function clickableTarget(
  tree: TreeInfo,
  entry: { node: UiNode; ancestors: UiNode[] },
  action: "click" | "long",
  within?: Selector,
): UiNode | null {
  const allowed = (node: UiNode): boolean => within === undefined || nodeInScope(tree, node, within);
  const find = (accept: (node: UiNode) => boolean): UiNode | null => {
    if (accept(entry.node) && entry.node.enabled && allowed(entry.node)) return entry.node;
    for (let i = entry.ancestors.length - 1; i >= 0; i--) {
      const ancestor = entry.ancestors[i];
      if (ancestor && accept(ancestor) && ancestor.enabled && allowed(ancestor)) return ancestor;
    }
    return null;
  };
  if (action === "long") {
    const target = find((node) => node.longClickable);
    if (target !== null) return target;
  }
  const target = find((node) => node.clickable);
  if (target !== null) return target;
  // No affordance: tap the matched coordinates, as clickNode still allows.
  return entry.node.enabled ? entry.node : null;
}

/** Vertical, larger scrollables first: horizontal strips are a last resort. */
function preferredScrollables(tree: TreeInfo, within?: Selector): UiNode[] {
  const vertical = (node: UiNode): number => (node.bounds[3] - node.bounds[1] > node.bounds[2] - node.bounds[0] ? 1 : 0);
  // Pagers (ViewPager / OriginalViewPager / ViewPager2) often wrap vertical lists at full height;
  // try real vertical list/scroll containers first before falling back to a pager.
  return scrollablesWithin(tree, within).sort(
    (a, b) =>
      vertical(b) - vertical(a) ||
      (/ViewPager/i.test(a.cls) ? 1 : 0) - (/ViewPager/i.test(b.cls) ? 1 : 0) ||
      boundsArea(b.bounds) - boundsArea(a.bounds),
  );
}

/** Scrollable node count; more than one means replay must name its container. */
function countScrollables(root: UiNode): number {
  let count = root.scrollable ? 1 : 0;
  for (const child of root.children) count += countScrollables(child);
  return count;
}

/** Selector that resolves back to exactly this scrollable node on `tree`. */
function uniqueScrollableSelector(tree: TreeInfo, scrollable: UiNode): Selector | null {
  const candidates: Selector[] = [];
  if (scrollable.id !== "") candidates.push([{ id: scrollable.id }]);
  if (scrollable.desc !== "") candidates.push([{ desc: scrollable.desc }]);
  if (scrollable.cls !== "") candidates.push([{ cls: scrollable.cls, boundsInside: scrollable.bounds }]);
  for (const selector of candidates) {
    const found = AxSelect.find(tree.root, selector, { limit: 2 });
    if (found.length === 1 && found[0]!.node.key === scrollable.key) return selector;
  }
  return null;
}

async function clickNode(client: BridgeClient, node: UiNode, long: boolean, deadline: number): Promise<void> {
  const timeoutMs = Math.min(4000, Math.max(1, deadline - Date.now()));
  const res = await client.call("click", { key: node.key, long, expect: expectOf(node) }, timeoutMs);
  checkResult(res);
}

function visualCropFor(node: UiNode, tree: TreeInfo): { x: number; y: number; width: number; height: number } | undefined {
  const left = Math.max(0, Math.floor(node.bounds[0]));
  const top = Math.max(0, Math.floor(node.bounds[1]));
  const right = Math.min(tree.screen.width, Math.ceil(node.bounds[2]));
  const bottom = Math.min(tree.screen.height, Math.ceil(node.bounds[3]));
  const width = right - left;
  const height = bottom - top;
  if (width < 1 || height < 1) return undefined;
  return { x: left, y: top, width, height };
}

/**
 * Custom-drawn controls can change pixels without any tree delta. Auto-visual
 * fallback is limited to checks/toggles, label-less leaves, and Canvas-like
 * surfaces so ordinary buttons keep the strict tree-only contract.
 */
function isVisualFallbackCandidate(node: UiNode): boolean {
  if (node.checkable) return true;
  if (
    /(?:^|[^\p{L}\p{N}_])(?:check(?:box)?\b|toggle\b|switch\b|radio\b|галоч\p{L}*|переключ\p{L}*)/iu.test(
      `${node.text ?? ""} ${node.desc ?? ""}`,
    )
  ) {
    return true;
  }
  if ((node.text ?? "") === "" && (node.desc ?? "") === "" && node.children.length === 0) return true;
  return /canvas|surface|custom/i.test(node.cls) && !node.editable;
}

function sameSelector(a: Selector, b: Selector): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

interface TreeSnapshot {
  hash: string;
  pkg: string;
  stableSignatures: string;
  stableCount: number;
  rawSignatures: string;
  rawCount: number;
}

/** Clock/timer/progress nodes change without the screen meaningfully changing. */
const VOLATILE_ID = /(?:^|[/_.-])(clock|timer|spinner|progress)(?:$|[/_.-])/i;

function isVolatileNode(node: UiNode): boolean {
  // Interactive state is never cosmetic churn: a switch must not hide behind a clock.
  if (node.clickable || node.longClickable || node.editable || node.checkable || node.checked) return false;
  if (/ProgressBar$/.test(node.cls)) return true;
  if (VOLATILE_ID.test(node.id)) return true;
  if (/TextView$/.test(node.cls)) {
    return /^(\d{1,2}:\d{2}(:\d{2})?(\s?[ap]m)?|\d+%)$/i.test((node.text ?? "").trim());
  }
  return false;
}

function collectSignatures(node: UiNode, stable: string[], raw: string[]): void {
  const signature = `${node.sid || node.key}|${node.text}|${node.desc}|${node.checked ? "1" : "0"}|${node.enabled ? "1" : "0"}|${node.selected ? "1" : "0"}|${node.bounds.join(",")}`;
  raw.push(signature);
  if (!isVolatileNode(node)) stable.push(signature);
  for (const child of node.children) collectSignatures(child, stable, raw);
}

function snapshot(tree: TreeInfo): TreeSnapshot {
  const stable: string[] = [];
  const raw: string[] = [];
  collectSignatures(tree.root, stable, raw);
  stable.sort();
  raw.sort();
  return {
    hash: tree.hash,
    pkg: tree.pkg,
    stableSignatures: stable.join(","),
    stableCount: stable.length,
    rawSignatures: raw.join(","),
    rawCount: raw.length,
  };
}

const UNTIL_FIELDS = ["pkg", "hash", "text", "textContains", "desc", "descContains", "id", "idContains", "cls", "clsContains"] as const;

const CONDITION_KEYS: ReadonlySet<string> = new Set([
  "text",
  "textContains",
  "textStartsWith",
  "textMatches",
  "desc",
  "descContains",
  "descMatches",
  "id",
  "idContains",
  "cls",
  "clsContains",
  "pkg",
  "role",
  "rightOf",
  "leftOf",
  "above",
  "below",
  "within",
  "clickable",
  "longClickable",
  "scrollable",
  "editable",
  "checkable",
  "checked",
  "selected",
  "enabled",
  "visible",
  "depth",
  "idx",
  "boundsInside",
  "boundsContains",
  "areaMin",
  "areaMax",
  "point",
  "hasChild",
  "not",
]);

const RELATION_ONLY_KEYS: ReadonlySet<string> = new Set(["margin", "anchor"]);

function validateNestedCondition(value: unknown, label: string): void {
  if (Array.isArray(value)) {
    if (value.length === 0) throw new UsageError(`${label} must be a non-empty selector`);
    value.forEach((group, index) => validateConditionShape(group, `${label}[${index}]`));
    return;
  }
  validateConditionShape(value, label);
}

function validateConditionShape(
  condition: unknown,
  label: string,
  extraKeys?: ReadonlySet<string>,
): void {
  if (!condition || typeof condition !== "object" || Array.isArray(condition)) {
    throw new UsageError(`${label} must be an object`);
  }
  const record = condition as Record<string, unknown>;
  if (Object.keys(record).length === 0) throw new UsageError(`${label} must not be empty`);
  for (const [key, value] of Object.entries(record)) {
    if (extraKeys?.has(key) === true) {
      if (key === "margin") {
        if (typeof value !== "number" || !Number.isFinite(value)) {
          throw new UsageError(`${label}.margin must be a number`);
        }
      } else {
        validateNestedCondition(value, `${label}.anchor`);
      }
      continue;
    }
    if (!CONDITION_KEYS.has(key)) throw new UsageError(`${label} has unknown key ${JSON.stringify(key)}`);
    if (key === "rightOf" || key === "leftOf" || key === "above" || key === "below") {
      if (Array.isArray(value)) {
        if (value.length === 0) throw new UsageError(`${label}.${key} must be a non-empty selector`);
        value.forEach((group, index) => validateConditionShape(group, `${label}.${key}[${index}]`));
      } else {
        validateConditionShape(value, `${label}.${key}`, RELATION_ONLY_KEYS);
      }
      continue;
    }
    if (key === "within" || key === "hasChild" || key === "not") {
      validateNestedCondition(value, `${label}.${key}`);
    }
  }
}

function assertSelectorShape(selector: Selector, label: string): void {
  if (!Array.isArray(selector) || selector.length === 0) {
    throw new UsageError(`${label} must be a non-empty selector`);
  }
  selector.forEach((group, index) => validateConditionShape(group, `${label}[${index}]`));
}

function validateUntil(until: UntilCondition): void {
  if (Array.isArray(until)) {
    assertSelectorShape(until, "until");
    return;
  }
  if (!until || typeof until !== "object") throw new UsageError("until must be a selector or constraint object");
  const record = until as Record<string, unknown>;
  if (record.sel === undefined && UNTIL_FIELDS.every((field) => record[field] === undefined)) {
    throw new UsageError("until needs at least one condition");
  }
  if (record.sel !== undefined) assertSelectorShape(record.sel as Selector, "until.sel");
  for (const field of UNTIL_FIELDS) {
    if (record[field] !== undefined && typeof record[field] !== "string") {
      throw new UsageError(`until.${field} must be a string`);
    }
  }
}

function collectNodes(node: UiNode, out: UiNode[]): void {
  out.push(node);
  for (const child of node.children) collectNodes(child, out);
}

function collectLabels(node: UiNode, out: Set<string>): void {
  if (node.text !== undefined && node.text !== "") out.add(node.text);
  if (node.desc !== undefined && node.desc !== "") out.add(node.desc);
  for (const child of node.children) collectLabels(child, out);
}

function untilMatches(tree: TreeInfo, until: UntilCondition): boolean {
  if (Array.isArray(until)) return until.length > 0 && AxSelect.first(tree.root, until) !== null;
  if (until.pkg !== undefined && tree.pkg !== until.pkg) return false;
  if (until.hash !== undefined && tree.hash !== until.hash) return false;
  if (until.sel !== undefined && AxSelect.first(tree.root, until.sel) === null) return false;
  const nodes: UiNode[] = [];
  collectNodes(tree.root, nodes);
  const has = (value: string, field: "text" | "desc" | "id" | "cls", contains: boolean): boolean =>
    nodes.some((node) => {
      const current = node[field] ?? "";
      return contains ? current.includes(value) : current === value;
    });
  if (until.text !== undefined && !has(until.text, "text", false)) return false;
  if (until.textContains !== undefined && !has(until.textContains, "text", true)) return false;
  if (until.desc !== undefined && !has(until.desc, "desc", false)) return false;
  if (until.descContains !== undefined && !has(until.descContains, "desc", true)) return false;
  if (until.id !== undefined && !has(until.id, "id", false)) return false;
  if (until.idContains !== undefined && !has(until.idContains, "id", true)) return false;
  if (until.cls !== undefined && !has(until.cls, "cls", false)) return false;
  if (until.clsContains !== undefined && !has(until.clsContains, "cls", true)) return false;
  return true;
}

/**
 * Stable signatures decide change first, so a ticking clock cannot fake a
 * transition. A raw-only change means volatile nodes moved: not a change even
 * when the tree hash differs. Hash remains the fallback when signatures match.
 */
function treeChanged(before: TreeSnapshot, after: TreeSnapshot): boolean {
  if (before.pkg !== after.pkg) return true;
  if (before.stableSignatures !== after.stableSignatures || before.stableCount !== after.stableCount) return true;
  if (before.rawSignatures !== after.rawSignatures || before.rawCount !== after.rawCount) return false;
  if (before.hash !== "" && after.hash !== "") return before.hash !== after.hash;
  return false;
}

const VERIFY_TIMEOUT_MS = 1500;
const VERIFY_INTERVAL_MS = 175;
const VERIFY_SETTLE_TIMEOUT_MS = 700;
const VERIFY_SETTLE_QUIET_MS = 120;

interface ChangeOutcome {
  changed: boolean;
  tree: TreeInfo;
  present: boolean;
}

/** Polls a settled screen after an action; fragment transitions are not instant. */
async function pollForChange(
  client: BridgeClient,
  before: TreeSnapshot,
  candidate: Selector | null,
  beforePresent: boolean,
  deadline: number,
  aborted?: () => void,
): Promise<ChangeOutcome> {
  const until = Math.min(deadline, Date.now() + Math.min(VERIFY_TIMEOUT_MS, 4000));
  const hasChanged = (tree: TreeInfo, present: boolean): boolean =>
    treeChanged(before, snapshot(tree)) || (candidate !== null && beforePresent && !present);
  let lastHash = before.hash;
  let latestTree: TreeInfo | null = null;
  for (;;) {
    aborted?.();
    const polled = lastHash !== ""
      ? await treeQuery(client, { since: lastHash })
      : { unchanged: false, hash: "", tree: await dumpTree(client) };
    if (polled.unchanged || polled.tree === undefined) {
      if (polled.hash !== "") lastHash = polled.hash;
      const remaining = until - Date.now();
      if (remaining <= 0) {
        const tree = latestTree ?? (await dumpTree(client));
        const present = candidate === null ? false : AxSelect.first(tree.root, candidate) !== null;
        return { changed: false, tree, present };
      }
      await sleep(Math.min(VERIFY_INTERVAL_MS, remaining));
      continue;
    }
    const tree = polled.tree;
    latestTree = tree;
    if (tree.hash !== "") lastHash = tree.hash;
    const present = candidate === null ? false : AxSelect.first(tree.root, candidate) !== null;
    if (hasChanged(tree, present)) {
      const remaining = until - Date.now();
      if (remaining > 50) {
        let settledHash = "";
        try {
          const settled = await idle(client, {
            timeoutMs: Math.min(VERIFY_SETTLE_TIMEOUT_MS, remaining),
            quietMs: Math.min(VERIFY_SETTLE_QUIET_MS, remaining),
          });
          settledHash = settled.hash;
        } catch {
          // Older bridges or minimal test stubs without idle keep the polled tree.
        }
        aborted?.();
        if (settledHash !== "" && tree.hash !== "" && settledHash !== tree.hash) {
          const settledTree = await dumpTree(client);
          latestTree = settledTree;
          if (settledTree.hash !== "") lastHash = settledTree.hash;
          const settledPresent = candidate === null ? false : AxSelect.first(settledTree.root, candidate) !== null;
          if (hasChanged(settledTree, settledPresent)) {
            return { changed: true, tree: settledTree, present: settledPresent };
          }
          const afterSettle = until - Date.now();
          if (afterSettle <= 0) return { changed: false, tree: settledTree, present: settledPresent };
          await sleep(Math.min(VERIFY_INTERVAL_MS, afterSettle));
          continue;
        }
      }
      return { changed: true, tree, present };
    }
    const remaining = until - Date.now();
    if (remaining <= 0) return { changed: false, tree, present };
    await sleep(Math.min(VERIFY_INTERVAL_MS, remaining));
  }
}

interface Attempt {
  selector: Selector;
  unique: boolean;
  matchKey: string;
  warnings: string[];
  target?: UiNode;
  direct?: boolean;
  area?: number;
}

interface NodeScrollAction {
  kind: "node";
  direction: ScrollDirection;
  scrollable: UiNode;
  swipeFallback: { x1: number; y1: number; x2: number; y2: number };
}

interface SwipeScrollAction {
  kind: "swipe";
  step: FlowStep;
}

type ScrollAction = NodeScrollAction | SwipeScrollAction;

interface Located {
  tree: TreeInfo;
  attempts: Attempt[];
  scrolls: number;
  warnings: string[];
  /** Device actions already performed while locating (e.g. a tab switch to replay). */
  flowSteps?: FlowStep[];
}

function actionable(
  tree: TreeInfo,
  match: MatchInfo,
  action: "click" | "long" | "type" | "wait",
  targets?: Map<string, ResolvedTarget | null>,
): Attempt | null {
  if (action === "wait") {
    if (!match.recommended) return null;
    return {
      selector: match.recommended,
      unique: match.candidates.some((entry) => entry.kind === match.recommendedKind && entry.unique),
      matchKey: match.key,
      warnings: match.warnings,
    };
  }
  const resolved = resolveTargetCached(tree, match.key, action, targets);
  if (!resolved) return null;
  if (action === "type" && !resolved.node.editable) return null;
  if (action === "long" && !resolved.node.clickable && !resolved.node.longClickable) return null;
  return {
    selector: resolved.selector,
    unique: resolved.unique,
    matchKey: match.key,
    warnings: resolved.warnings,
    target: resolved.node,
    direct: resolved.node.key === match.key,
    area: boundsArea(resolved.node.bounds),
  };
}

function boundsArea(bounds: Bounds): number {
  return Math.max(0, bounds[2] - bounds[0]) * Math.max(0, bounds[3] - bounds[1]);
}

function buildAttempts(
  tree: TreeInfo,
  matches: MatchInfo[],
  action: "click" | "long" | "type" | "wait",
  targets?: Map<string, ResolvedTarget | null>,
): Attempt[] {
  const attempts: Attempt[] = [];
  for (const match of matches) {
    const attempt = actionable(tree, match, action, targets);
    if (attempt) attempts.push(attempt);
  }
  if (action === "click" || action === "long") {
    // Directly clickable labels beat ancestors; within a tier, larger rows beat
    // headers. Array#sort is stable, so reading order breaks ties.
    attempts.sort((a, b) => {
      const directDelta = Number(b.direct === true) - Number(a.direct === true);
      if (directDelta !== 0) return directDelta;
      return (b.area ?? 0) - (a.area ?? 0);
    });
  }
  return attempts;
}

function describeMatch(match: MatchInfo): string {
  const label = match.text || match.desc || match.cls;
  return `${JSON.stringify(label)} bounds=[${match.bounds.join(",")}] sid=${match.sid}`;
}

interface AlternativeChoice {
  selector: Selector;
  /** True when the selector targets the primary node (or its label). */
  sameNode: boolean;
}

function alternativeSelectors(
  tree: TreeInfo,
  selected: Attempt,
  others: Attempt[],
  action: "click" | "long" | "type",
): AlternativeChoice[] {
  const out: AlternativeChoice[] = [];
  const push = (selector: Selector, unique: boolean, sameNode: boolean): void => {
    if (!unique) return;
    if (sameSelector(selector, selected.selector)) return;
    if (selector.some((group) => Object.keys(group).length === 0)) return;
    if (out.some((entry) => sameSelector(entry.selector, selector))) return;
    out.push({ selector, sameNode });
  };
  const resolved = resolveTarget(tree, selected.matchKey, action);
  if (resolved) {
    for (const candidate of resolved.candidates) push(candidate.sel, candidate.unique, true);
  }
  for (const other of others) push(other.selector, other.unique, false);
  return out;
}

const OPEN_AFFORDANCE =
  /^(open navigation drawer|navigation drawer|open menu|show menu|more options|overflow menu|menu|меню|ещё|еще|открыть меню)$/i;

/** First visible clickable-looking drawer/overflow affordance, else null. */
function findOpenAffordance(root: UiNode): UiNode | null {
  const label = `${root.text ?? ""} ${root.desc ?? ""}`.trim();
  if (label !== "" && OPEN_AFFORDANCE.test(label) && (root.clickable || root.children.length === 0)) {
    return root;
  }
  for (const child of root.children) {
    const found = findOpenAffordance(child);
    if (found !== null) return found;
  }
  return null;
}

/** Clicks one drawer/overflow opener and returns the changed tree, or null when nothing changed. */
async function openHiddenContainer(
  client: BridgeClient,
  tree: TreeInfo,
  deadline: number,
  aborted?: () => void,
  onOpened?: (label: string) => void,
): Promise<{ tree: TreeInfo; label: string; selector: Selector } | null> {
  const opener = findOpenAffordance(tree.root);
  if (opener === null) return null;
  const label = (opener.desc || opener.text || "").trim();
  const selector: Selector = opener.text ? [{ text: opener.text }] : [{ desc: opener.desc ?? label }];
  const before = snapshot(tree);
  await clickMatch(client, selector, { timeoutMs: Math.min(VERIFY_TIMEOUT_MS, Math.max(1, deadline - Date.now())) });
  // Record before polling: an abort or timeout here still needs a rollback.
  onOpened?.(label);
  const outcome = await pollForChange(client, before, null, false, deadline, aborted);
  return outcome.changed ? { tree: outcome.tree, label, selector } : null;
}

interface TabExploreOptions {
  deadline: number;
  scrollAction: () => void;
  aborted?: () => void;
  beforeAct?: NonNullable<DoOptions["beforeAct"]>;
  strict?: boolean;
  first?: boolean;
  sid?: string;
  node?: string;
  onTransition?: (before: TreeInfo, after: TreeInfo, step: Parameters<GraphRecorder["recordTransition"]>[2]) => void;
}

/**
 * Unique selector for a tab/restore target: id/desc/text/cls+text first, then
 * the node bounds. AxSelect.find is the matcher `resolveCandidates` uses; the
 * key/sid identity check keeps a duplicate label from selecting a sibling.
 */
function uniqueTabSelector(tree: TreeInfo, node: UiNode): Selector | null {
  const attempts: Selector[] = [];
  if (node.id !== "") attempts.push([{ id: node.id }]);
  if (node.desc !== "") attempts.push([{ desc: node.desc }]);
  if (node.text !== "") attempts.push([{ text: node.text }]);
  attempts.push([{ cls: node.cls, ...(node.text !== "" ? { text: node.text } : {}) }]);
  attempts.push([{ cls: node.cls, boundsInside: node.bounds }]);
  for (const selector of attempts) {
    const matches = AxSelect.find(tree.root, selector, { limit: 2 });
    if (matches.length !== 1) continue;
    const match = matches[0]!;
    if (match.node.key === node.key || (node.sid !== "" && match.node.sid === node.sid)) return selector;
  }
  return null;
}

/**
 * Bounded tab/segment exploration: click up to two unselected tab controls that
 * sit next to a selected sibling, look for `query` on each reached screen, and
 * restore the original tab when nothing matches. Returns the attempts and the
 * executed switch steps on the first screen that reveals the target, or null
 * after best-effort restore.
 */
async function exploreTabs(
  client: BridgeClient,
  tree: TreeInfo,
  query: string,
  action: "click" | "long" | "type" | "wait",
  opts: TabExploreOptions,
  warnings: string[],
): Promise<{ tree: TreeInfo; attempts: Attempt[]; flowSteps: FlowStep[] } | null> {
  interface Candidate {
    node: UiNode;
    selector: Selector;
    selectedSibling: UiNode | null;
  }
  const candidates: Candidate[] = [];
  const seen = new Set<string>();
  const visit = (node: UiNode, siblings: UiNode[]): void => {
    const selectedSibling = siblings.find((sibling) => sibling !== node && sibling.selected) ?? null;
    const segment =
      node.selected === false &&
      node.clickable &&
      (node.text !== "" || node.desc !== "") &&
      selectedSibling !== null;
    if (
      node.enabled &&
      node.clickable &&
      !node.selected &&
      (roleOf(node) === "tab" || segment) &&
      (node.pkg === "" || !isBlockedPkg(node.pkg)) &&
      !isCrawlerUnsafeLabel(node.text, node.desc, node.id)
    ) {
      const id = node.sid !== "" ? node.sid : node.key;
      if (!seen.has(id)) {
        const selector = uniqueTabSelector(tree, node);
        if (selector !== null) {
          seen.add(id);
          candidates.push({ node, selector, selectedSibling });
        }
      }
    }
    for (const child of node.children) visit(child, node.children);
  };
  visit(tree.root, []);
  if (candidates.length === 0) return null;
  const pending = candidates.slice(0, 2);
  const original = pending.find((entry) => entry.selectedSibling !== null)?.selectedSibling ?? null;
  const originalSelector =
    original === null || isCrawlerUnsafeLabel(original.text, original.desc, original.id)
      ? null
      : uniqueTabSelector(tree, original);
  const tabFlowSteps: FlowStep[] = [];
  let touched = false;
  const restore = async (): Promise<void> => {
    if (!touched) return;
    try {
      const current = await dumpTree(client);
      if (originalSelector !== null && original !== null && current.pkg === tree.pkg) {
        const matches = AxSelect.find(current.root, originalSelector, { limit: 2 });
        const match = matches.length === 1 ? matches[0]!.node : null;
        const same =
          match !== null &&
          (match.key === original.key || (original.sid !== "" && match.sid === original.sid));
        if (match !== null && same) {
          opts.beforeAct?.({
            action: "click",
            target: (original.text || original.desc || "").trim(),
            selector: originalSelector,
            node: match,
          });
          opts.aborted?.();
          opts.scrollAction();
          await clickMatch(client, originalSelector, {
            expectedPkg: current.pkg,
            requireUnique: true,
            rejectUnsafe: true,
            expectedIdentity: {
              ...(original.sid === "" ? {} : { sid: original.sid }),
              ...(original.gid === "" ? {} : { gid: original.gid }),
              cls: original.cls,
              bounds: original.bounds,
            },
            timeoutMs: Math.min(VERIFY_TIMEOUT_MS, Math.max(1, opts.deadline - Date.now())),
          });
          return;
        }
      }
      if (current.hash !== tree.hash || current.pkg !== tree.pkg) {
        opts.aborted?.();
        opts.scrollAction();
        await pressKey(client, "back");
      }
    } catch (err) {
      // Budget, abort, and hook failures must surface; stale controls are best effort.
      if (err instanceof DoAbort || !(err instanceof OpError)) throw err;
    }
  };
  try {
    for (const candidate of pending) {
      opts.aborted?.();
      if (Date.now() >= opts.deadline) {
        throw new DoAbort(4, `timeout while exploring tabs for ${JSON.stringify(query)}`);
      }
      const label = (candidate.node.text || candidate.node.desc || "").trim();
      const selector = candidate.selector;
      const beforeTabTree = await dumpTree(client);
      if (beforeTabTree.pkg !== tree.pkg) {
        warnings.push(
          `explore: foreground changed to ${JSON.stringify(beforeTabTree.pkg)} before switching tab ${JSON.stringify(label)}`,
        );
        return null;
      }
      if (AxSelect.first(beforeTabTree.root, selector) === null) continue;
      opts.beforeAct?.({ action: "click", target: label, selector, node: candidate.node });
      opts.aborted?.();
      opts.scrollAction();
      touched = true;
      const before = snapshot(beforeTabTree);
      try {
        await clickMatch(client, selector, {
          expectedPkg: beforeTabTree.pkg,
          requireUnique: true,
          rejectUnsafe: true,
          expectedIdentity: {
            ...(candidate.node.sid === "" ? {} : { sid: candidate.node.sid }),
            ...(candidate.node.gid === "" ? {} : { gid: candidate.node.gid }),
            cls: candidate.node.cls,
            bounds: candidate.node.bounds,
          },
          timeoutMs: Math.min(VERIFY_TIMEOUT_MS, Math.max(1, opts.deadline - Date.now())),
        });
      } catch (err) {
        if (!(err instanceof OpError)) throw err;
        warnings.push(`explore: could not switch tab ${JSON.stringify(label)}: ${err.message}`);
        continue;
      }
      const outcome = await pollForChange(client, before, selector, true, opts.deadline, opts.aborted);
      if (outcome.tree.pkg === "" || isBlockedTree(outcome.tree)) {
        warnings.push(
          `explore: tab ${JSON.stringify(label)} entered blocked package ${JSON.stringify(outcome.tree.pkg)}`,
        );
        try {
          opts.aborted?.();
          opts.scrollAction();
          await pressKey(client, "back");
        } catch (err) {
          if (err instanceof DoAbort || !(err instanceof OpError)) throw err;
        }
        return null;
      }
      if (!outcome.changed) {
        warnings.push(`explore: tab ${JSON.stringify(label)} did not change the screen`);
        continue;
      }
      tabFlowSteps.push({ click: { sel: selector } });
      opts.onTransition?.(beforeTabTree, outcome.tree, {
        action: "click",
        selector,
        target: label,
        gid: candidate.node.gid,
      });
      warnings.push(`explore: switched tab ${JSON.stringify(label)}`);
      const targets = new Map<string, ResolvedTarget | null>();
      const analysis = analyzeTree(outcome.tree, { query, hints: false });
      const resolved = resolveCandidates(outcome.tree, {
        query,
        action,
        strict: opts.strict !== false,
        first: opts.first === true,
        analysis,
        targets,
        ...(opts.sid === undefined ? {} : { sid: opts.sid }),
        ...(opts.node === undefined ? {} : { node: opts.node }),
      });
      if (resolved.ambiguous && opts.first !== true) continue;
      let attempts = buildAttempts(outcome.tree, analysis.matches, action, targets);
      if (resolved.candidate) {
        const chosen = resolved.candidate;
        const primaryAttempt: Attempt = {
          selector: chosen.selector,
          unique: true,
          matchKey: chosen.matchNode.key,
          warnings: resolved.ambiguous ? ["ambiguous target; acted on the top candidate (--first)"] : [],
          target: chosen.node,
          direct: chosen.node.key === chosen.matchNode.key,
          area: boundsArea(chosen.node.bounds),
        };
        attempts = [primaryAttempt, ...attempts.filter((entry) => entry.matchKey !== chosen.matchNode.key)];
      }
      if (attempts.length > 0) return { tree: outcome.tree, attempts, flowSteps: [...tabFlowSteps] };
    }
  } catch (err) {
    await restore();
    throw err;
  }
  await restore();
  return null;
}

async function locate(
  client: BridgeClient,
  query: string,
  action: "click" | "long" | "type" | "wait",
  opts: {
    maxScroll: number;
    deadline: number;
    scrollAction: () => void;
    locked: boolean;
    within?: Selector;
    strict?: boolean;
    first?: boolean;
    sid?: string;
    node?: string;
    explore?: boolean;
    aborted?: () => void;
    /** Receives failure warnings that would otherwise die with the throw. */
    warn?: (message: string) => void;
    /** Internal: scrolls already spent by an earlier search for this query. */
    scrolls?: number;
    /** Internal: one cached-APK alias retry only. */
    apkRetry?: boolean;
    /** Internal: one recorded-graph detour retry only. */
    graphRetry?: boolean;
    /** Optional graph-guided detour when target is absent after scrolling. */
    graphNavigate?: (tree: TreeInfo, query: string) => Promise<{ tree: TreeInfo; flowSteps: FlowStep[] } | null>;
    /** Caller's scope-check tree, so the first search round trip is not a second dump. */
    initialTree?: TreeInfo;
    /** Set false to skip bounded tab/segment exploration on hard not-found. */
    exploreTabs?: boolean;
    /** Receives graph edges discovered while exploring tabs. */
    onTransition?: (before: TreeInfo, after: TreeInfo, step: Parameters<GraphRecorder["recordTransition"]>[2]) => void;
    /** Observes automatic exploration/restore clicks before they execute. */
    beforeAct?: NonNullable<DoOptions["beforeAct"]>;
  },
): Promise<Located> {
  const warnings: string[] = [];
  const priorScrolls = opts.scrolls ?? 0;
  let localScrolls = 0;
  let explored = false;
  let openedLabel: string | null = null;
  let openedSelector: Selector | null = null;
  let containerIndex = 0;
  let direction: ScrollDirection = "forward";
  const scrollActions: ScrollAction[] = [];
  const initialTree = opts.initialTree ?? (await dumpTree(client));
  let scrollBaseTree = initialTree;
  let tree = initialTree;

  const rollback = async (): Promise<void> => {
    if (openedLabel === null) return;
    const label = openedLabel;
    openedLabel = null;
    try {
      await pressKey(client, "back");
      const warning = `pressed back to close hidden container ${JSON.stringify(label)}`;
      warnings.push(warning);
      opts.warn?.(warning);
    } catch {
      const warning = `could not close hidden container ${JSON.stringify(label)}`;
      warnings.push(warning);
      opts.warn?.(warning);
    }
  };

  /** First replay predicate strictly absent from the start screen, or null. */
  const scrollPredicate = (primary: Attempt | undefined): ScrollReplayPredicate | null => {
    const candidates: ScrollReplayPredicate[] = [];
    const target = primary?.target;
    if (target !== undefined) {
      if (target.text !== "") candidates.push({ text: target.text });
      if (target.desc !== "") candidates.push({ desc: target.desc });
      if (target.id !== "") candidates.push({ id: target.id });
    }
    if (primary !== undefined) {
      for (const group of primary.selector) {
        const keys = Object.keys(group);
        const key = keys[0];
        if (keys.length !== 1 || key === undefined) continue;
        if (!(SCROLL_REPLAY_PREDICATES as readonly string[]).includes(key)) continue;
        const value = (group as Record<string, unknown>)[key];
        if (typeof value !== "string" || value === "") continue;
        candidates.push({ [key]: value } as ScrollReplayPredicate);
      }
    }
    if (query !== "") candidates.push({ textContains: query });
    return candidates.find((clause) => AxSelect.first(scrollBaseTree.root, [clause]) === null) ?? null;
  };

  /** Flow steps that reproduce locate's effective device actions from the initial screen. */
  const replaySteps = (compact: boolean, primary?: Attempt): FlowStep[] => {
    const steps: FlowStep[] = [];
    if (openedSelector !== null) steps.push({ click: { sel: openedSelector } });
    if (scrollActions.length === 0) return steps;
    if (compact && scrollActions.length <= 25) {
      const allNode = scrollActions.every((action): action is NodeScrollAction => action.kind === "node");
      if (allNode) {
        const firstNode = scrollActions[0] as NodeScrollAction;
        const sameDirection = scrollActions.every(
          (action) => action.kind === "node" && action.direction === firstNode.direction,
        );
        const sameContainer = scrollActions.every(
          (action) =>
            action.kind === "node" &&
            action.scrollable.key === firstNode.scrollable.key &&
            action.scrollable.sid === firstNode.scrollable.sid,
        );
        const predicate = scrollPredicate(primary);
        const needsContainer = opts.within !== undefined || countScrollables(scrollBaseTree.root) > 1;
        const container = needsContainer
          ? uniqueScrollableSelector(scrollBaseTree, firstNode.scrollable)
          : null;
        if (sameDirection && sameContainer && predicate !== null && (container !== null || !needsContainer)) {
          steps.push({
            scrollUntil: {
              direction: firstNode.direction,
              maxScrolls: Math.min(25, Math.max(scrollActions.length + 3, 5)),
              ...(container === null ? {} : { container }),
              ...predicate,
            },
          });
          return steps;
        }
      }
    }
    if (opts.locked === true && !warnings.includes("emit-flow: emitted swipe steps require unlocked replay")) {
      warnings.push("emit-flow: emitted swipe steps require unlocked replay");
    }
    for (const action of scrollActions) {
      if (action.kind === "swipe") steps.push(action.step);
      else steps.push({ swipe: { ...action.swipeFallback, ms: 300 } });
    }
    return steps;
  };

  /** Cached APK translations that are actually on screen; no adb/aapt2 here. */
  const aliasFor = (current: TreeInfo): string | null => {
    const index = readApkIndex(current.pkg);
    if (index === null) return null;
    const labels = new Set<string>();
    collectLabels(current.root, labels);
    const hit = translatePhrase(index, query, labels).find(
      (entry) => entry.uiMatch && entry.text.trim() !== "" && entry.text !== query,
    );
    return hit === undefined ? null : hit.text;
  };

  const fail = async (exitCode: number, message: string, code?: string): Promise<Located> => {
    if (opts.apkRetry !== true) {
      const alias = aliasFor(tree);
      if (alias !== null) {
        try {
          const prefixSteps = replaySteps(false);
          const retried = await locate(client, alias, action, {
            ...opts,
            apkRetry: true,
            scrolls: priorScrolls + localScrolls,
            initialTree: tree,
          });
          retried.warnings.unshift(...warnings);
          retried.warnings.unshift(`apk alias ${JSON.stringify(query)} -> ${JSON.stringify(alias)}`);
          const steps = [...prefixSteps, ...(retried.flowSteps ?? [])];
          if (steps.length > 0) retried.flowSteps = steps;
          return retried;
        } catch (err) {
          await rollback();
          throw err;
        }
      }
    }
    if (
      opts.graphRetry !== true &&
      opts.apkRetry !== true &&
      action !== "wait" &&
      opts.explore !== false &&
      opts.within === undefined &&
      opts.graphNavigate !== undefined
    ) {
      const landed = await opts.graphNavigate(tree, query);
      if (landed !== null) {
        try {
          const prefixSteps = replaySteps(false);
          const retried = await locate(client, query, action, {
            ...opts,
            graphRetry: true,
            scrolls: priorScrolls + localScrolls,
            initialTree: landed.tree,
          });
          retried.warnings.unshift(...warnings);
          const steps = [...prefixSteps, ...landed.flowSteps, ...(retried.flowSteps ?? [])];
          if (steps.length > 0) retried.flowSteps = steps;
          return retried;
        } catch (err) {
          await rollback();
          throw err;
        }
      }
    }
    if (
      opts.explore === true &&
      opts.exploreTabs !== false &&
      opts.within === undefined &&
      !opts.locked &&
      action !== "wait" &&
      analyzeTree(tree, { query, hints: false }).matches.length === 0
    ) {
      const found = await exploreTabs(
        client,
        tree,
        query,
        action,
        {
          deadline: opts.deadline,
          scrollAction: opts.scrollAction,
          ...(opts.aborted === undefined ? {} : { aborted: opts.aborted }),
          strict: opts.strict,
          first: opts.first,
          ...(opts.sid === undefined ? {} : { sid: opts.sid }),
          ...(opts.node === undefined ? {} : { node: opts.node }),
          ...(opts.onTransition === undefined ? {} : { onTransition: opts.onTransition }),
          ...(opts.beforeAct === undefined ? {} : { beforeAct: opts.beforeAct }),
        },
        warnings,
      );
      if (found !== null) {
        const prefixSteps = replaySteps(false);
        const steps = [...prefixSteps, ...found.flowSteps];
        return {
          tree: found.tree,
          attempts: found.attempts,
          scrolls: priorScrolls + localScrolls,
          warnings,
          ...(steps.length === 0 ? {} : { flowSteps: steps }),
        };
      }
    }
    await rollback();
    throw new DoAbort(exitCode, message, code);
  };

  try {
    for (;;) {
      opts.aborted?.();
      const analysis = analyzeTree(tree, { query, hints: false });
      const targets = new Map<string, ResolvedTarget | null>();
      const resolved = resolveCandidates(tree, {
        query,
        action,
        ...(opts.within === undefined ? {} : { within: opts.within }),
        strict: opts.strict !== false,
        first: opts.first === true,
        analysis,
        targets,
        ...(opts.sid === undefined ? {} : { sid: opts.sid }),
        ...(opts.node === undefined ? {} : { node: opts.node }),
      });
      if (resolved.scopeMissing) {
        throw new DoAbort(1, `within selector matched nothing: ${JSON.stringify(opts.within ?? [])}`, "scope_not_found");
      }
      if (resolved.explicitOutOfScope) {
        throw new DoAbort(1, "explicit target is outside --within scope", "scope_not_found");
      }
      if (resolved.ambiguous && opts.first !== true) {
        throw new AmbiguousError(candidateViews(resolved.candidates, 3, tree), resolved.observed);
      }
      const scopedMatches =
        opts.within === undefined
          ? analysis.matches
          : analysis.matches.filter((match) => {
              const node = findByKey(tree.root, match.key);
              return node !== null && nodeInScope(tree, node, opts.within as Selector);
            });
      let attempts = buildAttempts(tree, scopedMatches, action, targets);
      if (resolved.candidate) {
        const chosen = resolved.candidate;
        const primaryAttempt: Attempt = {
          selector: chosen.selector,
          unique: true,
          matchKey: chosen.matchNode.key,
          warnings: resolved.ambiguous ? ["ambiguous target; acted on the top candidate (--first)"] : [],
          target: chosen.node,
          direct: chosen.node.key === chosen.matchNode.key,
          area: boundsArea(chosen.node.bounds),
        };
        attempts = [primaryAttempt, ...attempts.filter((entry) => entry.matchKey !== chosen.matchNode.key)];
      }
      const record = (list: Attempt[]): Located => {
        const primary = list[0];
        if (analysis.matches.length > 1 && primary) {
          const chosen = analysis.matches.find((match) => match.key === primary.matchKey);
          const rejected = analysis.matches.filter((match) => match.key !== primary.matchKey);
          warnings.push(
            `${analysis.matches.length} matches; chose ${chosen ? describeMatch(chosen) : primary.matchKey}; others: ${rejected.map(describeMatch).join("; ")}`,
          );
        }
        if (primary) {
          warnings.push(...primary.warnings);
          if (!primary.unique) warnings.push(`selector is not unique; alternatives recorded`);
        }
        if (list.length > 1) {
          warnings.push(`alternatives: ${list.slice(1).map((attempt) => JSON.stringify(attempt.selector)).join(", ")}`);
        }
        const steps = replaySteps(true, primary);
        return {
          tree,
          attempts: list,
          scrolls: priorScrolls + localScrolls,
          warnings,
          ...(steps.length === 0 ? {} : { flowSteps: steps }),
        };
      };
      if (attempts.length > 0) {
        // Viewport first: an offscreen match still exists, so scroll it into view
        // while budget remains instead of clicking blind.
        const visible = attempts.filter((attempt) => attempt.target === undefined || !isOffscreenNode(tree, attempt.target));
        if (visible.length > 0 || action === "wait") {
          // Never keep blind offscreen fallbacks: scrolling or failing is safer.
          return record(visible.length === 0 ? attempts : visible);
        }
        if (priorScrolls + localScrolls >= opts.maxScroll) {
          return await fail(
            1,
            `not found: ${JSON.stringify(query)} after ${priorScrolls + localScrolls} scroll(s); match is offscreen`,
          );
        }
      }
      if (attempts.length === 0 && opts.explore === true && !explored) {
        explored = true;
        const opened = await openHiddenContainer(client, tree, opts.deadline, opts.aborted, (label) => {
          openedLabel = label;
        });
        if (opened !== null) {
          tree = opened.tree;
          scrollBaseTree = opened.tree;
          openedSelector = opened.selector;
          warnings.push(`opened hidden container ${JSON.stringify(opened.label)} to find ${JSON.stringify(query)}`);
          continue;
        }
        openedLabel = null;
      }
      if (priorScrolls + localScrolls >= opts.maxScroll) {
        return await fail(
          action === "wait" ? 4 : 1,
          action === "wait"
            ? `timeout: waiting for ${JSON.stringify(query)}`
            : `not found: ${JSON.stringify(query)} after ${priorScrolls + localScrolls} scroll(s)`,
        );
      }
      const containers = preferredScrollables(tree, opts.within);
      const scrollable = containers[Math.min(containerIndex, containers.length - 1)] ?? null;
      if (!scrollable) {
        return await fail(
          action === "wait" ? 4 : 1,
          action === "wait"
            ? `timeout: waiting for ${JSON.stringify(query)}`
            : `not found: ${JSON.stringify(query)} (no scrollable container)`,
        );
      }
      if (Date.now() >= opts.deadline) {
        await rollback();
        throw new DoAbort(4, `timeout while searching for ${JSON.stringify(query)}`);
      }
      const before = snapshot(tree);
      opts.scrollAction();
      let scrolledNow = false;
      try {
        await scroll(client, scrollable, direction);
        scrolledNow = true;
      } catch (err) {
        if (!(err instanceof OpError)) throw err;
      }
      if (scrolledNow) {
        localScrolls++;
        const outcome = await pollForChange(client, before, null, false, opts.deadline, opts.aborted);
        tree = outcome.tree;
        if (outcome.changed) {
          const swipeDirection =
            direction === "forward"
              ? "up"
              : direction === "backward"
                ? "down"
                : direction === "left"
                  ? "right"
                  : "left";
          scrollActions.push({
            kind: "node",
            direction,
            scrollable,
            swipeFallback: swipePoints(scrollable.bounds, swipeDirection, 4, 1),
          });
          warnings.push(`node-scrolled ${priorScrolls + localScrolls} time(s) to find ${JSON.stringify(query)}`);
          continue;
        }
      }
      // A gesture is a second action and must also fit the scroll budget.
      if (!opts.locked && priorScrolls + localScrolls < opts.maxScroll) {
        // The gesture is its own action even when the node scroll already ran.
        opts.scrollAction();
        const points = swipePoints(scrollable.bounds, direction === "forward" ? "up" : "down", 4, 1);
        await swipe(client, points.x1, points.y1, points.x2, points.y2, 300);
        localScrolls++;
        const outcome = await pollForChange(client, before, null, false, opts.deadline, opts.aborted);
        tree = outcome.tree;
        if (outcome.changed) {
          scrollActions.push({ kind: "swipe", step: { swipe: { ...points, ms: 300 } } });
          warnings.push(
            `scrolled ${direction === "forward" ? "up" : "down"} ${priorScrolls + localScrolls} time(s) to find ${JSON.stringify(query)}`,
          );
          continue;
        }
      }
      // A slow transition can land after polling gave up: settle once and
      // re-check before flipping direction.
      try {
        await idle(client, { timeoutMs: 500, quietMs: 50 });
      } catch {
        // Older bridges lack idle; the direction flip is still safe.
      }
      const settled = await dumpTree(client);
      tree = settled;
      if (treeChanged(before, snapshot(settled))) {
        warnings.push(`screen settled while searching for ${JSON.stringify(query)}`);
        continue;
      }
      // Forward is exhausted on this container: try backward, then the next one.
      if (direction === "forward") {
        direction = "backward";
        continue;
      }
      direction = "forward";
      containerIndex++;
      if (containerIndex >= containers.length) {
        if (opts.locked) {
          return await fail(
            1,
            "gestures are unavailable while input is locked; no node scroll changed the screen (disable the lock with --no-lock)",
            "locked",
          );
        }
        return await fail(
          action === "wait" ? 4 : 1,
          action === "wait"
            ? `timeout: waiting for ${JSON.stringify(query)}`
            : `not found: ${JSON.stringify(query)} after ${priorScrolls + localScrolls} scroll(s)`,
        );
      }
    }
  } catch (err) {
    await rollback();
    throw err;
  }
}

async function resolveAppPkg(client: BridgeClient, target: string): Promise<string> {
  // Strict package shape stays a fast path: no apps round trip for `open com.foo`.
  if (PACKAGE_RE.test(target)) return target;
  const resolved = await resolveAppPackage(client, target);
  if (!resolved.ok && resolved.code === "ambiguous") {
    const names = resolved.candidates.map((app) => app.pkg).join(", ");
    throw new UsageError(`app label ${JSON.stringify(target)} is ambiguous: ${names}`);
  }
  if (!resolved.ok) {
    const hint = resolved.suggestions.length ? `; did you mean ${resolved.suggestions.join(", ")}?` : "";
    throw new OpError("not_found", `no app label matches ${JSON.stringify(target)}${hint}`);
  }
  return resolved.pkg;
}

function makeResult(
  opts: { steps: DoStepResult[]; warnings: string[]; errors: string[]; flowSteps: FlowStep[]; goal: string },
  options: DoOptions,
  exitCode: number,
): DoResult {
  const flow: Flow = {
    name: `do ${opts.goal}`.trim(),
    steps: opts.flowSteps.length > 0 ? opts.flowSteps : [{ log: "no steps executed" }],
  };
  const keep = options.keep === true;
  const tempPath = keep ? writeTempFlow(flow).path : "";
  return {
    ok: exitCode === 0,
    exitCode,
    steps: opts.steps,
    warnings: opts.warnings,
    ...(opts.errors.length > 0 ? { errors: opts.errors } : {}),
    flow,
    tempPath,
    kept: keep,
    ...(options.until === undefined ? {} : { done: false }),
  };
}

/** Public MCP shape: no temp/flow plumbing. */
export function doPublic(result: DoResult): {
  ok: boolean;
  steps: DoStepResult[];
  warnings: string[];
  errors?: string[];
  code?: string;
  step?: number | string;
  exitCode: number;
  candidates?: CandidateView[];
  observed?: Observed;
  done?: boolean;
} {
  return {
    ok: result.ok,
    steps: result.steps,
    warnings: result.warnings,
    ...(result.errors ? { errors: result.errors } : {}),
    ...(result.code === undefined ? {} : { code: result.code }),
    ...(result.step === undefined ? {} : { step: result.step }),
    exitCode: result.exitCode,
    ...(result.candidates === undefined ? {} : { candidates: result.candidates }),
    ...(result.observed === undefined ? {} : { observed: result.observed }),
    ...(result.done === undefined ? {} : { done: result.done }),
  };
}

export function summarizeDo(result: DoResult): string {
  const lines: string[] = [];
  lines.push(`${result.ok ? "ok" : "failed"} (exit ${result.exitCode}), ${result.steps.length} step(s)`);
  for (const [index, step] of result.steps.entries()) {
    const target = step.target === undefined ? "" : ` ${JSON.stringify(step.target)}`;
    lines.push(
      `step ${index + 1} ${step.action}${target}: ok=${step.ok} verified=${step.verified} (${step.ms}ms)`,
    );
    for (const warning of step.warnings ?? []) lines.push(`  warning: ${warning}`);
  }
  for (const warning of result.warnings) lines.push(`warning: ${warning}`);
  for (const error of result.errors ?? []) lines.push(`error: ${error}`);
  if (result.kept) lines.push(`flow: ${result.tempPath} (kept)`);
  return lines.join("\n");
}

export async function runDo(client: BridgeClient, options: DoOptions): Promise<DoResult> {
  const segments = options.steps !== undefined ? parseSpec(options.steps) : parseGoal(options.goal ?? "");
  const goal = options.goal ?? segments.map((segment) => segment.action).join("; ");
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new UsageError("timeoutMs must be positive");
  const maxScroll = options.maxScroll ?? DEFAULT_MAX_SCROLL;
  if (!Number.isInteger(maxScroll) || maxScroll < 0) throw new UsageError("maxScroll must be a non-negative integer");
  const maxActions = options.maxActions ?? DEFAULT_MAX_ACTIONS;
  if (!Number.isInteger(maxActions) || maxActions < 0) throw new UsageError("maxActions must be a non-negative integer");
  const maxRecover = options.maxRecover ?? 2;
  if (!Number.isInteger(maxRecover) || maxRecover < 0) throw new UsageError("maxRecover must be a non-negative integer");
  const maxBack = options.maxBack ?? 2;
  if (!Number.isInteger(maxBack) || maxBack < 0) throw new UsageError("maxBack must be a non-negative integer");
  const until = options.until;
  if (until !== undefined) validateUntil(until);
  const maxAttempts = options.maxAttempts ?? 1;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) throw new UsageError("maxAttempts must be an integer >= 1");
  const guards = validateGuards(options.guards, (message) => new UsageError(message), assertSelectorShape);
  const deadline = Date.now() + timeoutMs;
  const dryRun = options.dryRun === true;
  const within = options.within && options.within.length > 0 ? options.within : undefined;
  const journal = new Journal(options.journal);

  const steps: DoStepResult[] = [];
  const warnings: string[] = [];
  const graphEnabled = !dryRun && options.graph !== false && process.env.AX_GRAPH !== "0";
  const recorder: GraphRecorder | null = graphEnabled
    ? createGraphRecorder(client, {
        enabled: true,
        dir: options.graphDir,
        persistLabels: options.persistLabels,
        deadline,
        onWarn: (message) => warnings.push(message),
      })
    : null;
  /** Serialized best-effort graph writes; never awaited on the action hot path. */
  let graphQueue: Promise<void> = Promise.resolve();
  const enqueueGraph = (work: () => Promise<unknown>): void => {
    graphQueue = graphQueue.then(work).then(
      () => undefined,
      (err) => {
        warnings.push(err instanceof Error ? err.message : String(err));
      },
    );
  };
  const recordScreen = (tree: TreeInfo): void => {
    if (recorder === null) return;
    enqueueGraph(() => {
      if (Date.now() >= deadline) return Promise.resolve();
      return recorder.recordScreen(tree);
    });
  };
  const recordTransition = (
    beforeTree: TreeInfo,
    afterTree: TreeInfo,
    step: Parameters<GraphRecorder["recordTransition"]>[2],
  ): void => {
    if (recorder === null) return;
    enqueueGraph(() => {
      if (Date.now() >= deadline) return Promise.resolve();
      return recorder.recordTransition(beforeTree, afterTree, step);
    });
  };
  const failureWarnings: string[] = [];
  /** A throwing beforeAct hook must reach the caller, not the retry ladder. */
  let hookFailure: unknown = null;
  const aliases = options.aliases;
  if (aliases !== undefined) {
    for (const segment of segments) {
      const target = segment.target?.trim();
      if (target === undefined) continue;
      const mapped = aliases[target];
      if (mapped === undefined || mapped === target) continue;
      segment.target = mapped;
      warnings.push(`alias ${JSON.stringify(target)} -> ${JSON.stringify(mapped)}`);
    }
  }
  const errors: string[] = [];
  const flowSteps: FlowStep[] = [];
  const completedSegments: DoSegment[] = [];
  type FailedRun = { steps: DoStepResult[]; flow: FlowStep[]; warnings: string[] };
  let lastFailed: FailedRun | null = null;
  let originPkg = "";
  const budgetState = { scrolls: 0, backs: 0, relaunches: 0, grants: [] as PermissionGrant[] };
  let grantCursor = 0;
  /** Surfaces every permission grant once, as a `permission:` warning. */
  const recordGrants = (step?: DoStepResult): void => {
    while (grantCursor < budgetState.grants.length) {
      const grant = budgetState.grants[grantCursor++];
      const warning = `permission: granted ${grant.pkg} ${JSON.stringify(grant.label)}`;
      warnings.push(warning);
      if (step !== undefined) step.warnings = [...(step.warnings ?? []), warning];
    }
  };
  let actions = 0;
  const countAction = (): number => {
    if (actions >= maxActions) throw new DoAbort(1, `max-actions ${maxActions} reached`, "budget");
    actions++;
    return actions;
  };
  const scrollAction = (): void => {
    countAction();
  };

  /** Dismiss attempts allowed per launch, reset for each launch call. */
  let launchDismissals = 0;
  /** Handles a foreign window seen while a launch binds: grant or safely dismiss. */
  const launchOnWait =
    options.allowPermissions === true || options.explore !== false
      ? async (tree: TreeInfo): Promise<boolean> => {
          const permission = permissionTarget(tree);
          if (permission !== null) {
            if (options.allowPermissions !== true) return false;
            countAction();
            try {
              budgetState.grants.push(await grantPermission(client, tree, permission));
              return true;
            } catch (err) {
              if (!(err instanceof OpError) || err.code === "landed_other_pkg") throw err;
              return false;
            }
          }
          // Permission packages stay fail-closed; dismiss only when exploring
          // and within the per-launch recovery budget.
          if (
            options.explore === false ||
            options.allowDismiss === false ||
            isPermissionPackage(tree.pkg) ||
            launchDismissals >= maxRecover
          ) {
            return false;
          }
          try {
            // Budget is spent only when an allowlisted dialog actually matches,
            // so ordinary foreground transitions cost nothing.
            return await dismissDialog(client, tree, () => {
              countAction();
              launchDismissals++;
            });
          } catch (err) {
            if (!(err instanceof OpError) || err.code === "landed_other_pkg") throw err;
            return false;
          }
        }
      : undefined;

  const launchWithWait = async (pkg: string, timeoutMs: number) => {
    launchDismissals = 0;
    const launched = await launchApp(client, pkg, {
      timeoutMs,
      ...(launchOnWait === undefined ? {} : { onWait: launchOnWait }),
    });
    recordGrants();
    return launched;
  };

  const callBeforeAct = (info: Parameters<NonNullable<DoOptions["beforeAct"]>>[0]): void => {
    if (options.beforeAct === undefined) return;
    try {
      options.beforeAct(info);
    } catch (err) {
      // Sentinel code "aborted": the recovery ladder rethrows it at once.
      hookFailure = err;
      throw new DoAbort(1, "beforeAct hook failed", "aborted");
    }
  };

  const truncate = (mark: { steps: number; flow: number; warnings: number }): void => {
    steps.length = mark.steps;
    flowSteps.length = mark.flow;
    warnings.length = mark.warnings;
  };
  const mark = (): { steps: number; flow: number; warnings: number } => ({
    steps: steps.length,
    flow: flowSteps.length,
    warnings: warnings.length,
  });

  const hud = options.hud === true
    ? new HudSession(client, { lock: options.lock === true, signals: options.hudSignals === true })
    : null;
  const guardAbort = async (): Promise<void> => {
    if (hud !== null && (hud.isAborted() || (await hud.check()))) {
      throw new DoAbort(1, "aborted by user", "aborted");
    }
  };
  const checkAborted = (): void => {
    if (hud !== null && hud.isAborted()) {
      throw new DoAbort(1, "aborted by user", "aborted");
    }
  };

  try {
    if (dryRun) {
      if (options.app !== undefined) {
        flowSteps.push({ launch: { app: options.app } });
        warnings.push(`dry-run: launch of ${JSON.stringify(options.app)} not executed`);
      }
      let tree: TreeInfo | null = null;
      for (const [index, segment] of segments.entries()) {
        const started = Date.now();
        const target = targetLabel(segment);
        const stepWarnings: string[] = [];
        switch (segment.action) {
          case "open": {
            if (!segment.app) throw new UsageError(`segment ${index + 1}: open needs an app`);
            const pkg = await resolveAppPkg(client, segment.app);
            tree = tree ?? (await dumpTree(client));
            stepWarnings.push(`dry-run: launch not executed; current foreground is ${tree.pkg}`);
            flowSteps.push({ launch: { app: pkg } });
            steps.push({ action: "open", target: pkg, ok: true, ms: Date.now() - started, verified: false, warnings: stepWarnings });
            break;
          }
          case "sleep": {
            const ms = segment.ms ?? 0;
            flowSteps.push({ sleep: ms });
            steps.push({ action: "sleep", target: `${ms}ms`, ok: true, ms: Date.now() - started, verified: true, warnings: stepWarnings });
            break;
          }
          case "swipe": {
            if (!segment.direction) throw new UsageError(`segment ${index + 1}: swipe needs a direction`);
            tree = tree ?? (await dumpTree(client));
            if (within !== undefined) assertScope(tree, within);
            const points = swipePoints(scrollBounds(tree, within), segment.direction, 4, 1);
            flowSteps.push({ swipe: { ...points, ms: 300 } });
            steps.push({ action: "swipe", target, ok: true, ms: Date.now() - started, verified: false, warnings: stepWarnings });
            break;
          }
          default: {
            if (segment.action === "type" && segment.target === undefined) {
              tree = tree ?? (await dumpTree(client));
              const selector: Selector = focusedEditableSelector(tree) ?? [];
              if (selector.length === 0) {
                stepWarnings.push(
                  "dry-run: no focused editable field; type step not planned (focused input may be a password)",
                );
              } else {
                flowSteps.push({ type: { sel: selector, text: segment.text ?? "" } });
              }
              steps.push({
                action: "type",
                target: "",
                ok: true,
                ms: Date.now() - started,
                verified: false,
                selector,
                warnings: stepWarnings,
              });
              break;
            }
            const query = segment.target;
            if (!query) throw new UsageError(`segment ${index + 1}: ${segment.action} needs a target`);
            tree = tree ?? (await dumpTree(client));
            if (within !== undefined) assertScope(tree, within);
            const currentTree = tree;
            const analysis = analyzeTree(currentTree, { query, hints: false });
            const action = segment.action === "long" ? "long" : segment.action;
            const attempt = analysis.matches
              .map((match) => actionable(currentTree, match, action))
              .find((entry) => entry !== null);
            const selector = attempt?.selector ?? [{ textContains: query }];
            if (attempt) {
              stepWarnings.push(...attempt.warnings);
              if (analysis.matches.length > 1) {
                stepWarnings.push(`${analysis.matches.length} matches; first in reading order used`);
              }
            } else {
              stepWarnings.push(`target not found in the current tree; execution would scroll up to ${maxScroll} time(s)`);
            }
            if (segment.action === "wait") {
              flowSteps.push({ waitFor: { sel: selector, timeoutMs: WAIT_TIMEOUT_MS } });
            } else {
              flowSteps.push({ waitFor: { sel: selector, timeoutMs: WAIT_TIMEOUT_MS } });
              flowSteps.push(
                segment.action === "type"
                  ? { type: { sel: selector, text: segment.text ?? "" } }
                  : { click: { sel: selector, ...(segment.action === "long" ? { long: true } : {}) } },
              );
            }
            steps.push({
              action: segment.action,
              target: query,
              ok: true,
              ms: Date.now() - started,
              verified: false,
              selector,
              warnings: stepWarnings,
            });
            break;
          }
        }
      }
      return makeResult({ steps, warnings, errors, flowSteps, goal }, options, 0);
    }

    // A satisfied goal must not launch anything, so check before `options.app`.
    if (until !== undefined) {
      const tree = await dumpTree(client);
      if (untilMatches(tree, until)) {
        const result = makeResult({ steps, warnings, errors, flowSteps, goal }, options, 0);
        result.done = true;
        return result;
      }
    }

    // A lock read is only needed when the caller asked to run locked; an
    // explicit locked device still surfaces through gesture/coordinate errors.
    let locked = false;
    if (options.lock === true) {
      try {
        locked = (await inputLock(client)).locked;
      } catch {
        locked = false;
      }
    }

    let appPkg = "";
    if (options.app !== undefined) {
      appPkg = await resolveAppPkg(client, options.app);
      countAction();
      const launched = await launchWithWait(appPkg, Math.min(10000, Math.max(1, deadline - Date.now())));
      const tree = launched.tree ?? (await dumpTree(client));
      const verified = tree.pkg === appPkg;
      steps.push({
        action: "open",
        target: appPkg,
        ok: verified,
        ms: 0,
        verified,
        warnings: [],
      });
      flowSteps.push({ launch: { app: appPkg } });
      completedSegments.push({ action: "open", app: appPkg });
      if (!verified) {
        throw new DoAbort(1, `open ${JSON.stringify(options.app)} landed on ${tree.pkg}`, "landed_other_pkg");
      }
      originPkg = appPkg;
      recordScreen(tree);
    }

    if (hud !== null) {
      await hud.start(appPkg === "" ? "auto" : `app: ${appPkg}`);
    }
    const graphNavigate = async (
      currentTree: TreeInfo,
      query: string,
    ): Promise<{ tree: TreeInfo; flowSteps: FlowStep[] } | null> => {
      if (recorder === null || currentTree.pkg === "") return null;
      const graph = await recorder.peekGraph(currentTree.pkg);
      if (graph === undefined || graph.screens.length === 0) return null;
      const persistLabels = options.persistLabels === true;
      const candidateIds = [graphScreenIdOf(currentTree, persistLabels), graphScreenIdOf(currentTree, false)];
      const fromId = candidateIds.find((id) => graph.screens.some((screen) => screen.id === id));
      if (fromId === undefined) return null;
      const hits = findInGraph(graph, query);
      if (hits.length === 0) return null;
      let path: GraphPathStep[] | null = null;
      for (const hit of hits) {
        if (hit.screenId === fromId) continue;
        const candidate = shortestPath(graph, fromId, hit.screenId, { maxSteps: 3 });
        if (candidate !== null && candidate.length > 0 && candidate.every((step) => step.action.kind === "click")) {
          path = candidate;
          break;
        }
      }
      if (path === null) return null;
      let cursor = currentTree;
      const steps: FlowStep[] = [];
      for (const step of path) {
        if (step.action.kind !== "click" || Date.now() >= deadline) return null;
        const matches = findByGid(cursor, step.action.gid);
        if (matches.length !== 1 || !matches[0]!.enabled) return null;
        const node = matches[0]!;
        const label = `${node.text ?? ""} ${node.desc ?? ""}`.trim();
        if (label !== "" && DESTRUCTIVE_WORDS.test(label)) return null;
        const selector: Selector =
          node.id !== ""
            ? [{ id: node.id }]
            : node.desc !== ""
              ? [{ desc: node.desc }]
              : node.text !== ""
                ? [{ text: node.text }]
                : [{ cls: node.cls, boundsInside: node.bounds }];
        if (options.beforeAct !== undefined) {
          callBeforeAct({ action: "click", target: label || node.gid, selector, node });
        }
        countAction();
        const beforeSnap = snapshot(cursor);
        await clickNode(client, node, false, deadline);
        const outcome = await pollForChange(client, beforeSnap, selector, true, deadline, checkAborted);
        if (!outcome.changed) return null;
        steps.push({ click: { sel: selector } });
        recordTransition(cursor, outcome.tree, {
          action: "click",
          selector,
          target: label || node.gid,
          gid: node.gid,
        });
        warnings.push(`graph detour: clicked ${JSON.stringify(label || node.gid)}`);
        cursor = outcome.tree;
      }
      return { tree: cursor, flowSteps: steps };
    };

    const executeSegment = async (segment: DoSegment, index: number): Promise<void> => {
      if (Date.now() >= deadline) throw new DoAbort(4, `timeout before segment ${index + 1}`, "timeout");
      const started = Date.now();
      const target = targetLabel(segment);
      const stepWarnings: string[] = [];
      const locateOptions = {
        maxScroll,
        deadline,
        scrollAction,
        locked,
        ...(within === undefined ? {} : { within }),
        strict: options.strict !== false,
        first: options.first === true,
        ...(options.sid === undefined ? {} : { sid: options.sid }),
        ...(options.node === undefined ? {} : { node: options.node }),
        explore: options.explore !== false,
        graphNavigate,
        onTransition: recordTransition,
        beforeAct: callBeforeAct,
        aborted: checkAborted,
        warn: (message: string) => {
          failureWarnings.push(message);
          warnings.push(message);
        },
      };
      switch (segment.action) {
        case "open": {
          if (!segment.app) throw new UsageError(`segment ${index + 1}: open needs an app`);
          countAction();
          const pkg = await resolveAppPkg(client, segment.app);
          const launched = await launchWithWait(pkg, Math.min(10000, Math.max(1, deadline - Date.now())));
          const tree = launched.tree ?? (await dumpTree(client));
          const verified = tree.pkg === pkg;
          flowSteps.push({ launch: { app: pkg } });
          steps.push({ action: "open", target: pkg, ok: verified, ms: Date.now() - started, verified, warnings: stepWarnings });
          if (!verified) {
            throw new DoAbort(1, `open ${JSON.stringify(segment.app)} landed on ${tree.pkg}`, "landed_other_pkg");
          }
          originPkg = pkg;
          recordScreen(tree);
          break;
        }
        case "sleep": {
          const ms = segment.ms ?? 0;
          const remaining = Math.max(0, deadline - Date.now());
          if (ms > remaining) throw new DoAbort(4, `timeout during ${ms}ms wait`, "timeout");
          await sleep(ms);
          flowSteps.push({ sleep: ms });
          steps.push({ action: "sleep", target: `${ms}ms`, ok: true, ms: Date.now() - started, verified: true, warnings: stepWarnings });
          break;
        }
        case "click":
        case "long": {
          const query = segment.target;
          if (!query) throw new UsageError(`segment ${index + 1}: ${segment.action} needs a target`);
          const scopeTree = within === undefined ? undefined : await dumpTree(client);
          if (scopeTree !== undefined) assertScope(scopeTree, within);
          const located = await locate(client, query, segment.action, {
            ...locateOptions,
            ...(scopeTree === undefined ? {} : { initialTree: scopeTree }),
          });
          stepWarnings.push(...located.warnings);
          if (located.flowSteps !== undefined) flowSteps.push(...located.flowSteps);
          const primary = located.attempts[0];
          if (!primary) throw new DoAbort(1, `not found: ${JSON.stringify(query)}`);
          // Fall back to other matches only in --first mode; otherwise keep
          // alternatives that target the primary node itself.
          const others = located.attempts
            .slice(1)
            .filter(
              (attempt) =>
                options.first === true ||
                (attempt.target !== undefined &&
                  primary.target !== undefined &&
                  attempt.target.key === primary.target.key),
            );
          const alternatives = alternativeSelectors(
            located.tree,
            primary,
            others,
            segment.action === "long" ? "long" : "click",
          );
          const choices: { selector: Selector; target: UiNode | undefined }[] = [
            { selector: primary.selector, target: primary.target },
          ];
          for (const alternative of alternatives) {
            choices.push({
              selector: alternative.selector,
              // Without --first every fallback targets the primary node, so keep
              // its GID and let the identity guard run after a screen change.
              target: alternative.sameNode || options.first !== true ? primary.target : undefined,
            });
          }
          let verified = false;
          const selector: Selector | undefined = primary.selector;
          const locateTree = located.tree;
          let carriedTree: TreeInfo | null = null;
          for (const [attemptIndex, choice] of choices.entries()) {
            if (Date.now() >= deadline) throw new DoAbort(4, `timeout during click ${JSON.stringify(query)}`, "timeout");
            const currentTree: TreeInfo = carriedTree ?? (await dumpTree(client));
            carriedTree = null;
            // Revalidate every choice against the screen in front of us:
            // unscoped matches first, then scope, uniqueness, and promotion.
            const matches = AxSelect.find(currentTree.root, choice.selector).filter(
              (entry) => within === undefined || nodeInScope(currentTree, entry.node, within),
            );
            const usable = matches.length === 1 || (matches.length > 1 && options.first === true);
            if (!usable) {
              stepWarnings.push(
                `attempt ${attemptIndex + 1} skipped: selector matched ${matches.length} ${
                  matches.length === 1 ? "node" : "nodes"
                } in scope`,
              );
              carriedTree = currentTree;
              continue;
            }
            const entry = matches[0];
            const liveTarget =
              entry === undefined
                ? null
                : clickableTarget(currentTree, entry, segment.action === "long" ? "long" : "click", within);
            if (liveTarget === null) {
              stepWarnings.push(`attempt ${attemptIndex + 1} skipped: no enabled clickable target`);
              carriedTree = currentTree;
              continue;
            }
            if (
              options.first !== true &&
              choice.target?.gid !== undefined &&
              choice.target.gid !== "" &&
              currentTree.hash !== locateTree.hash &&
              liveTarget.gid !== choice.target.gid
            ) {
              stepWarnings.push(`attempt ${attemptIndex + 1} skipped: the screen moved to a different node`);
              carriedTree = currentTree;
              continue;
            }
            countAction();
            const before = snapshot(currentTree);
            const beforePresent = AxSelect.first(currentTree.root, choice.selector) !== null;
            if (originPkg === "" && currentTree.pkg !== "") originPkg = currentTree.pkg;
            const autoVisual =
              options.visual === undefined &&
              segment.action === "click" &&
              options.explore !== false &&
              !locked &&
              isVisualFallbackCandidate(liveTarget);
            const visualCrop =
              options.visual === true || autoVisual ? visualCropFor(liveTarget, currentTree) : undefined;
            const beforeShot = visualCrop ? await screenshot(client, { crop: visualCrop }).catch(() => null) : null;
            if (options.beforeAct !== undefined) {
              callBeforeAct({
                action: segment.action,
                target: query,
                ...(choice.selector.length === 0 ? {} : { selector: choice.selector }),
                node: liveTarget,
              });
            }
            try {
              await clickNode(client, liveTarget, segment.action === "long", deadline);
            } catch (err) {
              if (!(err instanceof OpError)) throw err;
              stepWarnings.push(`attempt ${attemptIndex + 1} failed: ${err.message}`);
              flowSteps.push({ click: { sel: choice.selector, ...(segment.action === "long" ? { long: true } : {}) } });
              continue;
            }
            const outcome = await pollForChange(client, before, choice.selector, beforePresent, deadline, checkAborted);
            verified = outcome.changed;
            if (!verified && beforeShot !== null && beforeShot.png.length > 0 && visualCrop !== undefined) {
              await idle(client, { timeoutMs: 250, quietMs: 80 }).catch(() => {});
              const afterShot = await screenshot(client, { crop: visualCrop }).catch(() => null);
              if (afterShot !== null && afterShot.png.length > 0 && afterShot.png !== beforeShot.png) {
                verified = true;
                stepWarnings.push(
                  autoVisual ? "verified by visual bounds diff (auto fallback)" : "verified by visual bounds diff",
                );
              }
            }
            flowSteps.push({ click: { sel: choice.selector, ...(segment.action === "long" ? { long: true } : {}) } });
            if (verified) {
              recordTransition(currentTree, outcome.tree, {
                action: segment.action,
                selector: choice.selector,
                target: query,
                gid: liveTarget.gid,
              });
              break;
            }
            stepWarnings.push(`attempt ${attemptIndex + 1} did not change the screen`);
            carriedTree = outcome.tree;
          }
          steps.push({
            action: segment.action,
            target: query,
            ok: verified,
            ms: Date.now() - started,
            verified,
            ...(selector ? { selector } : {}),
            warnings: stepWarnings,
          });
          if (!verified) throw new DoAbort(1, `unverified: ${segment.action} ${JSON.stringify(query)}`, "unverified");
          break;
        }
        case "type": {
          const query = segment.target;
          const text = segment.text ?? "";
          const choices: { selector: Selector; target: UiNode | undefined }[] = [];
          if (query === undefined) {
            choices.push({ selector: [], target: undefined });
          } else {
            const scopeTree = within === undefined ? undefined : await dumpTree(client);
            if (scopeTree !== undefined) assertScope(scopeTree, within);
            const located = await locate(client, query, "type", {
              ...locateOptions,
              ...(scopeTree === undefined ? {} : { initialTree: scopeTree }),
            });
            stepWarnings.push(...located.warnings);
            if (located.flowSteps !== undefined) flowSteps.push(...located.flowSteps);
            const primary = located.attempts[0];
            if (!primary) throw new DoAbort(1, `not found: ${JSON.stringify(query)}`);
            choices.push({ selector: primary.selector, target: primary.target });
            const alternatives = alternativeSelectors(located.tree, primary, located.attempts.slice(1), "type");
            for (const alternative of alternatives) {
              if (AxSelect.find(located.tree.root, alternative.selector, { limit: 2 }).length === 1) {
                choices.push({ selector: alternative.selector, target: undefined });
              }
            }
          }
          let verified = false;
          const selector: Selector | undefined = choices[0]?.selector;
          let carriedTree: TreeInfo | null = null;
          for (const [attemptIndex, choice] of choices.entries()) {
            if (Date.now() >= deadline) throw new DoAbort(4, `timeout during type ${JSON.stringify(text)}`, "timeout");
            countAction();
            const beforeTree = carriedTree ?? (await dumpTree(client));
            carriedTree = null;
            const previousNode =
              choice.target !== undefined
                ? findByKey(beforeTree.root, choice.target.key)
                : choice.selector.length === 0
                  ? findFocusedEditable(beforeTree.root)
                  : AxSelect.find(beforeTree.root, choice.selector, { limit: 1 })[0]?.node ?? null;
            const previous = previousNode?.text ?? "";
            recorder?.noteInput(text);
            try {
              if (choice.target) {
                await typeText(client, {
                  key: choice.target.key,
                  text,
                  clear: true,
                  timeoutMs: Math.min(5000, Math.max(1, deadline - Date.now())),
                });
              } else {
                await typeText(client, {
                  selector: choice.selector,
                  text,
                  clear: true,
                  timeoutMs: Math.min(5000, Math.max(1, deadline - Date.now())),
                });
              }
            } catch (err) {
              if (!(err instanceof OpError)) throw err;
              stepWarnings.push(`attempt ${attemptIndex + 1} failed: ${err.message}`);
              flowSteps.push({ type: { sel: choice.selector, text, clear: true } });
              continue;
            }
            const tree = await dumpTree(client);
            const focused = choice.selector.length === 0 ? findFocusedEditable(tree.root) : null;
            const chosen = choice.target === undefined ? null : findByKey(tree.root, choice.target.key);
            const entries = chosen
              ? [{ node: chosen }]
              : focused
                ? [{ node: focused }]
                : AxSelect.find(tree.root, choice.selector, { limit: 1 });
            const check = verifyTyped(previous, entries[0]?.node.text ?? "", text);
            verified = check.verified;
            if (check.warning) stepWarnings.push(check.warning);
            flowSteps.push({ type: { sel: choice.selector, text, clear: true } });
            if (verified) {
              const typeGid = choice.target?.gid ?? previousNode?.gid;
              recordTransition(beforeTree, tree, {
                action: "type",
                ...(typeGid === undefined || typeGid === "" ? {} : { gid: typeGid }),
              });
              break;
            }
            stepWarnings.push(`attempt ${attemptIndex + 1} did not set the expected text`);
            carriedTree = tree;
          }
          steps.push({
            action: "type",
            target: query ?? "",
            ok: verified,
            ms: Date.now() - started,
            verified,
            ...(selector ? { selector } : {}),
            warnings: stepWarnings,
          });
          if (!verified) throw new DoAbort(1, `unverified: text not set in ${JSON.stringify(query ?? "focused field")}`, "unverified");
          break;
        }
        case "wait": {
          const query = segment.target;
          if (!query) throw new UsageError(`segment ${index + 1}: wait needs a target`);
          const tree = await dumpTree(client);
          const analysis = analyzeTree(tree, { query, hints: false });
          const resolved = resolveCandidates(tree, {
            query,
            action: "wait",
            ...(within === undefined ? {} : { within }),
            strict: options.strict !== false,
            first: options.first === true,
            analysis,
          });
          if (resolved.scopeMissing) {
            throw new DoAbort(1, `within selector matched nothing: ${JSON.stringify(within ?? [])}`, "scope_not_found");
          }
          if (resolved.ambiguous && options.first !== true) {
            throw new AmbiguousError(candidateViews(resolved.candidates, 3, tree), resolved.observed);
          }
          const primary = resolved.candidate
            ? { selector: resolved.candidate.selector, warnings: [] as string[] }
            : null;
          if (within !== undefined && primary === null) {
            throw new DoAbort(4, `timeout: ${JSON.stringify(query)} is not inside the --within scope`, "timeout");
          }
          const selector = primary?.selector ?? [
            { textContains: query },
            { descContains: query },
            { idContains: query },
            { clsContains: query },
          ];
          if (primary) stepWarnings.push(...primary.warnings);
          else stepWarnings.push("no current match; waiting on a broad word selector without scrolling");
          const timeout = Math.min(WAIT_TIMEOUT_MS, Math.max(1, deadline - Date.now()));
          const result = await waitForSelector(client, selector, { timeoutMs: timeout, checkAbort: checkAborted });
          flowSteps.push({ waitFor: { sel: selector, timeoutMs: timeout } });
          steps.push({
            action: "wait",
            target: query,
            ok: result.found,
            ms: Date.now() - started,
            verified: result.found,
            selector,
            warnings: stepWarnings,
          });
          if (!result.found) throw new DoAbort(4, `timeout: waiting for ${JSON.stringify(query)}`, "timeout");
          break;
        }
        case "swipe": {
          if (!segment.direction) throw new UsageError(`segment ${index + 1}: swipe needs a direction`);
          const scopeTree = within === undefined ? undefined : await dumpTree(client);
          if (scopeTree !== undefined) assertScope(scopeTree, within);
          const scrollGoal = segment.target?.startsWith("scroll ") === true;
          if (locked && !scrollGoal) {
            throw new DoAbort(1, "gestures are unavailable while input is locked; disable the lock with --no-lock", "locked");
          }
          countAction();
          const tree = scopeTree ?? (await dumpTree(client));
          if (locked) {
            const scrollable = scrollableWithin(tree, within);
            if (!scrollable) throw new DoAbort(1, "no scrollable container");
            const forward = segment.direction === "up";
            const before = snapshot(tree);
            try {
              await scroll(client, scrollable, forward ? "forward" : "backward");
            } catch (err) {
              if (err instanceof OpError) {
                throw new DoAbort(1, `node scroll failed while input is locked: ${err.message}`);
              }
              throw err;
            }
            const outcome = await pollForChange(client, before, null, false, deadline, checkAborted);
            const verified = outcome.changed;
            flowSteps.push({ log: `node scroll ${forward ? "forward" : "backward"}` });
            steps.push({
              action: "swipe",
              target,
              ok: verified,
              ms: Date.now() - started,
              verified,
              warnings: stepWarnings,
            });
            if (!verified) throw new DoAbort(1, `unverified: node scroll ${segment.target ?? ""} did not change the screen`);
            recordTransition(tree, outcome.tree, {
              action: "scroll",
              target: forward ? "forward" : "backward",
              gid: scrollable.gid,
            });
            break;
          }
          const points = swipePoints(scrollBounds(tree, within, segment.direction), segment.direction, 4, 1);
          const before = snapshot(tree);
          await swipe(client, points.x1, points.y1, points.x2, points.y2, 300);
          const outcome = await pollForChange(client, before, null, false, deadline, checkAborted);
          const verified = outcome.changed;
          flowSteps.push({ swipe: { ...points, ms: 300 } });
          steps.push({
            action: "swipe",
            target,
            ok: verified,
            ms: Date.now() - started,
            verified,
            warnings: stepWarnings,
          });
          if (!verified) throw new DoAbort(1, `unverified: swipe ${segment.direction} did not change the screen`);
          recordTransition(tree, outcome.tree, { action: "swipe", target: segment.direction });
          break;
        }
      }
    };

    const attemptStep = async (segment: DoSegment, index: number): Promise<void> => {
      await guardAbort();
      const snapshotMark = mark();
      try {
        await executeSegment(segment, index);
      } catch (err) {
        lastFailed = {
          steps: steps.slice(snapshotMark.steps),
          flow: flowSteps.slice(snapshotMark.flow),
          warnings: warnings.slice(snapshotMark.warnings),
        };
        truncate(snapshotMark);
        throw err;
      }
    };

    const replay = async (): Promise<void> => {
      if (appPkg === "") throw new DoAbort(1, "relaunch needs --app");
      await launchWithWait(appPkg, Math.min(10000, Math.max(1, deadline - Date.now())));
      const replayMark = mark();
      try {
        for (const segment of completedSegments) await attemptStep(segment, 0);
      } finally {
        truncate(replayMark);
      }
    };

    const doneResult = (): DoResult => {
      const result = makeResult({ steps, warnings, errors, flowSteps, goal }, options, 0);
      if (until !== undefined) result.done = true;
      return result;
    };
    const checkUntil = async (): Promise<boolean> => {
      if (until === undefined) return false;
      return untilMatches(await dumpTree(client), until);
    };

    /** Traps run before every segment; one tree dump per pass unless one fires. */
    const guardRunner = new GuardRunner({
      client,
      guards,
      within,
      deadline,
      cooldownMs: 5000,
      countAction,
      beforeAct: callBeforeAct,
      until: checkUntil,
      click: (node) => clickNode(client, node.node, false, deadline),
      key: async (name) => {
        await pressKey(client, name);
      },
      log: (message) => warnings.push(message),
      warn: (message) => warnings.push(message),
      fatal: (err) => !(err instanceof OpError),
    });
    const taskMode = until !== undefined || maxAttempts > 1;
    const seenStates = new Set<string>();
    let attemptMark = mark();
    let attemptCompleted = completedSegments.length;
    let finalError: unknown = null;
    for (let attemptNo = 1; ; attemptNo++) {
      // One dump serves the goal check and loop detection; a single attempt
      // without `until` needs no tree at all.
      const stateTree =
        maxAttempts > 1 || until !== undefined ? await dumpTree(client) : null;
      if (stateTree !== null) recordScreen(stateTree);
      // A satisfied goal ends the run before any action or retry.
      if (stateTree !== null && until !== undefined && untilMatches(stateTree, until)) return doneResult();
      if (attemptNo > 1) {
        truncate(attemptMark);
        completedSegments.length = attemptCompleted;
        if (hud !== null) await hud.update(`attempt ${attemptNo}/${maxAttempts}`);
      }
      attemptMark = mark();
      attemptCompleted = completedSegments.length;
      if (stateTree !== null) {
        const stateKey = `${stateTree.pkg}\u0000${snapshot(stateTree).stableSignatures}`;
        if (attemptNo > 1 && seenStates.has(stateKey)) {
          throw new DoAbort(1, `repeated screen state on attempt ${attemptNo}; aborting`, "loop_detected");
        }
        seenStates.add(stateKey);
      }

      try {
        for (const [index, segment] of segments.entries()) {
          const target = targetLabel(segment);
          if (hud !== null) {
            const label = target === undefined ? segment.action : `${segment.action} ${target}`;
            await hud.update(`step ${index + 1}/${segments.length}: ${label}`);
          }
          if (await guardRunner.run()) return doneResult();
          const outcome = await runWithRecovery({
            client,
            journal,
            step: index + 1,
            action: segment.action,
            ...(target === undefined ? {} : { target }),
            ...(target === undefined ? {} : { selector: [{ textContains: target }] }),
            ...(index === 0 && stateTree !== null ? { initialTree: stateTree } : {}),
            budgets: {
              deadline,
              maxRecover,
              maxScroll,
              maxBack,
              maxRelaunch: 1,
              allowBack: options.allowBack !== false,
              allowDismiss: options.allowDismiss !== false,
              allowPermissions: options.allowPermissions === true,
              allowRelaunch: options.app !== undefined,
              ...(originPkg === "" ? {} : { originPkg }),
              ...(within === undefined ? {} : { within }),
              countAction,
              checkAbort: checkAborted,
              state: budgetState,
            },
            attempt: () => attemptStep(segment, index),
            relaunch: replay,
            shotOnFail: options.shotOnFail === true,
          });
          const step = steps[steps.length - 1];
          recordGrants(step);
          if (step && outcome.attempts > 1) {
            step.attempts = outcome.attempts;
            step.recovered = true;
          }
          completedSegments.push(segment);
          if (await checkUntil()) return doneResult();
        }
        finalError = null;
      } catch (err) {
        if (!taskMode || !isRecoverableAttemptError(err)) throw err;
        finalError = err;
      }
      if (until === undefined && finalError === null) break;
      if (attemptNo >= maxAttempts) break;
      if (Date.now() >= deadline) throw new DoAbort(4, "timeout before retrying the task", "timeout");
    }
    if (finalError !== null) throw finalError;
    if (until !== undefined) {
      const result = makeResult({ steps, warnings, errors, flowSteps, goal }, options, 1);
      result.code = "until_not_met";
      result.done = false;
      return result;
    }
    await guardAbort();
    return makeResult({ steps, warnings, errors, flowSteps, goal }, options, 0);
  } catch (err) {
    if (hookFailure !== null) throw hookFailure;
    recordGrants();
    for (const warning of failureWarnings) {
      if (!warnings.includes(warning)) warnings.push(warning);
    }
    if (err instanceof BridgeError) throw err;
    if (err instanceof UsageError) throw err;
    // Confirmation and user abort must reach the caller; never become a result.
    if (err instanceof OpError && (err.code === "confirmation_required" || err.code === "aborted")) throw err;
    if (err instanceof AmbiguousError) {
      errors.push(err.message);
      const result = makeResult({ steps, warnings, errors, flowSteps, goal }, options, 1);
      result.code = "ambiguous";
      result.candidates = err.candidates;
      result.observed = err.observed;
      return result;
    }
    if (err instanceof ExhaustedError) {
      errors.push(err.message);
      // Assigned inside attemptStep(), which TS cannot track through the closure.
      const failed = lastFailed as FailedRun | null;
      if (failed) {
        steps.push(...failed.steps);
        flowSteps.push(...failed.flow);
        warnings.push(...failed.warnings);
      }
      const result = makeResult({ steps, warnings, errors, flowSteps, goal }, options, 1);
      result.code = "exhausted";
      result.step = err.step;
      result.observed = err.observed;
      result.attempts = err.attempts;
      return result;
    }
    if (err instanceof RecoveryTimeoutError) {
      errors.push(err.message);
      const result = makeResult({ steps, warnings, errors, flowSteps, goal }, options, 4);
      result.code = "timeout";
      return result;
    }
    if (err instanceof DoAbort) {
      errors.push(err.message);
      const result = makeResult({ steps, warnings, errors, flowSteps, goal }, options, err.exitCode);
      if (err.code !== undefined) result.code = err.code;
      if (err.candidates !== undefined) result.candidates = err.candidates;
      if (err.observed !== undefined) result.observed = err.observed;
      if (err.attempts !== undefined) result.attempts = err.attempts;
      return result;
    }
    if (err instanceof OpError) {
      errors.push(`${err.code}: ${err.message}`);
      const result = makeResult({ steps, warnings, errors, flowSteps, goal }, options, err.code === "timeout" ? 4 : 1);
      result.code = err.code;
      return result;
    }
    throw err;
  } finally {
    const remaining = deadline - Date.now();
    if (remaining > 0 && recorder !== null) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          graphQueue
            .then(() => {
              if (Date.now() >= deadline) return true;
              return recorder.flush();
            })
            .then(
              () => undefined,
              (err) => {
                warnings.push(err instanceof Error ? err.message : String(err));
              },
            ),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, remaining);
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }
    await hud?.end();
  }
}
