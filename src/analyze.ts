// Whole-screen analysis and flow generation for agents.
// `ax inspect --query` reports every node that matches a word (and descendants of a
// matching container) with selector candidates checked by the real matcher.
// `ax auto` consumes the same resolver for deterministic execution.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BridgeClient } from "./client.ts";
import { dumpTree } from "./ops.ts";
import { roleOf } from "./screen.ts";
import { AxSelect } from "./select.ts";
import type { Bounds, Condition, Flow, Role, Selector, TreeInfo, UiNode } from "./types.ts";

export type PlanAction = "click" | "type" | "long" | "scroll" | "none";
export type CandidateKind = "id" | "desc" | "text" | "clsText" | "boundsInside";

export interface AnalyzeOptions {
  query?: string;
  depth?: number;
  all?: boolean;
  /** Compute role+anchor `relativeHints` (default true; callers that ignore them pass false). */
  hints?: boolean;
  /** Compute summary aggregates (`counts`, `interactiveNodes`, `editableNodes`, `duplicates`); default true. */
  summary?: boolean;
}

export interface SelectorCandidate {
  kind: CandidateKind;
  sel: Selector;
  unique: boolean;
  count: number;
}

export interface NodeRef {
  key: string;
  cls: string;
  role: Role;
  label: string;
  bounds: Bounds;
}

export interface NodeFlags {
  clickable: boolean;
  longClickable: boolean;
  editable: boolean;
  scrollable: boolean;
  checked: boolean;
  enabled: boolean;
}

export interface MatchInfo {
  key: string;
  sid: string;
  cls: string;
  role: Role;
  id: string;
  text: string;
  desc: string;
  label: string;
  bounds: Bounds;
  flags: NodeFlags;
  matchedBy: "self" | "ancestor";
  ancestors: NodeRef[];
  candidates: SelectorCandidate[];
  recommended: Selector | null;
  recommendedKind: CandidateKind | null;
  actionHint: PlanAction;
  targetKey: string;
  warnings: string[];
  /** Role + relative-anchor selectors suggested when the target has no id/desc. */
  relativeHints: Selector[];
}

export interface ClassCount {
  cls: string;
  count: number;
}

export interface DepthCount {
  depth: number;
  count: number;
}

export interface DuplicateLabel {
  label: string;
  count: number;
  keys: string[];
}

export interface AnalyzeResult {
  mode: "summary" | "analyze";
  query: string | null;
  pkg: string;
  activity: string;
  hash: string;
  screen: { width: number; height: number };
  rotation: number;
  nodes: number;
  interactive: number;
  editable: number;
  matched: number;
  matches: MatchInfo[];
  interactiveNodes: NodeRef[];
  editableNodes: NodeRef[];
  counts: { byDepth: DepthCount[]; byClass: ClassCount[] };
  duplicates: DuplicateLabel[];
}

interface WalkEntry {
  node: UiNode;
  /** Ancestor chain, root first; materialized on first access and then reused. */
  readonly ancestors: UiNode[];
  depth: number;
}

const CANDIDATE_ORDER: readonly CandidateKind[] = ["id", "desc", "text", "clsText", "boundsInside"];

function labelOf(node: UiNode): string {
  return node.text || node.desc;
}

function walk(root: UiNode): WalkEntry[] {
  const entries: WalkEntry[] = [];
  const parents: number[] = [];
  const chains = new Map<number, UiNode[]>();
  const stack: { node: UiNode; depth: number; parent: number }[] = [{ node: root, depth: 0, parent: -1 }];
  while (stack.length > 0) {
    const { node, depth, parent } = stack.pop()!;
    const index = entries.length;
    parents.push(parent);
    entries.push({
      node,
      depth,
      get ancestors(): UiNode[] {
        const cached = chains.get(index);
        if (cached) return cached;
        const chain: UiNode[] = [];
        for (let at = parent; at >= 0; at = parents[at]!) chain.push(entries[at]!.node);
        chain.reverse();
        chains.set(index, chain);
        return chain;
      },
    });
    for (let i = node.children.length - 1; i >= 0; i--) {
      stack.push({ node: node.children[i]!, depth: depth + 1, parent: index });
    }
  }
  return entries;
}

function nodeRef(node: UiNode): NodeRef {
  return { key: node.key, cls: node.cls, role: roleOf(node), label: labelOf(node), bounds: node.bounds };
}

function countMatches(root: UiNode, sel: Selector): number {
  return AxSelect.find(root, sel, { limit: 1000 }).length;
}

function candidate(root: UiNode, kind: CandidateKind, cond: Condition): SelectorCandidate {
  const sel: Selector = [cond];
  const count = countMatches(root, sel);
  return { kind, sel, unique: count === 1, count };
}

function candidatesFor(root: UiNode, node: UiNode): SelectorCandidate[] {
  const out: SelectorCandidate[] = [];
  if (node.id) out.push(candidate(root, "id", { id: node.id }));
  if (node.desc) out.push(candidate(root, "desc", { desc: node.desc }));
  if (node.text) out.push(candidate(root, "text", { text: node.text }));
  if (node.cls && node.text) out.push(candidate(root, "clsText", { cls: node.cls, text: node.text }));
  out.push(candidate(root, "boundsInside", { boundsInside: node.bounds }));
  return out;
}

interface Recommendation {
  candidates: SelectorCandidate[];
  recommended: Selector | null;
  kind: CandidateKind | null;
  unique: boolean;
  warnings: string[];
}

function recommendCandidates(candidates: SelectorCandidate[]): Recommendation {
  for (const kind of CANDIDATE_ORDER) {
    const found = candidates.find((entry) => entry.kind === kind && entry.unique);
    if (found) return { candidates, recommended: found.sel, kind, unique: true, warnings: [] };
  }
  const fallback = candidates.find((entry) => entry.kind === "boundsInside") ?? candidates[0] ?? null;
  if (!fallback) {
    return { candidates, recommended: null, kind: null, unique: false, warnings: ["no selector candidate"] };
  }
  return {
    candidates,
    recommended: fallback.sel,
    kind: fallback.kind,
    unique: false,
    warnings: [`${fallback.kind} selector matches ${fallback.count} nodes`],
  };
}

function firstLabeledChild(node: UiNode): UiNode | null {
  for (const child of node.children) {
    if (child.text || child.desc) return child;
  }
  for (const child of node.children) {
    const found = firstLabeledChild(child);
    if (found) return found;
  }
  return null;
}

/** Adds labels from the matched node and the target's first child, so a bare
 * container can still be selected by the text the user actually saw. */
function relatedCandidates(
  root: UiNode,
  target: UiNode,
  matched: UiNode,
  existing: SelectorCandidate[],
): SelectorCandidate[] {
  const conditions: { kind: CandidateKind; cond: Condition }[] = [];
  const addNode = (node: UiNode | null): void => {
    if (!node) return;
    if (node.text) conditions.push({ kind: "text", cond: { text: node.text } });
    if (node.desc) conditions.push({ kind: "desc", cond: { desc: node.desc } });
    if (node.cls && node.text) conditions.push({ kind: "clsText", cond: { cls: node.cls, text: node.text } });
  };
  addNode(matched);
  addNode(firstLabeledChild(target));
  const out: SelectorCandidate[] = [];
  for (const entry of conditions) {
    const sel: Selector = [entry.cond];
    const duplicate = [...existing, ...out].some((candidateEntry) => JSON.stringify(candidateEntry.sel) === JSON.stringify(sel));
    if (!duplicate) out.push(candidate(root, entry.kind, entry.cond));
  }
  return out;
}

function recommendForTarget(root: UiNode, target: UiNode, matched: UiNode): Recommendation {
  const base = candidatesFor(root, target);
  return recommendCandidates([...base, ...relatedCandidates(root, target, matched, base)]);
}

type RelationSide = "rightOf" | "leftOf" | "above" | "below";

function centerOfBounds(b: Bounds): [number, number] {
  return [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
}

function anchorCondition(node: UiNode): Condition | null {
  if (node.id) return { id: node.id };
  if (node.desc) return { desc: node.desc };
  if (node.text) return { text: node.text };
  return null;
}

function relationSide(target: UiNode, anchor: UiNode): RelationSide | null {
  const [tx, ty] = centerOfBounds(target.bounds);
  const [ax, ay] = centerOfBounds(anchor.bounds);
  const dx = tx - ax;
  const dy = ty - ay;
  if (dx === 0 && dy === 0) return null;
  if (Math.abs(dx) >= Math.abs(dy)) return dx > 0 ? "rightOf" : "leftOf";
  return dy > 0 ? "below" : "above";
}

function hintSelector(target: UiNode, anchor: Condition, side: RelationSide): Selector {
  const condition: Condition = { role: roleOf(target) };
  if (side === "rightOf") condition.rightOf = anchor;
  else if (side === "leftOf") condition.leftOf = anchor;
  else if (side === "above") condition.above = anchor;
  else condition.below = anchor;
  return [condition];
}

/** Unique role+anchor selectors for a target that has no id/desc of its own. */
function relativeHintsFor(root: UiNode, target: UiNode): Selector[] {
  if (target.id || target.desc) return [];
  const [tx, ty] = centerOfBounds(target.bounds);
  const anchors = walk(root)
    .filter((entry) => entry.node !== target && anchorCondition(entry.node) !== null)
    .sort((a, b) => {
      const [ax, ay] = centerOfBounds(a.node.bounds);
      const [bx, by] = centerOfBounds(b.node.bounds);
      return (ax - tx) ** 2 + (ay - ty) ** 2 - ((bx - tx) ** 2 + (by - ty) ** 2);
    })
    .slice(0, 12);
  const hints: Selector[] = [];
  for (const entry of anchors) {
    const anchor = anchorCondition(entry.node);
    if (!anchor) continue;
    const side = relationSide(target, entry.node);
    if (!side) continue;
    const selector = hintSelector(target, anchor, side);
    const found = AxSelect.find(root, selector, { limit: 2 });
    if (found.length === 1 && found[0]?.node === target) {
      const key = JSON.stringify(selector);
      if (!hints.some((existing) => JSON.stringify(existing) === key)) hints.push(selector);
      if (hints.length >= 2) break;
    }
  }
  return hints;
}

function actionHintFor(node: UiNode): PlanAction {
  if (node.editable) return "type";
  if (node.scrollable && !node.clickable) return "scroll";
  return "click";
}

function nearestSelfOrAncestor(entry: WalkEntry, accept: (node: UiNode) => boolean): UiNode | null {
  const chain = [...entry.ancestors, entry.node];
  for (let i = chain.length - 1; i >= 0; i--) {
    const node = chain[i];
    if (node && accept(node)) return node;
  }
  return null;
}

function firstDescendant(node: UiNode, accept: (node: UiNode) => boolean): UiNode | null {
  for (const child of node.children) {
    if (accept(child)) return child;
    const deeper = firstDescendant(child, accept);
    if (deeper) return deeper;
  }
  return null;
}

function targetForAction(entry: WalkEntry, action: PlanAction): { node: UiNode; warnings: string[] } {
  if (action === "type") {
    const target =
      nearestSelfOrAncestor(entry, (node) => node.editable) ??
      firstDescendant(entry.node, (node) => node.editable);
    return target
      ? { node: target, warnings: [] }
      : { node: entry.node, warnings: ["no editable node for type"] };
  }
  if (action === "scroll") {
    const target =
      nearestSelfOrAncestor(entry, (node) => node.scrollable) ??
      firstDescendant(entry.node, (node) => node.scrollable);
    return target
      ? { node: target, warnings: [] }
      : { node: entry.node, warnings: ["no scrollable node for scroll"] };
  }
  if (action === "long") {
    const target = nearestSelfOrAncestor(entry, (node) => node.clickable || node.longClickable);
    return target
      ? { node: target, warnings: [] }
      : { node: entry.node, warnings: ["no clickable ancestor; using coordinate tap"] };
  }
  const target = nearestSelfOrAncestor(entry, (node) => node.clickable);
  return target ? { node: target, warnings: [] } : { node: entry.node, warnings: [] };
}

export interface ResolvedTarget {
  key: string;
  node: UiNode;
  selector: Selector;
  kind: CandidateKind;
  unique: boolean;
  candidates: SelectorCandidate[];
  warnings: string[];
}

/** Resolves the action target for a match key and its selector in the current tree. */
export function resolveTarget(tree: TreeInfo, matchKey: string, action: PlanAction): ResolvedTarget | null {
  const entry = walk(tree.root).find((candidateEntry) => candidateEntry.node.key === matchKey);
  if (!entry) return null;
  const target = targetForAction(entry, action);
  const recommendation = recommendForTarget(tree.root, target.node, entry.node);
  if (!recommendation.recommended || !recommendation.kind) return null;
  return {
    key: target.node.key,
    node: target.node,
    selector: recommendation.recommended,
    kind: recommendation.kind,
    unique: recommendation.unique,
    candidates: recommendation.candidates,
    warnings: [...target.warnings, ...recommendation.warnings],
  };
}

function duplicateLabels(entries: WalkEntry[]): DuplicateLabel[] {
  const groups = new Map<string, string[]>();
  for (const entry of entries) {
    const label = labelOf(entry.node);
    if (!label) continue;
    const keys = groups.get(label);
    if (keys) keys.push(entry.node.key);
    else groups.set(label, [entry.node.key]);
  }
  const out: DuplicateLabel[] = [];
  for (const [label, keys] of groups) {
    if (keys.length > 1) out.push({ label, count: keys.length, keys });
  }
  return out.sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

/** Pure analysis over an already fetched tree. */
export function analyzeTree(tree: TreeInfo, opts: AnalyzeOptions = {}): AnalyzeResult {
  const entries = walk(tree.root);
  const full = opts.summary !== false;
  const query = opts.query;
  const needle = query === undefined ? "" : query.trim().toLowerCase();
  const selfMatched = new Set<string>();
  if (needle !== "") {
    for (const entry of entries) {
      const node = entry.node;
      const haystack = [node.text, node.desc, node.id, node.cls, labelOf(node)];
      if (haystack.some((value) => value.toLowerCase().includes(needle))) selfMatched.add(node.key);
    }
  }

  const byClass = new Map<string, number>();
  const byDepth = new Map<number, number>();
  const interactiveNodes: NodeRef[] = [];
  const editableNodes: NodeRef[] = [];
  let interactive = 0;
  let editable = 0;
  for (const entry of entries) {
    const node = entry.node;
    const isInteractive = node.clickable || node.longClickable || node.scrollable || node.editable;
    if (isInteractive) interactive++;
    if (node.editable) editable++;
    if (!full) continue;
    byClass.set(node.cls, (byClass.get(node.cls) ?? 0) + 1);
    byDepth.set(entry.depth, (byDepth.get(entry.depth) ?? 0) + 1);
    if (isInteractive) interactiveNodes.push(nodeRef(node));
    if (node.editable) editableNodes.push(nodeRef(node));
  }

  const matches: MatchInfo[] = [];
  if (needle !== "") {
    const byKey = new Map<string, WalkEntry>();
    for (const entry of entries) byKey.set(entry.node.key, entry);
    for (const entry of entries) {
      let matchedBy: "self" | "ancestor" | null = null;
      if (selfMatched.has(entry.node.key)) matchedBy = "self";
      else if (entry.ancestors.some((ancestor) => selfMatched.has(ancestor.key))) matchedBy = "ancestor";
      if (!matchedBy) continue;
      const node = entry.node;
      const hint = actionHintFor(node);
      const target = targetForAction(entry, hint);
      const targetEntry = target.node.key === node.key ? entry : byKey.get(target.node.key) ?? entry;
      const recommendation = recommendForTarget(tree.root, target.node, entry.node);
      matches.push({
        key: node.key,
        sid: node.sid,
        cls: node.cls,
        role: roleOf(node),
        id: node.id,
        text: node.text,
        desc: node.desc,
        label: labelOf(node),
        bounds: node.bounds,
        flags: {
          clickable: node.clickable,
          longClickable: node.longClickable,
          editable: node.editable,
          scrollable: node.scrollable,
          checked: node.checked,
          enabled: node.enabled,
        },
        matchedBy,
        ancestors: (targetEntry === entry ? entry.ancestors : targetEntry.ancestors).map(nodeRef),
        candidates: recommendation.candidates,
        recommended: recommendation.recommended,
        recommendedKind: recommendation.kind,
        actionHint: hint,
        targetKey: target.node.key,
        warnings: [...target.warnings, ...recommendation.warnings],
        relativeHints: opts.hints === false ? [] : relativeHintsFor(tree.root, target.node),
      });
    }
  }

  return {
    mode: needle === "" ? "summary" : "analyze",
    query: needle === "" ? null : query ?? null,
    pkg: tree.pkg,
    activity: tree.activity,
    hash: tree.hash,
    screen: tree.screen,
    rotation: tree.rotation,
    nodes: entries.length,
    interactive,
    editable,
    matched: matches.length,
    matches,
    interactiveNodes,
    editableNodes,
    counts: {
      byDepth: full
        ? [...byDepth.entries()]
            .map(([depth, count]) => ({ depth, count }))
            .sort((a, b) => a.depth - b.depth)
        : [],
      byClass: full
        ? [...byClass.entries()]
            .map(([cls, count]) => ({ cls, count }))
            .sort((a, b) => b.count - a.count || a.cls.localeCompare(b.cls))
        : [],
    },
    duplicates: full ? duplicateLabels(entries) : [],
  };
}

/** Fetches the whole screen and analyzes it. */
export async function analyzeScreen(
  client: BridgeClient,
  opts: AnalyzeOptions = {},
): Promise<{ tree: TreeInfo; result: AnalyzeResult }> {
  const tree = await dumpTree(client, {
    visibleOnly: opts.all !== true,
    ...(opts.depth === undefined ? {} : { depth: opts.depth }),
  });
  return { tree, result: analyzeTree(tree, opts) };
}

export interface TempFlow {
  path: string;
  dir: string;
}

/** Writes a flow to a fresh directory under the OS temp dir. */
export function writeTempFlow(flow: Flow): TempFlow {
  const dir = mkdtempSync(join(tmpdir(), "axui-analyze-"));
  const path = join(dir, "flow.json");
  writeFileSync(path, JSON.stringify(flow, null, 2) + "\n");
  return { path, dir };
}

function flagsText(flags: NodeFlags): string {
  const out: string[] = [];
  if (flags.clickable) out.push("clickable");
  if (flags.editable) out.push("editable");
  if (flags.scrollable) out.push("scrollable");
  if (flags.checked) out.push("checked");
  if (!flags.enabled) out.push("disabled");
  return out.join(",");
}

function refLine(ref: NodeRef): string {
  return `${ref.key} ${ref.cls} [${ref.label}] [${ref.bounds.join(",")}]`;
}

/** Compact human rendering. */
export function renderAnalyze(result: AnalyzeResult): string {
  const lines: string[] = [];
  lines.push(`${result.pkg} ${result.activity} hash ${result.hash}`);
  lines.push(
    `nodes ${result.nodes} interactive ${result.interactive} editable ${result.editable} duplicates ${result.duplicates.length}`,
  );
  if (result.mode === "summary") {
    lines.push("by class:");
    for (const entry of result.counts.byClass) lines.push(`  ${entry.count} ${entry.cls}`);
    lines.push("by depth:");
    for (const entry of result.counts.byDepth) lines.push(`  ${entry.depth}: ${entry.count}`);
    if (result.interactiveNodes.length > 0) {
      lines.push("interactive:");
      for (const node of result.interactiveNodes) lines.push(`  ${refLine(node)}`);
    }
    if (result.editableNodes.length > 0) {
      lines.push("editable:");
      for (const node of result.editableNodes) lines.push(`  ${refLine(node)}`);
    }
    for (const duplicate of result.duplicates) {
      lines.push(`duplicate [${duplicate.label}] x${duplicate.count}: ${duplicate.keys.join(", ")}`);
    }
    return lines.join("\n") + "\n";
  }
  lines.push(`matches ${result.matched} for ${JSON.stringify(result.query)}`);
  for (const match of result.matches) {
    const flags = flagsText(match.flags);
    lines.push(
      `${match.key} ${match.cls} [${match.label}]${flags ? ` [${flags}]` : ""} [${match.bounds.join(",")}] ${match.matchedBy}`,
    );
    if (match.recommended) {
      const uniqueness = match.candidates.find((entry) => entry.kind === match.recommendedKind)?.unique
        ? "unique"
        : "not unique";
      lines.push(
        `  use ${match.recommendedKind} ${JSON.stringify(match.recommended)} (${uniqueness}) hint ${match.actionHint} target ${match.targetKey}`,
      );
    }
    if (match.ancestors.length > 0) {
      lines.push(`  path ${match.ancestors.map(refLine).join(" > ")}`);
    }
    for (const hint of match.relativeHints) lines.push(`  hint ${JSON.stringify(hint)}`);
    for (const warning of match.warnings) lines.push(`  warning: ${warning}`);
  }
  return lines.join("\n") + "\n";
}
