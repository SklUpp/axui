// Selector construction from CLI flags/shorthand plus a typed facade over
// shared/selector.js (ES5 CJS, shared with AutoX.js). Contract: docs/PROTOCOL.md §3.
// @ts-ignore shared/selector.js ships without TypeScript declarations.
import AxSelectRaw from "../shared/selector.js";
import type { Bounds, Condition, Selector, TreeInfo, UiNode } from "./types.ts";
import { numberList, UsageError, type Flag } from "./args.ts";

export interface SelectorEntry {
  node: UiNode;
  key: string;
  depth: number;
  ancestors: UiNode[];
}

export interface ClickTarget {
  node: UiNode;
  byCoord: boolean;
  point: [number, number] | null;
}

interface SelectorApi {
  find(root: UiNode, selector: Selector, opts?: { limit?: number }): SelectorEntry[];
  first(root: UiNode, selector: Selector): SelectorEntry | null;
  clickTarget(entry: SelectorEntry): ClickTarget | null;
  editableTarget(entry: SelectorEntry): UiNode | null;
  matches(node: UiNode, selector: Selector, depth?: number): boolean;
  boundsOf(node: UiNode): Bounds;
  centerOf(bounds: Bounds): [number, number];
}

export const AxSelect = AxSelectRaw as unknown as SelectorApi;

/**
 * True when any node's text or desc contains the needle. Text and desc are
 * joined with a newline, so a needle spanning them also matches.
 */
export function treeContainsText(node: UiNode, needle: string): boolean {
  if (`${node.text}\n${node.desc}`.includes(needle)) return true;
  for (const child of node.children) {
    if (treeContainsText(child, needle)) return true;
  }
  return false;
}

export function treeFromValue(value: unknown): TreeInfo {
  if (!value || typeof value !== "object") throw new Error("tree op returned no value");
  const rec = value as Record<string, unknown>;
  if (typeof rec.pkg !== "string" || !rec.root || typeof rec.root !== "object") {
    throw new Error("tree op returned a malformed value");
  }
  const tree = value as TreeInfo;
  // Protocol v2 bridges omit hash/sid/focused; normalize so the rest of the
  // client can treat every tree as v3-shaped.
  if (typeof tree.hash !== "string") tree.hash = "";
  if (tree.delta && typeof tree.delta === "object") {
    if (!Array.isArray(tree.delta.added)) tree.delta.added = [];
    if (!Array.isArray(tree.delta.removed)) tree.delta.removed = [];
  }
  const normalize = (node: UiNode): void => {
    if (typeof node.sid !== "string") node.sid = "";
    if (typeof node.gid !== "string") node.gid = "";
    if (typeof node.focused !== "boolean") node.focused = false;
    const children = Array.isArray(node.children) ? node.children : [];
    node.children = children;
    for (const child of children) normalize(child);
  };
  normalize(tree.root);
  return tree;
}

type FieldKind = "string" | "regex" | "bool" | "number" | "bounds";

interface FieldSpec {
  field: keyof Condition;
  kind: FieldKind;
}

const FIELDS: Readonly<Record<string, FieldSpec>> = {
  text: { field: "text", kind: "string" },
  "text-contains": { field: "textContains", kind: "string" },
  "text-regex": { field: "textMatches", kind: "regex" },
  id: { field: "id", kind: "string" },
  "id-contains": { field: "idContains", kind: "string" },
  desc: { field: "desc", kind: "string" },
  "desc-contains": { field: "descContains", kind: "string" },
  cls: { field: "cls", kind: "string" },
  role: { field: "role", kind: "string" },
  pkg: { field: "pkg", kind: "string" },
  clickable: { field: "clickable", kind: "bool" },
  scrollable: { field: "scrollable", kind: "bool" },
  editable: { field: "editable", kind: "bool" },
  checked: { field: "checked", kind: "bool" },
  enabled: { field: "enabled", kind: "bool" },
  bounds: { field: "boundsContains", kind: "bounds" },
  inside: { field: "boundsInside", kind: "bounds" },
  "area-min": { field: "areaMin", kind: "number" },
  "area-max": { field: "areaMax", kind: "number" },
  depth: { field: "depth", kind: "number" },
};

function conditionValue(name: string, spec: FieldSpec, raw: string | true): Condition {
  const out: Condition = {};
  let value: string | number | boolean | Bounds = "";
  switch (spec.kind) {
    case "string":
      if (raw === true) throw new UsageError(`--${name} needs a value`);
      value = raw;
      break;
    case "regex":
      if (raw === true) throw new UsageError(`--${name} needs a value`);
      try {
        new RegExp(raw);
      } catch {
        throw new UsageError(`--${name} is not a valid regular expression`);
      }
      value = raw;
      break;
    case "bool":
      if (raw === true || raw === "true" || raw === "1") value = true;
      else if (raw === "false" || raw === "0") value = false;
      else throw new UsageError(`--${name} takes no value`);
      break;
    case "number": {
      if (raw === true) throw new UsageError(`--${name} needs a value`);
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0) throw new UsageError(`--${name} must be a non-negative number`);
      value = n;
      break;
    }
    case "bounds": {
      if (raw === true) throw new UsageError(`--${name} needs L,T,R,B`);
      const [l, t, r, b] = numberList(raw, name, 4);
      if (l === undefined || t === undefined || r === undefined || b === undefined || r < l || b < t) {
        throw new UsageError(`--${name} expects L,T,R,B with R>=L and B>=T`);
      }
      value = [l, t, r, b];
      break;
    }
  }
  Object.assign(out, { [spec.field]: value });
  return out;
}

/** Splits selector flags out of a parsed flag list; `--or` starts a new AND-group. */
export function buildSelector(flags: Flag[]): { selector: Selector; rest: Flag[] } {
  const groups: Condition[] = [];
  let current: Condition | null = null;
  const rest: Flag[] = [];
  for (const flag of flags) {
    if (flag.name === "or") {
      if (flag.value !== true) throw new UsageError("--or takes no value");
      if (current === null) throw new UsageError("--or must follow a condition");
      current = null;
      continue;
    }
    const spec = FIELDS[flag.name];
    if (!spec) {
      rest.push(flag);
      continue;
    }
    if (current === null) {
      current = {};
      groups.push(current);
    }
    Object.assign(current, conditionValue(flag.name, spec, flag.value));
  }
  if (current === null && groups.length > 0) throw new UsageError("--or must be followed by a condition");
  return { selector: groups, rest };
}

export function shorthandSelector(positionals: string[]): Selector {
  return positionals.map((raw): Condition => {
    if (raw === "") throw new UsageError("empty positional selector");
    if (raw.startsWith("#")) {
      const id = raw.slice(1);
      if (!id) throw new UsageError("empty #id");
      return { id };
    }
    if (raw.startsWith("~")) {
      const desc = raw.slice(1);
      if (!desc) throw new UsageError("empty ~desc");
      return { desc };
    }
    if (raw.startsWith(".")) {
      const cls = raw.slice(1);
      if (!cls) throw new UsageError("empty .cls");
      return { cls };
    }
    if (raw.startsWith("*")) {
      const textContains = raw.slice(1);
      if (!textContains) throw new UsageError("empty *text");
      return { textContains };
    }
    if (raw.startsWith("==")) {
      const text = raw.slice(2);
      if (!text) throw new UsageError("empty ==text");
      return { text };
    }
    return { text: raw };
  });
}

/**
 * Builds the selector for a command from its mixed positionals/flags.
 * Flags win; positionals are shorthand and may not be mixed with selector flags.
 */
export function parseSelectorInput(positionals: string[], flags: Flag[]): { selector: Selector; rest: Flag[] } {
  const { selector, rest } = buildSelector(flags);
  const hasSelectorFlags = selector.length > 0;
  if (positionals.length > 0 && hasSelectorFlags) {
    throw new UsageError("use either selector flags or positional shorthand, not both");
  }
  if (hasSelectorFlags) return { selector, rest };
  if (positionals.length > 0) return { selector: shorthandSelector(positionals), rest };
  return { selector: [], rest };
}
