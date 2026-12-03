// Compact screen maps: a flat, capped list of interactive nodes with a single
// usable label each, so an agent can pick a stable `key` without reading the
// whole accessibility tree.
import { createHash } from "node:crypto";
// @ts-ignore shared/selector.js ships without TypeScript declarations.
import AxSelectRaw from "../shared/selector.js";
import type { Bounds, Role, TreeInfo, UiNode } from "./types.ts";

// shared/selector.js is ES5 and ships without declarations; the export shape is
// pinned by tests/selector-relations.test.ts.
interface RoleApi {
  roleOf(node: UiNode): Role;
}
const sharedSelector = AxSelectRaw as unknown as RoleApi;

/** Normalized role for a node, as used by the shared selector/matcher. */
export function roleOf(node: UiNode): Role {
  return sharedSelector.roleOf(node);
}

export interface BriefNode {
  key: string;
  sid: string;
  gid: string;
  cls: string;
  role: Role;
  text: string;
  desc: string;
  label: string;
  bounds: Bounds;
  clickable: boolean;
  longClickable: boolean;
  editable: boolean;
  scrollable: boolean;
  checked: boolean;
  enabled: boolean;
  focused: boolean;
  /** True when a preloaded node lies outside the screen or its nearest scrollable viewport. */
  offscreen: boolean;
}

export interface ScreenInfo {
  pkg: string;
  activity: string;
  /** Advisory 12-hex id: sha1(pkg|activity|sorted top-level interactive gids). */
  screenId: string;
  screen: { width: number; height: number };
  rotation: number;
  ts: number;
  nodes: BriefNode[];
  total: number;
  truncated: boolean;
}

export interface ScreenOptions {
  all?: boolean;
  max?: number;
}

/** First non-empty text/desc in document order among the node and its descendants. */
function labelOf(node: UiNode): string {
  if (node.text) return node.text;
  if (node.desc) return node.desc;
  for (const child of node.children) {
    const label = labelOf(child);
    if (label) return label;
  }
  return "";
}

export function toBriefNode(node: UiNode, offscreen = false): BriefNode {
  return {
    key: node.key,
    sid: node.sid,
    gid: node.gid,
    cls: node.cls,
    role: roleOf(node),
    text: node.text,
    desc: node.desc,
    label: labelOf(node),
    bounds: node.bounds,
    clickable: node.clickable,
    longClickable: node.longClickable,
    editable: node.editable,
    scrollable: node.scrollable,
    checked: node.checked,
    enabled: node.enabled,
    focused: node.focused,
    offscreen,
  };
}

/** Intersection of two rectangles; callers treat non-positive extents as empty. */
export function intersectClip(clip: Bounds, bounds: Bounds): Bounds {
  return [
    Math.max(clip[0], bounds[0]),
    Math.max(clip[1], bounds[1]),
    Math.min(clip[2], bounds[2]),
    Math.min(clip[3], bounds[3]),
  ];
}

/** True when both rectangles have positive area and overlap with positive area. */
export function isBoundsVisible(bounds: Bounds, clip: Bounds): boolean {
  return (
    bounds[2] > bounds[0] &&
    bounds[3] > bounds[1] &&
    clip[2] > clip[0] &&
    clip[3] > clip[1] &&
    bounds[0] < clip[2] &&
    bounds[2] > clip[0] &&
    bounds[1] < clip[3] &&
    bounds[3] > clip[1]
  );
}

export const DEFAULT_MAX_NODES = 80;

function topLevelInteractiveGids(root: UiNode): string[] {
  const gids: string[] = [];
  const walk = (node: UiNode, interactiveAncestor: boolean): void => {
    const self = node.clickable || node.longClickable || node.editable || node.scrollable;
    if (self && !interactiveAncestor) gids.push(node.gid);
    for (const child of node.children) walk(child, interactiveAncestor || self);
  };
  walk(root, false);
  return Array.from(new Set(gids)).sort();
}

export function screenIdOf(tree: TreeInfo): string {
  const gids = topLevelInteractiveGids(tree.root);
  return createHash("sha1")
    .update(`${tree.pkg}|${tree.activity}|${gids.join(",")}`)
    .digest("hex")
    .slice(0, 12);
}

export function buildScreen(tree: TreeInfo, opts: ScreenOptions = {}): ScreenInfo {
  const all = opts.all === true;
  const max = Math.max(0, opts.max ?? DEFAULT_MAX_NODES);
  const picked: { node: UiNode; offscreen: boolean }[] = [];
  const screenClip: Bounds = [0, 0, tree.screen.width, tree.screen.height];
  const walk = (node: UiNode, clip: Bounds): void => {
    if (all || node.clickable || node.longClickable || node.editable || node.scrollable) {
      // Positive-area rects only; touching a clip edge does not count as visible.
      picked.push({ node, offscreen: !isBoundsVisible(node.bounds, clip) });
    }
    const childClip: Bounds = node.scrollable ? intersectClip(clip, node.bounds) : clip;
    for (const child of node.children) walk(child, childClip);
  };
  walk(tree.root, screenClip);
  const truncated = picked.length > max;
  const visible = picked.filter((entry) => !entry.offscreen);
  const offscreen = picked.filter((entry) => entry.offscreen);
  return {
    pkg: tree.pkg,
    activity: tree.activity,
    screenId: screenIdOf(tree),
    screen: tree.screen,
    rotation: tree.rotation,
    ts: tree.ts,
    nodes: [...visible, ...offscreen].slice(0, max).map(({ node, offscreen }) => toBriefNode(node, offscreen)),
    total: picked.length,
    truncated,
  };
}

function flagsOf(node: BriefNode): string {
  const flags: string[] = [];
  if (node.clickable) flags.push("clickable");
  if (node.longClickable) flags.push("longClickable");
  if (node.editable) flags.push("editable");
  if (node.scrollable) flags.push("scrollable");
  if (node.checked) flags.push("checked");
  if (node.offscreen) flags.push("offscreen");
  if (!node.enabled) flags.push("disabled");
  return flags.join(",");
}

/** First line is `screenId=<id>`; then one line per node: key cls [label] [flags] [bounds]. */
export function renderScreen(info: ScreenInfo): string {
  const lines = [`screenId=${info.screenId}`];
  for (const node of info.nodes) {
    const flags = flagsOf(node);
    lines.push(`${node.key} ${node.cls} [${node.label}]${flags ? ` [${flags}]` : ""} [${node.bounds.join(",")}]`);
  }
  if (info.truncated) lines.push(`... truncated to ${info.nodes.length} nodes`);
  return lines.join("\n") + "\n";
}
