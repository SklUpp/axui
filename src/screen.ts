// Compact screen maps: a flat, capped list of interactive nodes with a single
// usable label each, so an agent can pick a stable `key` without reading the
// whole accessibility tree.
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
}

export interface ScreenInfo {
  pkg: string;
  activity: string;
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

export function toBriefNode(node: UiNode): BriefNode {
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
  };
}

export const DEFAULT_MAX_NODES = 80;

export function buildScreen(tree: TreeInfo, opts: ScreenOptions = {}): ScreenInfo {
  const all = opts.all === true;
  const max = Math.max(0, opts.max ?? DEFAULT_MAX_NODES);
  const picked: UiNode[] = [];
  const walk = (node: UiNode): void => {
    if (all || node.clickable || node.longClickable || node.editable || node.scrollable) picked.push(node);
    for (const child of node.children) walk(child);
  };
  walk(tree.root);
  const truncated = picked.length > max;
  return {
    pkg: tree.pkg,
    activity: tree.activity,
    screen: tree.screen,
    rotation: tree.rotation,
    ts: tree.ts,
    nodes: picked.slice(0, max).map(toBriefNode),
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
  if (!node.enabled) flags.push("disabled");
  return flags.join(",");
}

/** One line per node: key cls [label] [flags] [bounds]. */
export function renderScreen(info: ScreenInfo): string {
  const lines = info.nodes.map((node) => {
    const flags = flagsOf(node);
    return `${node.key} ${node.cls} [${node.label}]${flags ? ` [${flags}]` : ""} [${node.bounds.join(",")}]`;
  });
  if (info.truncated) lines.push(`... truncated to ${info.nodes.length} nodes`);
  return lines.join("\n") + "\n";
}
