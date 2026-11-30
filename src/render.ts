// Human and machine renderings of a dumped tree. Human output goes to stderr;
// `--json`/`--flat` renderings are written to stdout by the CLI.
import type { TreeInfo, UiNode } from "./types.ts";

export function nodeLabel(node: UiNode): string {
  return node.text || node.desc || node.cls;
}

function flagsOf(node: UiNode): string {
  const flags: string[] = [];
  if (node.clickable) flags.push("clickable");
  if (node.longClickable) flags.push("longClickable");
  if (node.scrollable) flags.push("scrollable");
  if (node.editable) flags.push("editable");
  if (node.checked) flags.push("checked");
  if (!node.enabled) flags.push("disabled");
  if (!node.visible) flags.push("invisible");
  return flags.length ? ` [${flags.join(",")}]` : "";
}

function quote(value: string): string {
  return JSON.stringify(value);
}

function nodeLine(node: UiNode, indent = 0): string {
  const parts = [`${"  ".repeat(indent)}${node.key} ${node.cls}`];
  if (node.id) parts.push(`#${node.id}`);
  if (node.text) parts.push(quote(node.text));
  if (node.desc) parts.push(`~${quote(node.desc)}`);
  parts.push(`[${node.bounds.join(",")}]`);
  return parts.join(" ") + flagsOf(node);
}

export function renderTree(tree: TreeInfo, opts: { depth?: number } = {}): string {
  const lines: string[] = [];
  const walk = (node: UiNode, level: number): void => {
    lines.push(nodeLine(node, level));
    if (opts.depth !== undefined && level + 1 >= opts.depth) return;
    for (const child of node.children) walk(child, level + 1);
  };
  walk(tree.root, 0);
  return lines.join("\n") + "\n";
}

function tsv(value: string): string {
  return value.replace(/[\t\r\n]+/g, " ");
}

/** One node per line, tab-separated: key cls id text desc bounds flags. */
export function renderFlat(tree: TreeInfo): string {
  const lines: string[] = [];
  const walk = (node: UiNode): void => {
    lines.push(
      [
        node.key,
        tsv(node.cls),
        tsv(node.id),
        tsv(node.text),
        tsv(node.desc),
        node.bounds.join(","),
        flagsOf(node).trim().replace(/^\[|\]$/g, ""),
      ].join("\t"),
    );
    for (const child of node.children) walk(child);
  };
  walk(tree.root);
  return lines.join("\n") + "\n";
}

export interface NodeChange {
  key: string;
  before: string;
  after: string;
}

export interface TreeDiff {
  added: UiNode[];
  removed: UiNode[];
  changed: NodeChange[];
}

function collect(root: UiNode, into: Map<string, UiNode>): void {
  into.set(root.key, root);
  for (const child of root.children) collect(child, into);
}

function stateOf(node: UiNode): string {
  return [node.text, node.desc, node.cls, node.checked, node.enabled, node.visible].join("\u0000");
}

export function diffTrees(before: TreeInfo, after: TreeInfo): TreeDiff {
  const oldNodes = new Map<string, UiNode>();
  const newNodes = new Map<string, UiNode>();
  collect(before.root, oldNodes);
  collect(after.root, newNodes);
  const added: UiNode[] = [];
  const removed: UiNode[] = [];
  const changed: NodeChange[] = [];
  for (const [key, node] of newNodes) {
    const previous = oldNodes.get(key);
    if (!previous) {
      added.push(node);
      continue;
    }
    if (stateOf(previous) !== stateOf(node)) {
      changed.push({ key, before: nodeLabel(previous), after: nodeLabel(node) });
    }
  }
  for (const [key, node] of oldNodes) {
    if (!newNodes.has(key)) removed.push(node);
  }
  return { added, removed, changed };
}
