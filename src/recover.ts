// R1 recovery primitives shared by `auto` and `flow run`: scored target
// resolution with ambiguity reporting, the bounded recovery ladder, and the
// JSONL attempt journal. Device access stays in ops.ts; this module only
// decides what to do next.
// @ts-ignore shared/dialogs.js ships without TypeScript declarations.
import DialogsRaw from "../shared/dialogs.js";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BridgeError, type BridgeClient } from "./client.ts";
import {
  analyzeTree,
  resolveTarget,
  type AnalyzeResult,
  type MatchInfo,
  type PlanAction,
  type ResolvedTarget,
} from "./analyze.ts";
import {
  clickMatch,
  dumpTree,
  idle,
  pressKey,
  scroll,
  screenshot,
  swipe,
  swipePoints,
  windows,
} from "./ops.ts";
import { OpError } from "./ops.ts";
import { intersectClip, isBoundsVisible, roleOf } from "./screen.ts";
import { AxSelect } from "./select.ts";
import type { Bounds, Condition, Observed, Role, Selector, TreeInfo, UiNode } from "./types.ts";

export const SETTLE_TIMEOUT_MS = 750;
export const SETTLE_QUIET_MS = 100;

const KIND_SCORE = {
  id: 95,
  text: 100,
  desc: 90,
  cls: 50,
} as const;

const CONTAINS_SCORE = {
  id: 55,
  text: 70,
  desc: 60,
  cls: 40,
} as const;

export type CandidateKind = keyof typeof KIND_SCORE;

export interface ResolveOptions {
  action: "click" | "long" | "type" | "wait";
  /** Free-text query from an `auto` goal segment. */
  query?: string;
  /** Selector from a flow step. */
  selector?: Selector;
  /** Explicit node id/key wins over every scored candidate. */
  sid?: string;
  node?: string;
  /** Explicit structural id; may match several identical siblings. */
  gid?: string;
  within?: Selector | null;
  strict?: boolean;
  first?: boolean;
  /** Precomputed query analysis for this exact tree; skips the rescan. */
  analysis?: Pick<AnalyzeResult, "matches">;
  /** Caller-owned cache of action targets, shared with later attempt building. */
  targets?: Map<string, ResolvedTarget | null>;
}

/** Resolves a match key through a shared per-action cache so one tree is scanned once. */
export function resolveTargetCached(
  tree: TreeInfo,
  matchKey: string,
  action: ResolveOptions["action"],
  cache: Map<string, ResolvedTarget | null> | undefined,
  match?: MatchInfo,
): ResolvedTarget | null {
  // "wait" has no PlanAction equivalent; resolveTarget handles it via its default branch.
  const planAction = action as PlanAction;
  const id = `${action}:${matchKey}`;
  if (cache?.has(id)) return cache.get(id) ?? null;
  const resolved =
    match !== undefined && match.actionHint === planAction
      ? resolveTargetFromMatch(tree, match)
      : resolveTarget(tree, matchKey, planAction);
  cache?.set(id, resolved);
  return resolved;
}

/** Rebuilds a target resolution from analysis the caller already paid for. */
function resolveTargetFromMatch(tree: TreeInfo, match: MatchInfo): ResolvedTarget | null {
  if (!match.recommended || !match.recommendedKind) return null;
  const node = findByKey(tree.root, match.targetKey);
  if (!node) return null;
  const recommended = JSON.stringify(match.recommended);
  const chosen = match.candidates.find((entry) => JSON.stringify(entry.sel) === recommended);
  return {
    key: node.key,
    node,
    selector: match.recommended,
    kind: match.recommendedKind,
    unique: chosen?.unique ?? false,
    candidates: match.candidates,
    warnings: match.warnings,
  };
}

export interface ResolvedCandidate {
  node: UiNode;
  matchNode: UiNode;
  key: string;
  sid: string;
  text: string;
  desc: string;
  cls: string;
  bounds: Bounds;
  score: number;
  exact: boolean;
  kind: CandidateKind;
  inScope: boolean;
  selector: Selector;
}

export interface CandidateAnchor {
  label: string;
  role: Role;
  relation: "sibling" | "ancestor";
}

export type CandidateRelation = "rightOf" | "leftOf" | "above" | "below";

export interface CandidateRelative {
  relation: CandidateRelation;
  label: string;
}

export interface CandidateUniqueness {
  id?: boolean;
  desc?: boolean;
  text?: boolean;
}

/** Ambiguity hint for one candidate; device text is untrusted data. */
export interface CandidateView {
  key: string;
  sid: string;
  text: string;
  desc: string;
  cls: string;
  role: Role;
  bounds: Bounds;
  score: number;
  /** Present only when the caller supplied a tree (CLI auto/flow paths do). */
  path?: string[];
  /** Action target when it differs from the matched label node that supplies text/bounds. */
  target?: { key: string; role: Role; bounds: Bounds };
  id?: string;
  unique?: CandidateUniqueness;
  anchor?: CandidateAnchor;
  relative?: CandidateRelative;
  /** Selector verified to resolve back to this candidate key; absent when none is unique. */
  suggested?: Selector;
}

export interface ResolveOutcome {
  candidate: ResolvedCandidate | null;
  candidates: ResolvedCandidate[];
  ambiguous: boolean;
  scopeMissing: boolean;
  /** An explicit sid/node/gid matched nodes, but scope rejected every one. */
  explicitOutOfScope?: boolean;
  observed: Observed;
}
export class AmbiguousError extends Error {
  readonly code = "ambiguous";
  constructor(
    readonly candidates: CandidateView[],
    readonly observed: Observed,
  ) {
    super(`ambiguous target: ${candidates.length} candidates`);
    this.name = "AmbiguousError";
  }
}

export interface AttemptRecord {
  ts: number;
  step: number | string;
  action: string;
  target?: string;
  attempt: number;
  strategy: string;
  selector?: Selector;
  screenId: string;
  ok: boolean;
  code?: string;
  ms: number;
  observed?: Observed;
  png?: string;
  candidates?: CandidateView[];
}

export class ExhaustedError extends Error {
  readonly code = "exhausted";
  constructor(
    readonly step: number | string,
    readonly attempts: AttemptRecord[],
    readonly observed: Observed,
    detail?: string,
  ) {
    super(`recovery budget exhausted at step ${step}${detail === undefined ? "" : `: ${detail}`}`);
    this.name = "ExhaustedError";
  }
}

/** Run deadline hit while recovering; maps to exit code 4. */
export class RecoveryTimeoutError extends Error {
  readonly code = "timeout";
  constructor(message: string) {
    super(message);
    this.name = "RecoveryTimeoutError";
  }
}

export function observedOf(tree: TreeInfo): Observed {
  return { pkg: tree.pkg, activity: tree.activity, hash: tree.hash };
}

/** Hints are built only for the returned top-K candidates; work stays bounded. */
export function candidateViews(
  candidates: ResolvedCandidate[],
  limit = 3,
  tree?: TreeInfo,
): CandidateView[] {
  return candidates.slice(0, limit).map((candidate) => {
    const view: CandidateView = {
      key: candidate.key,
      sid: candidate.sid,
      text: candidate.text,
      desc: candidate.desc,
      cls: candidate.cls,
      role: roleOf(candidate.matchNode),
      bounds: candidate.bounds,
      score: candidate.score,
    };
    if (candidate.node.key !== candidate.matchNode.key) {
      view.target = { key: candidate.node.key, role: roleOf(candidate.node), bounds: candidate.node.bounds };
    }
    if (!tree) return view;
    const hints = candidateHints(tree, candidate);
    if (hints.path.length > 0) view.path = hints.path;
    if (candidate.matchNode.id !== "") view.id = candidate.matchNode.id;
    if (hints.unique) view.unique = hints.unique;
    if (hints.anchor) view.anchor = hints.anchor;
    if (hints.relative) view.relative = hints.relative;
    if (hints.suggested) view.suggested = hints.suggested;
    return view;
  });
}

interface CandidateHints {
  path: string[];
  unique?: CandidateUniqueness;
  anchor?: CandidateAnchor;
  relative?: CandidateRelative;
  suggested?: Selector;
}

function nodeLabel(node: UiNode): string {
  return node.text || node.desc || node.id;
}

function pathEntry(node: UiNode): string {
  const label = nodeLabel(node);
  const role = roleOf(node);
  if (label === "") return role === "unknown" ? "" : role;
  return role === "unknown" ? label : `${label} (${role})`;
}

function center(bounds: Bounds): [number, number] {
  return [(bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2];
}

function relationOf(target: UiNode, anchor: UiNode): CandidateRelation | null {
  const [tx, ty] = center(target.bounds);
  const [ax, ay] = center(anchor.bounds);
  const dx = tx - ax;
  const dy = ty - ay;
  if (dx === 0 && dy === 0) return null;
  if (Math.abs(dx) >= Math.abs(dy)) return dx > 0 ? "rightOf" : "leftOf";
  return dy > 0 ? "below" : "above";
}

function anchorConditionOf(node: UiNode): Condition | null {
  if (node.id) return { id: node.id };
  if (node.desc) return { desc: node.desc };
  if (node.text) return { text: node.text };
  return null;
}

function selectorUnique(root: UiNode, selector: Selector): boolean {
  return AxSelect.find(root, selector, { limit: 2 }).length === 1;
}

function verifiedSelector(tree: TreeInfo, candidate: ResolvedCandidate, selector: Selector): boolean {
  const node = candidate.node;
  const action: ResolveOptions["action"] = node.editable
    ? "type"
    : node.clickable
      ? "click"
      : node.longClickable
        ? "long"
        : "wait";
  const outcome = resolveCandidates(tree, { selector, action });
  return outcome.candidates.length === 1 && outcome.candidates[0]?.key === candidate.key;
}

function usableSelector(tree: TreeInfo, candidate: ResolvedCandidate, selector: Selector): boolean {
  return selectorUnique(tree.root, selector) && verifiedSelector(tree, candidate, selector);
}

/** Nearest labelled sibling, else nearest labelled ancestor. */
function nearestAnchor(root: UiNode, node: UiNode): CandidateAnchor | undefined {
  const ancestors = ancestorsOf(root, node);
  const parent = ancestors[ancestors.length - 1];
  if (parent) {
    const siblings = [...parent.children]
      .filter((sibling) => sibling !== node)
      .sort((a, b) => Math.abs(a.idx - node.idx) - Math.abs(b.idx - node.idx));
    for (const sibling of siblings) {
      const label = nodeLabel(sibling);
      if (label !== "") return { label, role: roleOf(sibling), relation: "sibling" };
    }
  }
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const ancestor = ancestors[i];
    if (!ancestor) continue;
    const label = nodeLabel(ancestor);
    if (label !== "") return { label, role: roleOf(ancestor), relation: "ancestor" };
  }
  return undefined;
}

/** Labelled nodes nearest to the target, closest first (bounded). */
function anchorCandidates(root: UiNode, node: UiNode): UiNode[] {
  const [tx, ty] = center(node.bounds);
  const entries: UiNode[] = [];
  const walk = (current: UiNode): void => {
    if (current !== node && anchorConditionOf(current) !== null) entries.push(current);
    for (const child of current.children) walk(child);
  };
  walk(root);
  return entries
    .sort((a, b) => {
      const [ax, ay] = center(a.bounds);
      const [bx, by] = center(b.bounds);
      return (ax - tx) ** 2 + (ay - ty) ** 2 - ((bx - tx) ** 2 + (by - ty) ** 2);
    })
    .slice(0, 12);
}

function candidateHints(tree: TreeInfo, candidate: ResolvedCandidate): CandidateHints {
  const node = candidate.matchNode;
  const path = ancestorsOf(tree.root, node).map(pathEntry).filter((entry) => entry !== "");
  const hints: CandidateHints = { path };

  const unique: CandidateUniqueness = {};
  if (node.id) unique.id = selectorUnique(tree.root, [{ id: node.id }]);
  if (node.desc) unique.desc = selectorUnique(tree.root, [{ desc: node.desc }]);
  if (node.text) unique.text = selectorUnique(tree.root, [{ text: node.text }]);
  if (Object.keys(unique).length > 0) hints.unique = unique;

  const anchor = nearestAnchor(tree.root, node);
  if (anchor) hints.anchor = anchor;

  const attempts: Selector[] = [];
  if (node.id) attempts.push([{ id: node.id }]);
  if (node.desc) attempts.push([{ desc: node.desc }]);
  const role = roleOf(node);
  if (node.text) attempts.push([{ text: node.text, role }]);
  for (const selector of attempts) {
    if (usableSelector(tree, candidate, selector)) {
      hints.suggested = selector;
      break;
    }
  }

  let relationSelector: Selector | undefined;
  for (const anchorNode of anchorCandidates(tree.root, node)) {
    const relation = relationOf(node, anchorNode);
    const anchorCondition = anchorConditionOf(anchorNode);
    if (relation === null || anchorCondition === null) continue;
    if (!hints.relative) hints.relative = { relation, label: nodeLabel(anchorNode) };
    if (hints.suggested || relationSelector) continue;
    const condition: Condition = { role };
    if (node.text) condition.text = node.text;
    condition[relation] = anchorCondition;
    const selector: Selector = [condition];
    if (usableSelector(tree, candidate, selector)) relationSelector = selector;
  }
  if (!hints.suggested && relationSelector) hints.suggested = relationSelector;
  return hints;
}

function boundsArea(bounds: Bounds): number {
  return Math.max(0, bounds[2] - bounds[0]) * Math.max(0, bounds[3] - bounds[1]);
}

function clickableAncestor(entry: { node: UiNode; ancestors: UiNode[] }): UiNode | null {
  for (let i = entry.ancestors.length - 1; i >= 0; i--) {
    const ancestor = entry.ancestors[i];
    if (ancestor && ancestor.clickable) return ancestor;
  }
  return null;
}

function editableTarget(entry: { node: UiNode; ancestors: UiNode[] }): UiNode | null {
  if (entry.node.editable) return entry.node;
  for (let i = entry.ancestors.length - 1; i >= 0; i--) {
    const ancestor = entry.ancestors[i];
    if (ancestor && ancestor.editable) return ancestor;
  }
  return null;
}

function actionTarget(
  entry: { node: UiNode; ancestors: UiNode[] },
  action: ResolveOptions["action"],
): UiNode | null {
  if (action === "wait") return entry.node;
  if (action === "type") return editableTarget(entry) ?? entry.node;
  if (action === "click" || action === "long") {
    if (entry.node.clickable) return entry.node;
    if (action === "long" && entry.node.longClickable) return entry.node;
    return clickableAncestor(entry) ?? entry.node;
  }
  return entry.node;
}

/** Whether `node` is inside the selector scope; like the device matcher, the scope node itself does not count. */
export function nodeInScope(tree: TreeInfo, node: UiNode, within: Selector): boolean {
  return insideScopeWalk(tree.root, node, within);
}

function insideScopeWalk(root: UiNode, node: UiNode, within: Selector | null | undefined): boolean {
  if (!within || within.length === 0) return true;
  const path: UiNode[] = [];
  const walk = (current: UiNode): boolean => {
    if (current === node) return true;
    path.push(current);
    for (const child of current.children) {
      if (walk(child)) return true;
    }
    path.pop();
    return false;
  };
  if (!walk(root)) return false;
  return path.some((ancestor) => AxSelect.matches(ancestor, within));
}

function selectorFor(node: UiNode, tree?: TreeInfo): Selector {
  const cond: Condition = {};
  if (node.id) {
    cond.id = node.id;
  } else {
    if (node.text) cond.text = node.text;
    else if (node.desc) cond.desc = node.desc;
    if (node.cls) cond.cls = node.cls;
  }
  if (!cond.id) {
    // Index keeps duplicate sibling labels apart, but only when needed: the
    // plain label is more stable across scroll and relaunch.
    const base: Selector = [{ ...cond }];
    if (tree && AxSelect.find(tree.root, base, { limit: 2 }).length > 1) cond.idx = node.idx;
  }
  if (!cond.id && !cond.text && !cond.desc && node.cls) cond.boundsInside = node.bounds;
  return [cond];
}

function candidateSelector(tree: TreeInfo, matchNode: UiNode, target: UiNode): Selector {
  if (target.id || target.text || target.desc || target.cls) return selectorFor(target, tree);
  return selectorFor(matchNode, tree);
}

function scoreForNode(
  tree: TreeInfo,
  matchNode: UiNode,
  target: UiNode,
  baseScore: number,
  within: Selector | null | undefined,
): number {
  let score = baseScore;
  if (target.clickable || target.longClickable) score += 20;
  if (target.visible && target.enabled) score += 10;
  if (boundsArea(target.bounds) > 0) score += 5;
  if (!insideScopeWalk(tree.root, matchNode, within)) score -= 30;
  if (matchNode.depth > 8) score -= 10;
  return score;
}

function kindForQuery(matchNode: UiNode, query: string): { kind: CandidateKind; exact: boolean } {
  const lowered = query.toLowerCase();
  const text = matchNode.text.toLowerCase();
  const desc = matchNode.desc.toLowerCase();
  const id = matchNode.id.toLowerCase();
  const cls = matchNode.cls.toLowerCase();
  if (id !== "" && id === lowered) return { kind: "id", exact: true };
  if (text !== "" && text === lowered) return { kind: "text", exact: true };
  if (desc !== "" && desc === lowered) return { kind: "desc", exact: true };
  if (cls !== "" && cls === lowered) return { kind: "cls", exact: true };
  if (id.includes(lowered)) return { kind: "id", exact: false };
  if (text.includes(lowered)) return { kind: "text", exact: false };
  if (desc.includes(lowered)) return { kind: "desc", exact: false };
  return { kind: "cls", exact: false };
}

function selectorFieldKind(selector: Selector, node: UiNode): { kind: CandidateKind; exact: boolean } {
  for (const group of selector) {
    if (!AxSelect.matches(node, [group])) continue;
    if (group.id !== undefined) return { kind: "id", exact: true };
    if (group.text !== undefined) return { kind: "text", exact: true };
    if (group.desc !== undefined) return { kind: "desc", exact: true };
    if (group.cls !== undefined) return { kind: "cls", exact: true };
    if (group.idContains !== undefined) return { kind: "id", exact: false };
    if (group.textContains !== undefined || group.textStartsWith !== undefined || group.textMatches !== undefined) {
      return { kind: "text", exact: false };
    }
    if (group.descContains !== undefined || group.descMatches !== undefined) return { kind: "desc", exact: false };
    if (group.clsContains !== undefined) return { kind: "cls", exact: false };
    // Structural selectors (pkg, clickable, bounds, depth, hasChild, not, …)
    // have no label field; keep the candidate and score it as a class match.
    return { kind: "cls", exact: true };
  }
  return { kind: "cls", exact: true };
}

const LABEL_FIELDS: readonly (keyof Condition)[] = [
  "id",
  "idContains",
  "text",
  "textContains",
  "textStartsWith",
  "textMatches",
  "desc",
  "descContains",
  "descMatches",
  "cls",
  "clsContains",
];

function labelSelector(selector: Selector): boolean {
  for (const group of selector) {
    for (const field of LABEL_FIELDS) {
      if (group[field] !== undefined) return true;
    }
    for (const key of ["hasChild", "not"] as const) {
      const nested = group[key];
      if (nested !== undefined && labelSelector([nested])) return true;
    }
  }
  return false;
}

function keyOrder(key: string): number[] {
  return key.split(".").map((part) => {
    const value = Number(part);
    return Number.isFinite(value) ? value : Number.MAX_SAFE_INTEGER;
  });
}

function compareKeyOrder(a: ResolvedCandidate, b: ResolvedCandidate): number {
  const left = keyOrder(a.key);
  const right = keyOrder(b.key);
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i++) {
    const diff = (left[i] ?? -1) - (right[i] ?? -1);
    if (diff !== 0) return diff;
  }
  return 0;
}

function sortCandidates(a: ResolvedCandidate, b: ResolvedCandidate): number {
  if (a.score !== b.score) return b.score - a.score;
  const rank: Record<CandidateKind, number> = { id: 0, desc: 1, text: 2, cls: 3 };
  if (rank[a.kind] !== rank[b.kind]) return rank[a.kind] - rank[b.kind];
  return boundsArea(b.node.bounds) - boundsArea(a.node.bounds);
}

function makeCandidate(
  tree: TreeInfo,
  matchNode: UiNode,
  target: UiNode,
  kind: CandidateKind,
  exact: boolean,
  within: Selector | null | undefined,
): ResolvedCandidate {
  return {
    node: target,
    matchNode,
    key: target.key,
    sid: matchNode.sid,
    text: matchNode.text,
    desc: matchNode.desc,
    cls: matchNode.cls,
    bounds: matchNode.bounds,
    score: scoreForNode(
      tree,
      matchNode,
      target,
      exact ? KIND_SCORE[kind] : CONTAINS_SCORE[kind],
      within,
    ),
    exact,
    kind,
    inScope: insideScopeWalk(tree.root, matchNode, within),
    selector: candidateSelector(tree, matchNode, target),
  };
}

function explicitCandidate(
  tree: TreeInfo,
  node: UiNode,
  action: ResolveOptions["action"],
): ResolvedCandidate {
  const entry = { node, ancestors: ancestorsOf(tree.root, node) };
  const target = actionTarget(entry, action) ?? node;
  return {
    node: target,
    matchNode: node,
    key: target.key,
    sid: node.sid,
    text: node.text,
    desc: node.desc,
    cls: node.cls,
    bounds: target.bounds,
    score: 1000,
    exact: true,
    kind: "id",
    inScope: true,
    selector: selectorFor(node, tree),
  };
}

function ancestorsOf(root: UiNode, target: UiNode): UiNode[] {
  const path: UiNode[] = [];
  const walk = (node: UiNode): boolean => {
    if (node === target) return true;
    path.push(node);
    for (const child of node.children) {
      if (walk(child)) return true;
    }
    path.pop();
    return false;
  };
  walk(root);
  return path;
}

function findSid(root: UiNode, sid: string): UiNode | null {
  if (sid === "") return null;
  if (root.sid === sid) return root;
  for (const child of root.children) {
    const found = findSid(child, sid);
    if (found) return found;
  }
  return null;
}

/** Pre-order nodes with this structural id; identical siblings share a gid. */
function findGids(root: UiNode, gid: string): UiNode[] {
  const out: UiNode[] = [];
  if (gid === "") return out;
  const walk = (node: UiNode): void => {
    if (node.gid === gid) out.push(node);
    for (const child of node.children) walk(child);
  };
  walk(root);
  return out;
}

export function findByKey(root: UiNode, key: string): UiNode | null {
  const parts = key.split(".");
  if (parts[0] !== "0") return null;
  let current = root;
  for (const part of parts.slice(1)) {
    const idx = Number(part);
    if (!Number.isInteger(idx) || idx < 0) return null;
    const next = current.children.find((child) => child.idx === idx);
    if (!next) return null;
    current = next;
  }
  return current;
}

/** Scores every actionable match for a goal query or flow selector. */
export function resolveCandidates(tree: TreeInfo, opts: ResolveOptions): ResolveOutcome {
  const within = opts.within ?? null;
  const observed = observedOf(tree);
  if (within !== null && AxSelect.first(tree.root, within) === null) {
    return { candidate: null, candidates: [], ambiguous: false, scopeMissing: true, observed };
  }
  const explicit = opts.sid !== undefined ? findSid(tree.root, opts.sid) : opts.node !== undefined ? findByKey(tree.root, opts.node) : null;
  if (explicit) {
    if (within !== null && !insideScopeWalk(tree.root, explicit, within)) {
      return {
        candidate: null,
        candidates: [],
        ambiguous: false,
        scopeMissing: false,
        explicitOutOfScope: true,
        observed,
      };
    }
    const candidate = explicitCandidate(tree, explicit, opts.action);
    // Promotion to a clickable ancestor must not leave the scope.
    if (within !== null && !insideScopeWalk(tree.root, candidate.node, within)) {
      return {
        candidate: null,
        candidates: [],
        ambiguous: false,
        scopeMissing: false,
        explicitOutOfScope: true,
        observed,
      };
    }
    return { candidate, candidates: [candidate], ambiguous: false, scopeMissing: false, observed };
  }

  if (opts.gid !== undefined) {
    const found = findGids(tree.root, opts.gid);
    const matches = within === null ? found : found.filter((node) => insideScopeWalk(tree.root, node, within));
    const built = matches.map((node) => explicitCandidate(tree, node, opts.action));
    const kept = within === null ? built : built.filter((candidate) => insideScopeWalk(tree.root, candidate.node, within));
    if (kept.length === 0) {
      return {
        candidate: null,
        candidates: [],
        ambiguous: false,
        scopeMissing: false,
        ...(found.length > 0 && within !== null ? { explicitOutOfScope: true } : {}),
        observed,
      };
    }
    kept.sort(compareKeyOrder);
    const ambiguous = kept.length > 1;
    return {
      candidate: ambiguous && opts.first !== true && opts.strict !== false ? null : kept[0] ?? null,
      candidates: kept,
      ambiguous,
      scopeMissing: false,
      observed,
    };
  }

  const seen = new Set<string>();
  const candidates: ResolvedCandidate[] = [];
  const push = (candidate: ResolvedCandidate | null): void => {
    if (!candidate) return;
    if (seen.has(candidate.key)) return;
    seen.add(candidate.key);
    candidates.push(candidate);
  };

  if (opts.query !== undefined && opts.query !== "") {
    const analysis = opts.analysis ?? analyzeTree(tree, { query: opts.query });
    for (const match of analysis.matches) {
      const resolved = resolveTargetCached(tree, match.key, opts.action, opts.targets, match);
      if (!resolved) continue;
      if (opts.action === "click" && !resolved.node.clickable) continue;
      if (opts.action === "long" && !resolved.node.clickable && !resolved.node.longClickable) continue;
      if (opts.action === "type" && !resolved.node.editable) continue;
      const matchNode = findByKey(tree.root, match.key);
      if (!matchNode) continue;
      const kind = kindForQuery(matchNode, opts.query);
      push(makeCandidate(tree, matchNode, resolved.node, kind.kind, kind.exact, within));
    }
  }

  if (opts.selector !== undefined) {
    const entries = AxSelect.find(tree.root, opts.selector, { limit: 200 });
    for (const entry of entries) {
      const target = actionTarget(entry, opts.action);
      if (!target) continue;
      const scored = selectorFieldKind(opts.selector, entry.node);
      push(makeCandidate(tree, entry.node, target, scored.kind, scored.exact, within));
    }
  }

  const structuralOnly = opts.selector !== undefined && !labelSelector(opts.selector);
  if (structuralOnly) candidates.sort(compareKeyOrder);
  else candidates.sort(sortCandidates);
  const pool = within === null ? candidates : candidates.filter((candidate) => candidate.inScope);
  // Goal text ("click Wi-Fi") is exact by intent: if exactly one candidate
  // matches its label exactly, substring neighbours are not ambiguity.
  const exactPool = pool.filter((candidate) => candidate.exact);
  if (!structuralOnly && opts.selector === undefined && exactPool.length === 1) {
    return { candidate: exactPool[0]!, candidates: pool, ambiguous: false, scopeMissing: false, observed };
  }
  const top = pool[0] ?? null;
  const second = pool[1] ?? null;
  const sameId =
    top !== null && second !== null && top.matchNode.id !== "" && top.matchNode.id === second.matchNode.id;
  const topArea = top === null ? 0 : boundsArea(top.bounds);
  const secondArea = second === null ? 0 : boundsArea(second.bounds);
  const distinctArea =
    topArea > 0 && secondArea > 0 && Math.max(topArea, secondArea) / Math.min(topArea, secondArea) >= 1.5;
  const ambiguous =
    top !== null &&
    second !== null &&
    !structuralOnly &&
    (opts.selector === undefined || labelSelector(opts.selector)) &&
    (sameId ||
      (top.exact && second.exact && !distinctArea) ||
      (!(top.exact && second.exact) && top.score - second.score < 10));
  return {
    candidate: ambiguous && opts.first !== true && opts.strict !== false ? null : top,
    candidates: pool,
    ambiguous,
    scopeMissing: false,
    observed,
  };
}

export interface JournalRecordInput {
  step: number | string;
  action: string;
  target?: string;
  attempt: number;
  strategy: string;
  selector?: Selector;
  tree: TreeInfo;
  ok: boolean;
  code?: string;
  ms: number;
  candidates?: CandidateView[];
}

/** In-memory attempt log; appends JSONL when a path is supplied. */
export class Journal {
  private readonly records: AttemptRecord[] = [];

  constructor(readonly path?: string) {
    if (path) {
      try {
        mkdirSync(dirname(path), { recursive: true });
      } catch {
        // Reporting the write failure at append time is enough.
      }
    }
  }

  record(input: JournalRecordInput): AttemptRecord {
    const record: AttemptRecord = {
      ts: Date.now(),
      step: input.step,
      action: input.action,
      ...(input.target === undefined ? {} : { target: input.target }),
      attempt: input.attempt,
      strategy: input.strategy,
      ...(input.selector === undefined ? {} : { selector: input.selector }),
      screenId: input.tree.hash || `${input.tree.pkg}/${input.tree.activity}`,
      ok: input.ok,
      ...(input.code === undefined ? {} : { code: input.code }),
      ms: input.ms,
      ...(input.candidates === undefined ? {} : { candidates: input.candidates }),
    };
    this.records.push(record);
    // Failed attempts are appended by annotate() once observed/screenshot
    // context is known, so each attempt still produces exactly one line.
    if (record.ok) this.append(record);
    return record;
  }

  private append(record: AttemptRecord): void {
    if (!this.path) return;
    try {
      appendFileSync(this.path, `${JSON.stringify(record)}\n`);
    } catch {
      // A journal write must never mask the real automation failure.
    }
  }

  /** Adds failure context to the latest record and re-appends it. */
  annotate(record: AttemptRecord, observed: Observed, png?: string): void {
    record.observed = observed;
    if (png !== undefined) record.png = png;
    this.append(record);
  }

  forStep(step: number | string): AttemptRecord[] {
    return this.records.filter((record) => record.step === step);
  }
}

/** Stable per-process failure screenshot path; repeated failures overwrite it. */
export function failureShotFile(): string {
  const dir = join(tmpdir(), `axui-failure-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  return join(dir, "shot.png");
}

export async function captureFailureShot(client: BridgeClient): Promise<string | undefined> {
  try {
    const shot = await screenshot(client);
    const path = failureShotFile();
    writeFileSync(path, Buffer.from(shot.png, "base64"));
    return path;
  } catch {
    return undefined;
  }
}

export async function safeTree(client: BridgeClient): Promise<TreeInfo | null> {
  try {
    return await dumpTree(client);
  } catch (err) {
    // Auth/API failures will fail every later call too; never mask them as "no tree".
    if (err instanceof BridgeError && (err.code === "unauthorized" || err.code === "no_bridge")) throw err;
    return null;
  }
}

interface DialogSpec {
  pkg: string;
  dismiss: string[];
  destructive: string[];
}

interface DialogsModule {
  dialogs: DialogSpec[];
}

// The shared ES5 module has no declarations; this is its documented shape.
const dialogsModule = DialogsRaw as DialogsModule;
const DIALOGS = dialogsModule.dialogs;

function matchesAny(patterns: string[], value: string): boolean {
  for (const pattern of patterns) {
    try {
      if (new RegExp(pattern).test(value)) return true;
    } catch {
      // A malformed allowlist entry must not crash a run.
    }
  }
  return false;
}

/** Packages that host Android system permission dialogs. */
const PERMISSION_PKGS = [
  /^com\.android\.permissioncontroller$/,
  /^com\.google\.android\.permissioncontroller$/,
  /^com\.miui\.securitycenter$/,
  // Android 8/9 permission dialogs live in the package installer.
  /^com\.android\.packageinstaller$/,
  /^com\.google\.android\.packageinstaller$/,
];

/** The only controls `--allow-permissions` may tap; never a deny control. */
const PERMISSION_ALLOW_LABELS: Record<string, true> = {
  allow: true,
  "while using the app": true,
  "only this time": true,
  "разрешить": true,
  "при использовании": true,
  "при использовании приложения": true,
  "только в этот раз": true,
};

/** A permission-dialog shape offers a deny-style control next to the allow one. */
const PERMISSION_DENY_LABELS: Record<string, true> = {
  "don't allow": true,
  deny: true,
  cancel: true,
  "not now": true,
  "не разрешать": true,
  "запретить": true,
  "отклонить": true,
  "отмена": true,
};

/** High-risk system screens that `--allow-permissions` must never confirm. */
const PERMISSION_FORBIDDEN = [
  /accessibility|специальн\w* возможност|доступност/i,
  /device admin|device administrator|администратор устройства/i,
  /install unknown|unknown apps|unknown sources|установк\w* неизвестн/i,
  /display over other apps|draw over other apps|appear on top|поверх других приложений/i,
  /input method|default keyboard|клавиатур/i,
  /default (app|application|browser|launcher)|по умолчанию/i,
];

export interface PermissionGrant {
  pkg: string;
  label: string;
}

export interface PermissionTarget extends PermissionGrant {
  node: UiNode;
}

export function isPermissionPackage(pkg: string): boolean {
  return PERMISSION_PKGS.some((pattern) => pattern.test(pkg));
}

function treeText(tree: TreeInfo): string {
  const parts: string[] = [];
  const queue: UiNode[] = [tree.root];
  while (queue.length > 0) {
    const node = queue.shift();
    if (!node) continue;
    if (node.text !== "") parts.push(node.text);
    if (node.desc !== "") parts.push(node.desc);
    for (const child of node.children) queue.push(child);
  }
  return parts.join("\n");
}

/** The allow control of a recognized system permission dialog, or null. */
export function permissionTarget(tree: TreeInfo): PermissionTarget | null {
  if (!isPermissionPackage(tree.pkg)) return null;
  const text = treeText(tree);
  if (PERMISSION_FORBIDDEN.some((pattern) => pattern.test(text))) return null;
  let allow: { node: UiNode; label: string } | null = null;
  let deny = false;
  const queue: UiNode[] = [tree.root];
  while (queue.length > 0) {
    const node = queue.shift();
    if (!node) continue;
    const label = node.text || node.desc;
    if (label !== "") {
      const normalized = label.trim().toLowerCase().replace(/[\u2018\u2019]/g, "'");
      if (PERMISSION_ALLOW_LABELS[normalized] === true && node.clickable && node.enabled && allow === null) {
        allow = { node, label };
      }
      if (PERMISSION_DENY_LABELS[normalized] === true) deny = true;
    }
    for (const child of node.children) queue.push(child);
  }
  return allow !== null && deny ? { node: allow.node, pkg: tree.pkg, label: allow.label } : null;
}

/** Taps the allow control of a recognized system permission dialog. */
export async function grantPermission(
  client: BridgeClient,
  tree: TreeInfo,
  target: PermissionTarget,
): Promise<PermissionGrant> {
  await clickMatch(client, selectorFor(target.node, tree), { timeoutMs: 2000, expectedPkg: tree.pkg });
  return { pkg: target.pkg, label: target.label };
}

/** Clicks the negative control of an allowlisted dialog; never a destructive one. */
export async function dismissDialog(
  client: BridgeClient,
  tree: TreeInfo,
  onMatch?: () => void,
): Promise<boolean> {
  const roots: UiNode[] = [tree.root];
  let notified = false;
  while (roots.length > 0) {
    const node = roots.shift();
    if (!node) continue;
    const label = node.text || node.desc;
    if (label !== "" && node.clickable && node.enabled) {
      for (const dialog of DIALOGS) {
        if (!matchesAny([dialog.pkg], tree.pkg)) continue;
        if (!matchesAny(dialog.dismiss, label)) continue;
        if (matchesAny(dialog.destructive, label)) continue;
        // Only a real allowlisted match spends the caller's budget.
        if (!notified) {
          notified = true;
          onMatch?.();
        }
        try {
          await clickMatch(client, selectorFor(node), { timeoutMs: 2000, expectedPkg: tree.pkg });
          return true;
        } catch (err) {
          if (!(err instanceof OpError) || err.code === "landed_other_pkg") throw err;
        }
      }
    }
    for (const child of node.children) roots.push(child);
  }
  return false;
}

/** All scrollable nodes inside `within` (or the whole tree), in pre-order. */
export function scrollablesWithin(tree: TreeInfo, within?: Selector | null): UiNode[] {
  const scoped = within !== null && within !== undefined && within.length > 0;
  const start = scoped ? scopeNode(tree.root, within) : tree.root;
  if (!start) return [];
  const out: UiNode[] = [];
  const walk = (current: UiNode): void => {
    if (current.scrollable) out.push(current);
    for (const child of current.children) walk(child);
  };
  walk(start);
  return out;
}

/**
 * True when the node lies outside the screen, its scrollable ancestors' clips,
 * or the viewport left above `ime` when input-method bounds are supplied.
 */
export function isOffscreenNode(tree: TreeInfo, node: UiNode, ime?: Bounds | null): boolean {
  const { width, height } = tree.screen;
  if (width <= 0 || height <= 0) return false;
  const bottom = ime ? Math.max(0, Math.min(height, ime[1])) : height;
  const screenClip: Bounds = [0, 0, width, bottom];
  const walk = (current: UiNode, clip: Bounds): boolean | null => {
    if (current === node || (node.key !== "" && current.key === node.key)) {
      return !isBoundsVisible(current.bounds, clip);
    }
    // An empty clip propagates: nothing in a disjoint scrollable's subtree can be visible.
    const childClip: Bounds = current.scrollable ? intersectClip(clip, current.bounds) : clip;
    for (const child of current.children) {
      const found = walk(child, childClip);
      if (found !== null) return found;
    }
    return null;
  };
  return walk(tree.root, screenClip) ?? false;
}

interface ImeWindowQuery {
  /** False when the windows query itself failed (older bridge, transport error). */
  ok: boolean;
  bounds: Bounds | null;
}

/**
 * One windows() query. `windows()` lists present accessibility windows, so a
 * live IME can report `active: false` while the app window holds focus; only
 * presence, type and geometry are reliable. `ok` separates "no IME" from "the
 * query failed".
 */
async function queryImeWindow(client: BridgeClient): Promise<ImeWindowQuery> {
  try {
    const result = await windows(client);
    let bounds: Bounds | null = null;
    for (const w of result.windows) {
      if (w.typeName !== "inputMethod") continue;
      const [l, t, r, b] = w.bounds;
      if (r > l && b > t) {
        bounds = w.bounds;
        break;
      }
    }
    return { ok: true, bounds };
  } catch {
    return { ok: false, bounds: null };
  }
}

/** Best-effort bounds of a visible input-method window; null when absent or on error. */
export async function imeWindowBounds(client: BridgeClient): Promise<Bounds | null> {
  return (await queryImeWindow(client)).bounds;
}

/** True when rectangles have a positive-area intersection. */
export function boundsOverlap(a: Bounds, b: Bounds): boolean {
  return a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
}

function scopeNode(root: UiNode, within: Selector | null | undefined): UiNode | null {
  if (!within || within.length === 0) return null;
  const entry = AxSelect.first(root, within);
  return entry ? entry.node : null;
}

/** First scrollable node inside the scope (or the whole tree when unscoped). */
export function scrollableWithin(tree: TreeInfo, within: Selector | null | undefined): UiNode | null {
  return scrollablesWithin(tree, within)[0] ?? null;
}

export async function scrollOnce(
  client: BridgeClient,
  tree: TreeInfo,
  within: Selector | null | undefined,
): Promise<boolean> {
  const scrollable = scrollableWithin(tree, within);
  if (!scrollable) return false;
  try {
    const result = await scroll(client, scrollable, "forward");
    return result.verified;
  } catch (err) {
    if (!(err instanceof OpError)) throw err;
    const { x1, y1, x2, y2 } = swipePoints(scrollable.bounds, "up", 4, 1);
    try {
      await swipe(client, x1, y1, x2, y2, 300);
      // A raw swipe has no bridge verification; only a changed tree proves it moved.
      const after = await safeTree(client);
      return after !== null && (after.hash !== tree.hash || after.pkg !== tree.pkg);
    } catch {
      return false;
    }
  }
}

export async function settle(client: BridgeClient): Promise<void> {
  try {
    await idle(client, { timeoutMs: SETTLE_TIMEOUT_MS, quietMs: SETTLE_QUIET_MS });
  } catch {
    // Older bridges lack idle; the retry still gives the UI a moment.
  }
}

export interface BudgetState {
  scrolls: number;
  backs: number;
  relaunches: number;
  /** Every permission grant made by this run, in order. */
  grants?: PermissionGrant[];
}

export interface Budgets {
  deadline: number;
  maxRecover: number;
  maxScroll: number;
  maxBack: number;
  maxRelaunch: number;
  allowBack: boolean;
  allowDismiss: boolean;
  allowRelaunch: boolean;
  /** Opt-in: tap allow controls on recognized system permission dialogs. */
  allowPermissions?: boolean;
  /** Package under test; BACK recovery must not leave it for launcher/caller. */
  originPkg?: string;
  within?: Selector | null;
  countAction?: () => void;
  /** Called at recovery boundaries; throws to stop the run (user abort). */
  checkAbort?: () => void | Promise<void>;
  /** Shared across steps so maxScroll/maxBack/maxRelaunch are per-run budgets. */
  state?: BudgetState;
}

export interface RecoveryHooks {
  client: BridgeClient;
  journal: Journal;
  step: number | string;
  action: string;
  target?: string;
  budgets: Budgets;
  selector?: Selector;
  attempt: () => Promise<unknown>;
  /** Fresh tree the caller already dumped; attempt 1 reuses it instead of dumping again. */
  initialTree?: TreeInfo;
  relaunch?: () => Promise<void>;
  shotOnFail?: boolean;
}

export interface RecoveryOutcome {
  value: unknown;
  attempts: number;
  recovered: boolean;
  strategies: string[];
  permissions: PermissionGrant[];
}

/**
 * Runs `attempt`, then handles a recognized permission dialog first, then walks
 * settle -> scroll -> back -> dismiss -> relaunch.
 * `maxRecover` bounds recovery rungs that perform an action; maxScroll/maxBack/
 * maxRelaunch bound the individual destructive actions across the run.
 */
function isFatalRecoveryError(err: unknown): boolean {
  if (err instanceof AmbiguousError) return true;
  if (err instanceof BridgeError) return true;
  if (err instanceof RecoveryTimeoutError || (err instanceof OpError && err.code === "timeout")) return true;
  if (err instanceof Error && (err.name === "AssertionError" || err.name === "FlowAbort" || err.name === "UsageError")) {
    return true;
  }
  if (
    err instanceof Error &&
    "code" in err &&
    (err.code === "budget" ||
      err.code === "timeout" ||
      err.code === "locked" ||
      err.code === "aborted" ||
      err.code === "scope_not_found" ||
      err.code === "loop_detected" ||
      err.code === "landed_other_pkg" ||
      err.code === "confirmation_required")
  ) {
    return true;
  }
  return false;
}

export async function runWithRecovery(hooks: RecoveryHooks): Promise<RecoveryOutcome> {
  const { client, journal, budgets } = hooks;
  const state = budgets.state ?? { scrolls: 0, backs: 0, relaunches: 0 };
  let attemptNo = 0;
  let recoveries = 0;
  let rungIndex = 0;
  let strategy = "direct";
  let lastCode = "";
  let lastMessage = "";
  const strategies: string[] = [];
  const permissions: PermissionGrant[] = [];
  const grants = state.grants ?? (state.grants = []);
  let lastGrantKey = "";

  for (;;) {
    if (Date.now() >= budgets.deadline) {
      throw new RecoveryTimeoutError(`timeout during recovery of step ${hooks.step}`);
    }
    await budgets.checkAbort?.();
    attemptNo++;
    const started = Date.now();
    const tree =
      (attemptNo === 1 ? hooks.initialTree : undefined) ?? (await safeTree(client)) ?? emptyTree();
    let latestTree: TreeInfo | null = null;
    try {
      const value = await hooks.attempt();
      await budgets.checkAbort?.();
      journal.record({
        step: hooks.step,
        action: hooks.action,
        target: hooks.target,
        attempt: attemptNo,
        strategy,
        selector: hooks.selector,
        tree,
        ok: true,
        ms: Date.now() - started,
      });
      return {
        value,
        attempts: attemptNo,
        recovered: attemptNo > 1,
        strategies,
        permissions,
      };
    } catch (err) {
      const nonRecoverable = isFatalRecoveryError(err);
      if (err instanceof AmbiguousError) {
        const latest = (await safeTree(client)) ?? tree;
        const png = hooks.shotOnFail ? await captureFailureShot(client) : undefined;
        const record = journal.record({
          step: hooks.step,
          action: hooks.action,
          target: hooks.target,
          attempt: attemptNo,
          strategy,
          selector: hooks.selector,
          tree: latest,
          ok: false,
          code: "ambiguous",
          ms: Date.now() - started,
          candidates: err.candidates,
        });
        journal.annotate(record, err.observed, png);
        throw err;
      }
      lastCode = errorCode(err);
      lastMessage = err instanceof Error ? err.message : String(err);
      const latest = (await safeTree(client)) ?? tree;
      latestTree = latest;
      const record = journal.record({
        step: hooks.step,
        action: hooks.action,
        target: hooks.target,
        attempt: attemptNo,
        strategy,
        selector: hooks.selector,
        tree: latest,
        ok: false,
        code: errorCode(err),
        ms: Date.now() - started,
      });
      if (hooks.shotOnFail) {
        const png = await captureFailureShot(client);
        journal.annotate(record, observedOf(latest), png);
      } else {
        journal.annotate(record, observedOf(latest));
      }
      if (nonRecoverable) throw err;
    }
    await budgets.checkAbort?.();

    // A recognized system permission dialog is handled before settle/BACK: BACK
    // can cancel it and settle would waste the recovery budget. A package match
    // alone must not stop the ladder; non-dialog screens keep recovering below.
    let performed = false;
    const current = latestTree;
    const permission = current ? permissionTarget(current) : null;
    if (current && permission) {
      if (budgets.allowPermissions !== true) {
        throw new ExhaustedError(
          hooks.step,
          journal.forStep(hooks.step),
          observedOf(current),
          "recognized system permission dialog is open; rerun with --allow-permissions to grant it",
        );
      }
      const grantKey = `${current.hash}|${permission.label}|${permission.node.key}`;
      if (grantKey === lastGrantKey) {
        throw new ExhaustedError(
          hooks.step,
          journal.forStep(hooks.step),
          observedOf(current),
          "permission dialog did not change after granting",
        );
      }
      budgets.countAction?.();
      try {
        const granted = await grantPermission(client, current, permission);
        permissions.push(granted);
        grants.push(granted);
        lastGrantKey = grantKey;
        strategy = "permission";
        performed = true;
      } catch (err) {
        if (!(err instanceof OpError) || err.code === "landed_other_pkg") throw err;
      }
      if (!performed) {
        throw new ExhaustedError(
          hooks.step,
          journal.forStep(hooks.step),
          observedOf(current),
          "could not tap the allow control on the system permission dialog",
        );
      }
    }

    // An unverified action behind an open IME usually needs BACK, not a scroll:
    // the keyboard covers the target and scroll would burn budget on the wrong
    // surface. One best-effort check per attempt; no IME keeps the rung order.
    if (
      !performed &&
      lastCode === "unverified" &&
      budgets.allowBack &&
      state.backs < budgets.maxBack &&
      recoveries < budgets.maxRecover
    ) {
      const imeBefore = await queryImeWindow(client);
      if (imeBefore.ok && imeBefore.bounds) {
        const imeStart = imeBefore.bounds;
        const before = await safeTree(client);
        budgets.countAction?.();
        try {
          await pressKey(client, "back");
          state.backs++;
          const after = await safeTree(client);
          const imeAfter = await queryImeWindow(client);
          const treeChanged =
            before !== null &&
            after !== null &&
            before.hash !== "" &&
            after.hash !== "" &&
            before.hash !== after.hash;
          // Disappearance only counts when the post-BACK query succeeded; a
          // failed query proves nothing, so the tree hash must carry the proof.
          const imeGone = imeAfter.ok && imeAfter.bounds === null;
          const imeMoved =
            imeAfter.ok && imeAfter.bounds !== null && !boundsOverlap(imeStart, imeAfter.bounds);
          if (treeChanged || imeGone || imeMoved) {
            strategy = "ime-back";
            performed = true;
          }
        } catch {
          // The back press failed; the normal ladder still gets its turn.
        }
      }
    }

    // One rung per retry, in contract order. A rung that cannot act is free;
    // `maxRecover` bounds rungs that actually perform an action.
    while (!performed && rungIndex < 5 && recoveries < budgets.maxRecover) {
      const rung = rungIndex++;
      if (rung === 0) {
        // A stable screen after an unverified action will not change by waiting.
        if (lastCode === "unverified") continue;
        await settle(client);
        strategy = "settle";
        performed = true;
        break;
      }
      if (rung === 1) {
        if (state.scrolls >= budgets.maxScroll) continue;
        const tree = await safeTree(client);
        if (!tree) continue;
        budgets.countAction?.();
        const scrolled = await scrollOnce(client, tree, budgets.within);
        if (!scrolled) continue;
        state.scrolls++;
        strategy = "scroll";
        performed = true;
        break;
      }
      if (rung === 2) {
        if (!budgets.allowBack || state.backs >= budgets.maxBack) continue;
        const before = await safeTree(client);
        budgets.countAction?.();
        try {
          await pressKey(client, "back");
        } catch {
          continue;
        }
        state.backs++;
        const after = await safeTree(client);
        if (before && after && before.hash !== "" && after.hash !== "" && before.hash === after.hash) continue;
        const leftOrigin =
          after !== null &&
          after.pkg !== "" &&
          ((budgets.originPkg !== undefined && budgets.originPkg !== "" && after.pkg !== budgets.originPkg) ||
            (budgets.originPkg === undefined && before !== null && before.pkg !== "" && after.pkg !== before.pkg));
        if (leftOrigin) {
          if (budgets.allowRelaunch && state.relaunches < budgets.maxRelaunch && hooks.relaunch) {
            state.relaunches++;
            try {
              await hooks.relaunch();
              strategy = "back+relaunch";
              performed = true;
              break;
            } catch (err) {
              if (isFatalRecoveryError(err)) throw err;
            }
          }
          continue;
        }
        strategy = "back";
        performed = true;
        break;
      }
      if (rung === 3) {
        if (!budgets.allowDismiss) continue;
        const tree = await safeTree(client);
        if (!tree) continue;
        // Permission dialogs are fail-closed here: never tap Deny (or any other
        // control) on a recognized permission package.
        if (isPermissionPackage(tree.pkg)) continue;
        budgets.countAction?.();
        const dismissed = await dismissDialog(client, tree);
        if (!dismissed) continue;
        strategy = "dismiss";
        performed = true;
        break;
      }
      if (rung === 4) {
        if (!budgets.allowRelaunch || state.relaunches >= budgets.maxRelaunch || !hooks.relaunch) continue;
        state.relaunches++;
        try {
          await hooks.relaunch();
        } catch (err) {
          if (isFatalRecoveryError(err)) throw err;
          continue;
        }
        strategy = "relaunch";
        performed = true;
        break;
      }
    }

    if (!performed) {
      const latest = (await safeTree(client)) ?? emptyTree();
      throw new ExhaustedError(hooks.step, journal.forStep(hooks.step), observedOf(latest), lastMessage);
    }
    // Permission grants are unbounded by design; maxRecover still bounds other rungs.
    if (strategy !== "permission") recoveries++;
    strategies.push(strategy);
  }
}

function errorCode(err: unknown): string {
  if (err instanceof OpError) return err.code;
  if (err instanceof Error && "code" in err && typeof err.code === "string") {
    return err.code;
  }
  return "error";
}

function emptyTree(): TreeInfo {
  return {
    pkg: "",
    activity: "",
    screen: { width: 0, height: 0 },
    rotation: 0,
    density: 1,
    ts: Date.now(),
    hash: "",
    root: {
      key: "0",
      idx: 0,
      depth: 0,
      sid: "",
      gid: "",
      cls: "",
      id: "",
      text: "",
      desc: "",
      pkg: "",
      bounds: [0, 0, 0, 0],
      clickable: false,
      longClickable: false,
      scrollable: false,
      editable: false,
      checkable: false,
      checked: false,
      selected: false,
      enabled: true,
      visible: true,
      focused: false,
      children: [],
    },
  };
}
