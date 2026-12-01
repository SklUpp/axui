// Deterministic goal executor: full-tree analysis, bounded scrolling, selector
// preference, one alternate retry, and verification after every action.
// The same engine serves the CLI string grammar and the MCP structured spec.
import { setTimeout as sleep } from "node:timers/promises";
import type { BridgeClient } from "./client.ts";
import { BridgeError } from "./client.ts";
import { UsageError } from "./args.ts";
import {
  OpError,
  appsFromValue,
  checkResult,
  clickSelector,
  dumpTree,
  inputLock,
  launchApp,
  scroll,
  swipe,
  typeText,
  waitForSelector,
} from "./ops.ts";
import { AxSelect } from "./select.ts";
import {
  analyzeTree,
  resolveTarget,
  writeTempFlow,
  type MatchInfo,
} from "./analyze.ts";
import type { Bounds, Flow, FlowStep, Selector, TreeInfo, UiNode } from "./types.ts";

export type DoAction = "open" | "click" | "long" | "type" | "wait" | "swipe";
export type SwipeDirection = "up" | "down" | "left" | "right";

export interface DoSegment {
  action: DoAction;
  app?: string;
  target?: string;
  text?: string;
  direction?: SwipeDirection;
}

export interface DoOptions {
  goal?: string;
  steps?: unknown;
  dryRun?: boolean;
  timeoutMs?: number;
  maxScroll?: number;
  maxActions?: number;
  keep?: boolean;
  lock?: boolean;
}

export interface DoStepResult {
  action: DoAction;
  target?: string;
  ok: boolean;
  ms: number;
  verified: boolean;
  selector?: Selector;
  warnings?: string[];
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
}

const DIRECTIONS: readonly SwipeDirection[] = ["up", "down", "left", "right"];
const PACKAGE_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/;
const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_MAX_SCROLL = 5;
const DEFAULT_MAX_ACTIONS = 25;
const WAIT_TIMEOUT_MS = 10000;

class DoAbort extends Error {
  constructor(
    readonly exitCode: number,
    message: string,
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

function swipePoints(bounds: Bounds, direction: SwipeDirection): { x1: number; y1: number; x2: number; y2: number } {
  const [l, t, r, b] = bounds;
  const cx = Math.round((l + r) / 2);
  const cy = Math.round((t + b) / 2);
  const wide = Math.max(1, Math.round((r - l) * 0.25));
  const tall = Math.max(1, Math.round((b - t) * 0.25));
  if (direction === "up") return { x1: cx, y1: cy + tall, x2: cx, y2: cy - tall };
  if (direction === "down") return { x1: cx, y1: cy - tall, x2: cx, y2: cy + tall };
  if (direction === "left") return { x1: cx + wide, y1: cy, x2: cx - wide, y2: cy };
  return { x1: cx - wide, y1: cy, x2: cx + wide, y2: cy };
}

function scrollBounds(tree: TreeInfo): Bounds {
  const scrollable = findScrollable(tree.root);
  return scrollable ? scrollable.bounds : [0, 0, tree.screen.width, tree.screen.height];
}

function sameSelector(a: Selector, b: Selector): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

interface TreeSnapshot {
  hash: string;
  pkg: string;
  signatures: string;
  count: number;
}

function collectSignatures(node: UiNode, out: string[]): void {
  out.push(`${node.sid || node.key}|${node.text}|${node.checked ? "1" : "0"}|${node.bounds.join(",")}`);
  for (const child of node.children) collectSignatures(child, out);
}

function snapshot(tree: TreeInfo): TreeSnapshot {
  const signatures: string[] = [];
  collectSignatures(tree.root, signatures);
  signatures.sort();
  return { hash: tree.hash, pkg: tree.pkg, signatures: signatures.join(","), count: signatures.length };
}

/** Hash when both trees have one; otherwise compare package, node signatures, and count. */
function treeChanged(before: TreeSnapshot, after: TreeSnapshot): boolean {
  if (before.hash !== "" && after.hash !== "") return before.hash !== after.hash;
  return before.pkg !== after.pkg || before.signatures !== after.signatures || before.count !== after.count;
}

const VERIFY_TIMEOUT_MS = 1500;
const VERIFY_INTERVAL_MS = 175;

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
): Promise<ChangeOutcome> {
  const until = Math.min(deadline, Date.now() + Math.min(VERIFY_TIMEOUT_MS, 4000));
  for (;;) {
    const tree = await dumpTree(client);
    const present = candidate === null ? false : AxSelect.first(tree.root, candidate) !== null;
    if (treeChanged(before, snapshot(tree)) || (candidate !== null && beforePresent && !present)) {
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

interface Located {
  tree: TreeInfo;
  attempts: Attempt[];
  scrolls: number;
  warnings: string[];
}

function actionable(tree: TreeInfo, match: MatchInfo, action: "click" | "long" | "type" | "wait"): Attempt | null {
  if (action === "wait") {
    if (!match.recommended) return null;
    return {
      selector: match.recommended,
      unique: match.candidates.some((entry) => entry.kind === match.recommendedKind && entry.unique),
      matchKey: match.key,
      warnings: match.warnings,
    };
  }
  const resolved = resolveTarget(tree, match.key, action);
  if (!resolved) return null;
  if (action === "type" && !resolved.node.editable) return null;
  if (action === "click" && !resolved.node.clickable) return null;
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

function buildAttempts(tree: TreeInfo, matches: MatchInfo[], action: "click" | "long" | "type" | "wait"): Attempt[] {
  const attempts: Attempt[] = [];
  for (const match of matches) {
    const attempt = actionable(tree, match, action);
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

function alternativeSelectors(
  tree: TreeInfo,
  selected: Attempt,
  others: Attempt[],
  action: "click" | "long" | "type",
): Selector[] {
  const out: Selector[] = [];
  const push = (selector: Selector, unique: boolean): void => {
    if (!unique) return;
    if (sameSelector(selector, selected.selector)) return;
    if (selector.some((group) => Object.keys(group).length === 0)) return;
    if (out.some((entry) => sameSelector(entry, selector))) return;
    out.push(selector);
  };
  const resolved = resolveTarget(tree, selected.matchKey, action);
  if (resolved) {
    for (const candidate of resolved.candidates) push(candidate.sel, candidate.unique);
  }
  for (const other of others) push(other.selector, other.unique);
  return out;
}

async function locate(
  client: BridgeClient,
  query: string,
  action: "click" | "long" | "type" | "wait",
  opts: { maxScroll: number; deadline: number; scrollAction: () => void; locked: boolean },
): Promise<Located> {
  const warnings: string[] = [];
  let scrolls = 0;
  let tree = await dumpTree(client);
  for (;;) {
    const analysis = analyzeTree(tree, { query });
    const attempts = buildAttempts(tree, analysis.matches, action);
    if (attempts.length > 0) {
      const primary = attempts[0];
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
      if (attempts.length > 1) {
        warnings.push(`alternatives: ${attempts.slice(1).map((attempt) => JSON.stringify(attempt.selector)).join(", ")}`);
      }
      return { tree, attempts, scrolls, warnings };
    }
    if (scrolls >= opts.maxScroll) {
      throw new DoAbort(
        action === "wait" ? 4 : 1,
        action === "wait"
          ? `timeout: waiting for ${JSON.stringify(query)}`
          : `not found: ${JSON.stringify(query)} after ${scrolls} scroll(s)`,
      );
    }
    const scrollable = findScrollable(tree.root);
    if (!scrollable) {
      throw new DoAbort(
        action === "wait" ? 4 : 1,
        action === "wait"
          ? `timeout: waiting for ${JSON.stringify(query)}`
          : `not found: ${JSON.stringify(query)} (no scrollable container)`,
      );
    }
    if (Date.now() >= opts.deadline) throw new DoAbort(4, `timeout while searching for ${JSON.stringify(query)}`);
    const before = snapshot(tree);
    opts.scrollAction();
    let nodeScrolled = false;
    try {
      await scroll(client, scrollable, "forward");
      nodeScrolled = true;
    } catch (err) {
      if (!(err instanceof OpError)) throw err;
      if (opts.locked) {
        throw new DoAbort(1, `node scroll failed while input is locked: ${err.message}`);
      }
    }
    if (nodeScrolled) {
      scrolls++;
      const outcome = await pollForChange(client, before, null, false, opts.deadline);
      tree = outcome.tree;
      if (outcome.changed) {
        warnings.push(`node-scrolled ${scrolls} time(s) to find ${JSON.stringify(query)}`);
        continue;
      }
      if (opts.locked) {
        throw new DoAbort(1, `node scroll did not change the screen while input is locked`);
      }
    }
    if (opts.locked) {
      throw new DoAbort(1, "gestures are unavailable while input is locked; no node scroll changed the screen");
    }
    const points = swipePoints(scrollable.bounds, "up");
    await swipe(client, points.x1, points.y1, points.x2, points.y2, 300);
    scrolls++;
    const outcome = await pollForChange(client, before, null, false, opts.deadline);
    tree = outcome.tree;
    if (!outcome.changed) {
      throw new DoAbort(1, `scroll did not change the screen while searching for ${JSON.stringify(query)}`);
    }
    warnings.push(`scrolled up ${scrolls} time(s) to find ${JSON.stringify(query)}`);
  }
}

async function resolveAppPkg(client: BridgeClient, target: string): Promise<string> {
  if (PACKAGE_RE.test(target)) return target;
  const res = await client.call("apps");
  checkResult(res);
  const apps = appsFromValue(res.value);
  const lowered = target.toLowerCase();
  const exact = apps.filter((app) => app.label.toLowerCase() === lowered);
  if (exact.length === 1 && exact[0]) return exact[0].pkg;
  if (exact.length > 1) {
    throw new UsageError(`app label ${JSON.stringify(target)} is ambiguous: ${exact.map((app) => app.pkg).join(", ")}`);
  }
  const partial = apps.filter((app) => app.label.toLowerCase().includes(lowered));
  if (partial.length === 1 && partial[0]) return partial[0].pkg;
  if (partial.length > 1) {
    throw new UsageError(`app label ${JSON.stringify(target)} is ambiguous: ${partial.map((app) => app.label).join(", ")}`);
  }
  throw new OpError("not_found", `no app label matches ${JSON.stringify(target)}`);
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
  };
}

/** Public MCP shape: no temp/flow plumbing. */
export function doPublic(result: DoResult): {
  ok: boolean;
  steps: DoStepResult[];
  warnings: string[];
  errors?: string[];
} {
  return {
    ok: result.ok,
    steps: result.steps,
    warnings: result.warnings,
    ...(result.errors ? { errors: result.errors } : {}),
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
  const deadline = Date.now() + timeoutMs;
  const dryRun = options.dryRun === true;

  const steps: DoStepResult[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];
  const flowSteps: FlowStep[] = [];
  let actions = 0;
  const countAction = (): number => {
    if (actions >= maxActions) throw new DoAbort(1, `max-actions ${maxActions} reached`);
    actions++;
    return actions;
  };
  const scrollAction = (): void => {
    countAction();
  };

  try {
    if (dryRun) {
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
            const verified = true;
            if (tree.pkg !== pkg) stepWarnings.push(`dry-run: launch not executed; current foreground is ${tree.pkg}`);
            flowSteps.push({ launch: { app: pkg } });
            steps.push({ action: "open", target: pkg, ok: verified, ms: Date.now() - started, verified, warnings: stepWarnings });
            break;
          }
          case "swipe": {
            if (!segment.direction) throw new UsageError(`segment ${index + 1}: swipe needs a direction`);
            tree = tree ?? (await dumpTree(client));
            const points = swipePoints(scrollBounds(tree), segment.direction);
            flowSteps.push({ swipe: { ...points, ms: 300 } });
            steps.push({ action: "swipe", target, ok: true, ms: Date.now() - started, verified: false, warnings: stepWarnings });
            break;
          }
          default: {
            if (segment.action === "type" && segment.target === undefined) {
              const selector: Selector = [];
              flowSteps.push({ type: { sel: selector, text: segment.text ?? "" } });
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
            const currentTree = tree;
            const analysis = analyzeTree(currentTree, { query });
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

    for (const [index, segment] of segments.entries()) {
      if (Date.now() >= deadline) throw new DoAbort(4, `timeout before segment ${index + 1}`);
      const started = Date.now();
      const target = targetLabel(segment);
      const stepWarnings: string[] = [];
      switch (segment.action) {
        case "open": {
          if (!segment.app) throw new UsageError(`segment ${index + 1}: open needs an app`);
          countAction();
          const pkg = await resolveAppPkg(client, segment.app);
          await launchApp(client, pkg, { timeoutMs: Math.min(10000, Math.max(1, deadline - Date.now())) });
          const tree = await dumpTree(client);
          const verified = tree.pkg === pkg;
          flowSteps.push({ launch: { app: pkg } });
          steps.push({ action: "open", target: pkg, ok: verified, ms: Date.now() - started, verified, warnings: stepWarnings });
          if (!verified) throw new DoAbort(1, `open ${JSON.stringify(segment.app)} landed on ${tree.pkg}`);
          break;
        }
        case "click":
        case "long": {
          const query = segment.target;
          if (!query) throw new UsageError(`segment ${index + 1}: ${segment.action} needs a target`);
          const located = await locate(client, query, segment.action, {
            maxScroll,
            deadline,
            scrollAction,
            locked,
          });
          stepWarnings.push(...located.warnings);
          const primary = located.attempts[0];
          if (!primary) throw new DoAbort(1, `not found: ${JSON.stringify(query)}`);
          const alternatives = alternativeSelectors(
            located.tree,
            primary,
            located.attempts.slice(1),
            segment.action === "long" ? "long" : "click",
          );
          const candidates = alternatives.length > 0 ? [primary.selector, alternatives[0] as Selector] : [primary.selector];
          let verified = false;
          let selector: Selector | undefined;
          for (const [attemptIndex, candidate] of candidates.entries()) {
            if (Date.now() >= deadline) throw new DoAbort(4, `timeout during click ${JSON.stringify(query)}`);
            countAction();
            selector = candidate;
            const beforeTree = await dumpTree(client);
            const before = snapshot(beforeTree);
            const beforePresent = AxSelect.first(beforeTree.root, candidate) !== null;
            try {
              await clickSelector(client, candidate, {
                long: segment.action === "long",
                timeoutMs: Math.min(4000, Math.max(1, deadline - Date.now())),
              });
            } catch (err) {
              if (!(err instanceof OpError)) throw err;
              stepWarnings.push(`attempt ${attemptIndex + 1} failed: ${err.message}`);
              flowSteps.push({ click: { sel: candidate, ...(segment.action === "long" ? { long: true } : {}) } });
              continue;
            }
            const outcome = await pollForChange(client, before, candidate, beforePresent, deadline);
            verified = outcome.changed;
            flowSteps.push({ click: { sel: candidate, ...(segment.action === "long" ? { long: true } : {}) } });
            if (verified) break;
            stepWarnings.push(`attempt ${attemptIndex + 1} did not change the screen`);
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
          if (!verified) throw new DoAbort(1, `unverified: ${segment.action} ${JSON.stringify(query)}`);
          break;
        }
        case "type": {
          const query = segment.target;
          const text = segment.text ?? "";
          let selectors: Selector[];
          if (query === undefined) {
            selectors = [[]];
          } else {
            const located = await locate(client, query, "type", { maxScroll, deadline, scrollAction, locked });
            stepWarnings.push(...located.warnings);
            const primary = located.attempts[0];
            if (!primary) throw new DoAbort(1, `not found: ${JSON.stringify(query)}`);
            const alternatives = alternativeSelectors(located.tree, primary, located.attempts.slice(1), "type");
            selectors = alternatives.length > 0 ? [primary.selector, alternatives[0] as Selector] : [primary.selector];
          }
          let verified = false;
          let selector: Selector | undefined;
          for (const [attemptIndex, candidate] of selectors.entries()) {
            if (Date.now() >= deadline) throw new DoAbort(4, `timeout during type ${JSON.stringify(text)}`);
            countAction();
            selector = candidate;
            const beforeTree = await dumpTree(client);
            const previousNode = candidate.length === 0
              ? findFocusedEditable(beforeTree.root)
              : AxSelect.find(beforeTree.root, candidate, { limit: 1 })[0]?.node ?? null;
            const previous = previousNode?.text ?? "";
            try {
              await typeText(client, {
                selector: candidate,
                text,
                clear: true,
                timeoutMs: Math.min(5000, Math.max(1, deadline - Date.now())),
              });
            } catch (err) {
              if (!(err instanceof OpError)) throw err;
              stepWarnings.push(`attempt ${attemptIndex + 1} failed: ${err.message}`);
              flowSteps.push({ type: { sel: candidate, text, clear: true } });
              continue;
            }
            const tree = await dumpTree(client);
            const focused = candidate.length === 0 ? findFocusedEditable(tree.root) : null;
            const entries = focused
              ? [{ node: focused }]
              : AxSelect.find(tree.root, candidate, { limit: 1 });
            const check = verifyTyped(previous, entries[0]?.node.text ?? "", text);
            verified = check.verified;
            if (check.warning) stepWarnings.push(check.warning);
            flowSteps.push({ type: { sel: candidate, text, clear: true } });
            if (verified) break;
            stepWarnings.push(`attempt ${attemptIndex + 1} did not set the expected text`);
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
          if (!verified) throw new DoAbort(1, `unverified: text not set in ${JSON.stringify(query ?? "focused field")}`);
          break;
        }
        case "wait": {
          const query = segment.target;
          if (!query) throw new UsageError(`segment ${index + 1}: wait needs a target`);
          const tree = await dumpTree(client);
          const analysis = analyzeTree(tree, { query });
          const primary = analysis.matches
            .map((match) => actionable(tree, match, "wait"))
            .find((entry) => entry !== null);
          const selector = primary?.selector ?? [
            { textContains: query },
            { descContains: query },
            { idContains: query },
            { clsContains: query },
          ];
          if (primary) stepWarnings.push(...primary.warnings);
          else stepWarnings.push("no current match; waiting on a broad word selector without scrolling");
          const timeout = Math.min(WAIT_TIMEOUT_MS, Math.max(1, deadline - Date.now()));
          const result = await waitForSelector(client, selector, { timeoutMs: timeout });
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
          if (!result.found) throw new DoAbort(4, `timeout: waiting for ${JSON.stringify(query)}`);
          break;
        }
        case "swipe": {
          if (!segment.direction) throw new UsageError(`segment ${index + 1}: swipe needs a direction`);
          const scrollGoal = segment.target?.startsWith("scroll ") === true;
          if (locked && !scrollGoal) {
            throw new DoAbort(1, "gestures are unavailable while input is locked");
          }
          countAction();
          const tree = await dumpTree(client);
          if (locked) {
            const scrollable = findScrollable(tree.root);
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
            const verified = (await pollForChange(client, before, null, false, deadline)).changed;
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
            break;
          }
          const points = swipePoints(scrollBounds(tree), segment.direction);
          const before = snapshot(tree);
          await swipe(client, points.x1, points.y1, points.x2, points.y2, 300);
          const verified = (await pollForChange(client, before, null, false, deadline)).changed;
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
          break;
        }
      }
    }
    return makeResult({ steps, warnings, errors, flowSteps, goal }, options, 0);
  } catch (err) {
    if (err instanceof BridgeError) throw err;
    if (err instanceof UsageError) throw err;
    if (err instanceof DoAbort) {
      errors.push(err.message);
      return makeResult({ steps, warnings, errors, flowSteps, goal }, options, err.exitCode);
    }
    if (err instanceof OpError) {
      errors.push(`${err.code}: ${err.message}`);
      return makeResult({ steps, warnings, errors, flowSteps, goal }, options, err.code === "timeout" ? 4 : 1);
    }
    throw err;
  }
}
