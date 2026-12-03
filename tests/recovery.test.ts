import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeBridge, type FakeBridge } from "./fake-device.ts";
import { BridgeClient } from "../src/client.ts";
import { OpError } from "../src/ops.ts";
import {
  ExhaustedError,
  Journal,
  candidateViews,
  dismissDialog,
  isOffscreenNode,
  nodeInScope,
  permissionTarget,
  resolveCandidates,
  runWithRecovery,
  scrollOnce,
  scrollablesWithin,
  type BudgetState,
} from "../src/recover.ts";
import { analyzeTree, type ResolvedTarget } from "../src/analyze.ts";
import type { Bounds, CommandResult, OpArgs, OpName, TreeInfo, UiNode } from "../src/types.ts";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const BASE_ENV = process.env as Record<string, string | undefined>;

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

function envFor(bridge: FakeBridge): Record<string, string | undefined> {
  return {
    ...BASE_ENV,
    AX_URL: bridge.url,
    AX_TOKEN: bridge.token,
    AX_CONFIG_DIR: mkdtempSync(join(tmpdir(), "axui-r1-")),
  };
}

function obj(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("expected an object");
  return value as Record<string, unknown>;
}

function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error("expected an array");
  return value;
}

async function runCli(args: string[], env: Record<string, string | undefined>): Promise<CliResult> {
  const proc = Bun.spawn([process.execPath, CLI, ...args], { env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

function textNode(key: string, idx: number, text: string): UiNode {
  return {
    key,
    idx,
    depth: 1,
    sid: `sid-${idx}`,
    gid: `gid-${key}`,
    cls: "android.widget.TextView",
    id: "",
    text,
    desc: "",
    pkg: "com.example.app",
    bounds: [0, idx * 50, 200, idx * 50 + 40],
    clickable: true,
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
  };
}

function uiNode(key: string, text: string, clickable = true, children: UiNode[] = []): UiNode {
  return {
    key,
    idx: Number(key.split(".").at(-1) ?? 0),
    depth: key.split(".").length - 1,
    sid: `sid-${key}`,
    gid: `gid-${key}`,
    cls: "android.widget.Button",
    id: "",
    text,
    desc: "",
    pkg: "com.android.permissioncontroller",
    bounds: [0, 0, 10, 10],
    clickable,
    longClickable: false,
    scrollable: false,
    editable: false,
    checkable: false,
    checked: false,
    selected: false,
    enabled: true,
    visible: true,
    focused: false,
    children,
  };
}

function permissionTree(pkg: string, allow: string | null, deny: string | null = "Don't allow"): TreeInfo {
  const children: UiNode[] = [uiNode("0.0", "Allow access?", false)];
  if (allow !== null) children.push(uiNode("0.1", allow));
  if (deny !== null) children.push(uiNode("0.2", deny));
  const root = { ...uiNode("0", "", false, children), cls: "android.widget.FrameLayout" };
  return {
    pkg,
    activity: `${pkg}/.GrantPermissionsActivity`,
    screen: { width: 1080, height: 2400 },
    rotation: 0,
    density: 1,
    ts: 1,
    hash: `permission-tree:${pkg}:${allow ?? "none"}:${deny ?? "none"}`,
    root,
  };
}

/** Serves a sequence of permission dialogs and records each click. */
class DialogBridge extends BridgeClient {
  clicks: string[] = [];
  private index = 0;

  constructor(private readonly trees: TreeInfo[]) {
    super({ url: "http://127.0.0.1:1", token: "0123456789abcdef" });
  }

  override async call<O extends OpName>(op: O, args?: OpArgs[O]): Promise<CommandResult> {
    if (op === "tree") {
      const tree = this.trees[Math.min(this.index, this.trees.length - 1)];
      return { ok: true, value: tree, ms: 1 };
    }
    if (op === "idle") {
      return { ok: true, value: { stable: true, hash: "idle", waitedMs: 0 }, ms: 1 };
    }
    if (op === "click") {
      const key = String((args as Record<string, unknown> | undefined)?.key ?? "");
      this.clicks.push(key);
      this.index++;
      return {
        ok: true,
        value: { clicked: { key, text: "Allow", bounds: [0, 0, 10, 10], byCoord: false } },
        ms: 1,
      };
    }
    return { ok: false, code: "unsupported", error: `unexpected op ${op}`, ms: 0 };
  }
}

/** A permission dialog where BACK dismisses it without granting. */
class BackCancelsBridge extends BridgeClient {
  granted = false;
  backCalls = 0;
  idleCalls = 0;

  constructor() {
    super({ url: "http://127.0.0.1:1", token: "0123456789abcdef" });
  }

  override async call<O extends OpName>(op: O, args?: OpArgs[O]): Promise<CommandResult> {
    if (op === "tree") {
      const tree = this.granted
        ? permissionTree("com.example.app", null, null)
        : permissionTree("com.android.permissioncontroller", "Allow");
      return { ok: true, value: tree, ms: 1 };
    }
    if (op === "idle") {
      this.idleCalls++;
      return { ok: true, value: { stable: true, hash: "idle", waitedMs: 0 }, ms: 1 };
    }
    if (op === "key") {
      this.backCalls++;
      return { ok: true, value: { name: "back" }, ms: 1 };
    }
    if (op === "click") {
      const key = String((args as Record<string, unknown> | undefined)?.key ?? "");
      this.granted = true;
      return {
        ok: true,
        value: { clicked: { key, text: "Allow", bounds: [0, 0, 10, 10], byCoord: false } },
        ms: 1,
      };
    }
    return { ok: false, code: "unsupported", error: `unexpected op ${op}`, ms: 0 };
  }
}

interface ImeBridgeOptions {
  imeActive?: boolean;
  failWindowsAfterBack?: boolean;
  treeChangesAfterBack?: boolean;
}

/** An app screen behind an open IME; BACK closes the keyboard and changes the tree. */
class ImeBridge extends BridgeClient {
  backCalls = 0;
  pressed = false;
  imeVisible: boolean;
  private readonly imeActive: boolean;
  private readonly failWindowsAfterBack: boolean;
  private readonly treeChangesAfterBack: boolean;
  private windowsFailed = false;

  constructor(imeVisible: boolean, options: ImeBridgeOptions = {}) {
    super({ url: "http://127.0.0.1:1", token: "0123456789abcdef" });
    this.imeVisible = imeVisible;
    this.imeActive = options.imeActive ?? true;
    this.failWindowsAfterBack = options.failWindowsAfterBack ?? false;
    this.treeChangesAfterBack = options.treeChangesAfterBack ?? true;
  }

  override async call<O extends OpName>(op: O): Promise<CommandResult> {
    if (op === "tree") {
      const changed = this.pressed && this.treeChangesAfterBack;
      const root = uiNode("0", "", false, [uiNode("0.0", changed ? "Clean" : "Editing", false)]);
      const tree: TreeInfo = {
        pkg: "com.example.app",
        activity: ".Main",
        screen: { width: 1080, height: 2400 },
        rotation: 0,
        density: 1,
        ts: 1,
        hash: changed ? "clean-tree" : "behind-ime",
        root,
      };
      return { ok: true, value: tree, ms: 1 };
    }
    if (op === "windows") {
      if (this.windowsFailed) {
        return { ok: false, code: "unsupported", error: "windows unavailable", ms: 0 };
      }
      const windows = [
        {
          id: 1,
          type: 1,
          typeName: "application",
          active: true,
          focused: true,
          pkg: "com.example.app",
          title: "",
          bounds: [0, 0, 1080, 2400],
        },
        ...(this.imeVisible
          ? [
              {
                id: 2,
                type: 13,
                typeName: "inputMethod",
                active: this.imeActive,
                focused: false,
                pkg: "com.example.ime",
                title: "",
                bounds: [0, 1800, 1080, 2400],
              },
            ]
          : []),
      ];
      return { ok: true, value: { activeId: 1, windows }, ms: 1 };
    }
    if (op === "key") {
      this.backCalls++;
      this.pressed = true;
      this.imeVisible = false;
      if (this.failWindowsAfterBack) this.windowsFailed = true;
      return { ok: true, value: { name: "back" }, ms: 1 };
    }
    return { ok: false, code: "unsupported", error: `unexpected op ${op}`, ms: 0 };
  }
}

function unverifiedError(): Error {
  return Object.assign(new Error("action not verified"), { code: "unverified" });
}

/** Counts tree dumps so fast-path reuse is observable. */
class TreeCountBridge extends BridgeClient {
  treeCalls = 0;

  constructor(private readonly tree: TreeInfo) {
    super({ url: "http://127.0.0.1:1", token: "0123456789abcdef" });
  }

  override async call<O extends OpName>(op: O): Promise<CommandResult> {
    if (op === "tree") {
      this.treeCalls++;
      return { ok: true, value: this.tree, ms: 1 };
    }
    return { ok: false, code: "unsupported", error: `unexpected op ${op}`, ms: 0 };
  }
}

/** Scroll unsupported, swipe accepted: exercises the unverified fallback. */
class SwipeFallbackBridge extends BridgeClient {
  swipeCalls = 0;

  constructor() {
    super({ url: "http://127.0.0.1:1", token: "0123456789abcdef" });
  }

  override async call<O extends OpName>(op: O): Promise<CommandResult> {
    if (op === "act") return { ok: false, code: "unsupported", error: "scroll unavailable", ms: 0 };
    if (op === "swipe") {
      this.swipeCalls++;
      return { ok: true, value: { ms: 1 }, ms: 1 };
    }
    return { ok: false, code: "unsupported", error: `unexpected op ${op}`, ms: 0 };
  }
}

test("a unique exact goal label wins over substring neighbours", () => {
  const children = [textNode("0.0", 0, "Wi-Fi"), textNode("0.1", 1, "Точка доступа Wi-Fi")];
  const root: UiNode = {
    ...textNode("", 0, ""),
    key: "",
    depth: 0,
    bounds: [0, 0, 200, 200],
    clickable: false,
    children,
  };
  const tree: TreeInfo = {
    pkg: "com.example.app",
    activity: "com.example.app/.Main",
    screen: { width: 200, height: 200 },
    rotation: 0,
    density: 1,
    ts: 1,
    hash: "0000000000000001",
    root,
  };
  const outcome = resolveCandidates(tree, { query: "Wi-Fi", action: "click" });
  expect(outcome.ambiguous).toBe(false);
  expect(outcome.candidate?.text).toBe("Wi-Fi");
});

function countTreeScans(tree: TreeInfo): { tree: TreeInfo; scans: () => number; reset: () => void } {
  let scans = 0;
  const wrap = (node: UiNode): void => {
    const children = node.children;
    Object.defineProperty(node, "children", {
      get() {
        scans++;
        return children;
      },
      enumerable: true,
      configurable: true,
    });
    for (const child of children) wrap(child);
  };
  wrap(tree.root);
  return { tree, scans: () => scans, reset: () => { scans = 0; } };
}

function nodeCount(node: UiNode): number {
  let total = 1;
  for (const child of node.children) total += nodeCount(child);
  return total;
}

test("precomputed analysis is not rescanned by resolveCandidates", () => {
  const counted = countTreeScans(twoSectionOkTree());
  const analysis = analyzeTree(counted.tree, { query: "OK", hints: false });

  counted.reset();
  const withAnalysis = resolveCandidates(counted.tree, { query: "OK", action: "click", analysis });
  const scansWithAnalysis = counted.scans();

  counted.reset();
  const withoutAnalysis = resolveCandidates(counted.tree, { query: "OK", action: "click" });
  const scansWithoutAnalysis = counted.scans();

  expect(withAnalysis.candidates.map((candidate) => candidate.key)).toEqual(
    withoutAnalysis.candidates.map((candidate) => candidate.key),
  );
  expect(withAnalysis.ambiguous).toBe(withoutAnalysis.ambiguous);
  expect(scansWithoutAnalysis - scansWithAnalysis).toBeGreaterThanOrEqual(nodeCount(counted.tree.root));
});

test("shared target cache resolves each match once", () => {
  const counted = countTreeScans(twoSectionOkTree());
  const analysis = analyzeTree(counted.tree, { query: "OK", hints: false });
  const cache = new Map<string, ResolvedTarget | null>();
  counted.reset();
  const first = resolveCandidates(counted.tree, { query: "OK", action: "click", analysis, targets: cache });
  const firstScans = counted.scans();
  counted.reset();
  const second = resolveCandidates(counted.tree, { query: "OK", action: "click", analysis, targets: cache });
  expect(second.candidates.map((candidate) => candidate.key)).toEqual(first.candidates.map((candidate) => candidate.key));
  expect(firstScans).toBeGreaterThan(0);
  expect(counted.scans()).toBeLessThan(firstScans);
});

function twoSectionOkTree(): TreeInfo {
  const child = (key: string, idx: number, text: string, bounds: Bounds, cls = "android.widget.TextView"): UiNode => ({
    ...textNode(key, idx, text),
    cls,
    bounds,
  });
  const section = (key: string, idx: number, label: string, top: number): UiNode => ({
    ...textNode(key, idx, label),
    cls: "android.widget.LinearLayout",
    bounds: [0, top, 1000, top + 400],
    clickable: false,
    children: [
      child(`${key}.0`, 0, label, [0, top, 1000, top + 80]),
      child(`${key}.1`, 1, "OK", [100, top + 200, 300, top + 280], "android.widget.Button"),
    ],
  });
  return {
    pkg: "com.example.app",
    activity: "com.example.app/.Main",
    screen: { width: 1000, height: 1000 },
    rotation: 0,
    density: 1,
    ts: 1,
    hash: "0000000000000002",
    root: {
      ...textNode("", 0, ""),
      key: "",
      depth: 0,
      cls: "android.widget.FrameLayout",
      bounds: [0, 0, 1000, 1000],
      clickable: false,
      children: [section("0.0", 0, "Account A", 0), section("0.1", 1, "Account B", 500)],
    },
  };
}

test("duplicate OK in two sections yields distinct hints and suggested selectors", () => {
  const tree = twoSectionOkTree();
  const outcome = resolveCandidates(tree, { query: "OK", action: "click" });
  expect(outcome.ambiguous).toBe(true);
  const views = candidateViews(outcome.candidates, 3, tree);
  expect(views).toHaveLength(2);
  const [first, second] = views;
  if (!first || !second) throw new Error("expected two candidate views");
  expect(first.role).toBe("button");
  expect(first.text).toBe("OK");
  expect(first.suggested).toBeDefined();
  expect(second.suggested).toBeDefined();
  expect(JSON.stringify(first.suggested)).not.toBe(JSON.stringify(second.suggested));
  expect(first.relative?.label).toBe("Account A");
  expect(second.relative?.label).toBe("Account B");
  expect(first.path).toContain("Account A");
  expect(second.path).toContain("Account B");
  expect(first.unique?.text).toBe(false);
  for (const view of views) {
    expect(view.suggested).toBeDefined();
    const rerun = resolveCandidates(tree, { selector: view.suggested as NonNullable<typeof view.suggested>, action: "click" });
    expect(rerun.candidates).toHaveLength(1);
    expect(rerun.candidates[0]?.key).toBe(view.key);
  }
});

function longPressTree(): TreeInfo {
  const button = (key: string, idx: number, top: number): UiNode => ({
    ...textNode(key, idx, "OK"),
    cls: "android.widget.Button",
    bounds: [100, top + 200, 300, top + 280],
    clickable: false,
    longClickable: true,
  });
  const section = (key: string, idx: number, label: string, top: number): UiNode => ({
    ...textNode(key, idx, label),
    cls: "android.widget.LinearLayout",
    bounds: [0, top, 1000, top + 400],
    children: [
      { ...textNode(`${key}.0`, 0, label), bounds: [0, top, 1000, top + 80] },
      button(`${key}.1`, 1, top),
    ],
  });
  return {
    pkg: "com.example.app",
    activity: "com.example.app/.Main",
    screen: { width: 1000, height: 1000 },
    rotation: 0,
    density: 1,
    ts: 1,
    hash: "0000000000000003",
    root: {
      ...textNode("", 0, ""),
      key: "",
      depth: 0,
      cls: "android.widget.FrameLayout",
      bounds: [0, 0, 1000, 1000],
      clickable: false,
      children: [section("0.0", 0, "Press A", 0), section("0.1", 1, "Press B", 500)],
    },
  };
}

test("longClickable-only targets verify suggested with the long action", () => {
  const tree = longPressTree();
  const outcome = resolveCandidates(tree, { query: "OK", action: "long" });
  expect(outcome.ambiguous).toBe(true);
  const views = candidateViews(outcome.candidates, 3, tree);
  expect(views).toHaveLength(2);
  for (const view of views) {
    expect(view.suggested).toBeDefined();
    const rerun = resolveCandidates(tree, {
      selector: view.suggested as NonNullable<typeof view.suggested>,
      action: "long",
    });
    expect(rerun.candidates).toHaveLength(1);
    expect(rerun.candidates[0]?.key).toBe(view.key);
  }
});

test("candidate target names the acted-on node when it differs from the label", () => {
  const tree = longPressTree();
  const outcome = resolveCandidates(tree, { query: "OK", action: "click" });
  expect(outcome.ambiguous).toBe(true);
  const views = candidateViews(outcome.candidates, 3, tree);
  expect(views).toHaveLength(2);
  for (const view of views) {
    expect(view.target).toBeDefined();
    expect(view.target?.key).toBe(view.key);
    expect(typeof view.target?.role).toBe("string");
    expect(view.target?.bounds).toHaveLength(4);
  }
});

const bridges: FakeBridge[] = [];

async function bridge(): Promise<FakeBridge> {
  const fake = startFakeBridge();
  bridges.push(fake);
  const deadline = Date.now() + 2000;
  for (;;) {
    try {
      const res = await fetch(fake.url + "/health", { headers: { "x-ax-token": fake.token } });
      if (res.ok) return fake;
    } catch {
      // not bound yet
    }
    if (Date.now() >= deadline) throw new Error(`fake bridge at ${fake.url} did not start`);
    await Bun.sleep(10);
  }
}

afterEach(() => {
  for (const fake of bridges.splice(0)) fake.stop();
});

describe("R1 recovery ladder", () => {
  test("recovers after a scroll finds a hidden target", async () => {
    const fake = await bridge();
    const result = await runCli(["auto", "click Hidden action", "--max-scroll", "3", "--json"], envFor(fake));
    expect(result.code).toBe(0);
    const doc = obj(JSON.parse(result.stdout));
    const step = obj(list(doc.steps)[0]);
    expect(step.verified).toBe(true);
    expect(String(list(step.warnings).join(" "))).toContain("scrolled");
    expect<string>(fake.state.screen).toBe("welcome");
  });

  test("recovers after back reaches the expected screen", async () => {
    const fake = await bridge();
    fake.state.screen = "child";
    const result = await runCli(["auto", "click Target row", "--json"], envFor(fake));
    expect(result.code).toBe(0);
    const doc = obj(JSON.parse(result.stdout));
    const step = obj(list(doc.steps)[0]);
    expect(step.ok).toBe(true);
    expect(Number(step.attempts)).toBeGreaterThan(1);
    expect(step.recovered).toBe(true);
    expect<string>(fake.state.screen).toBe("welcome");
  });

  test("stops on a permission dialog unless --allow-permissions", async () => {
    const fake = await bridge();
    fake.state.pkg = "com.android.permissioncontroller";
    fake.state.screen = "dialog";
    const result = await runCli(["auto", "click Target row", "--json"], envFor(fake));
    expect(result.code).toBe(1);
    const doc = obj(JSON.parse(result.stdout));
    expect(doc.code).toBe("exhausted");
    expect(String(list(doc.errors).join(" "))).toContain("--allow-permissions");
    expect(fake.state.lastAction).toBeNull();
    expect(fake.state.screen).toBe("dialog");
  });

  test("ordinary allowlisted dialogs remain dismissible", async () => {
    const tree = permissionTree("com.android.systemui", "Not now", null);
    tree.root.children = [uiNode("0.0", "Not now")];
    const client = new DialogBridge([tree]);
    expect(await dismissDialog(client, tree)).toBe(true);
    expect(client.clicks).toHaveLength(1);
  });

  test("relaunch replays completed flow steps, including typing", async () => {
    const fake = await bridge();
    fake.state.relaunchScreen = "relaunch";
    fake.state.resetOnLaunch = true;
    fake.state.screen = "relaunch";
    const dir = mkdtempSync(join(tmpdir(), "axui-flow-"));
    const flowPath = join(dir, "relaunch.json");
    writeFileSync(
      flowPath,
      JSON.stringify({
        name: "relaunch",
        app: "com.example.app",
        restart: true,
        steps: [
          { type: { sel: [{ id: "username" }], text: "bob" } },
          { click: { sel: [{ text: "Continue" }] } },
        ],
      }),
    );
    const result = await runCli(["flow", "run", flowPath, "--json"], envFor(fake));
    expect(result.code).toBe(0);
    const records = result.stdout.trim().split("\n").map((line) => obj(JSON.parse(line)));
    const click = records[records.length - 1];
    expect(click.ok).toBe(true);
    expect(Number(click.attempts)).toBeGreaterThan(1);
    expect(click.recovered).toBe(true);
    expect<string>(fake.state.screen).toBe("welcome");
    expect(fake.state.fields.username).toBe("bob");
  });

  test("reports ambiguous candidates and never acts without --first", async () => {
    const fake = await bridge();
    fake.state.screen = "dupes";
    const result = await runCli(["auto", "click Open", "--json"], envFor(fake));
    expect(result.code).toBe(1);
    const doc = obj(JSON.parse(result.stdout));
    expect(doc.code).toBe("ambiguous");
    const candidates = list(doc.candidates).map(obj);
    expect(candidates.length).toBe(2);
    for (const candidate of candidates) {
      for (const field of ["sid", "text", "desc", "cls", "role", "bounds", "score"]) {
        expect(Object.hasOwn(candidate, field)).toBe(true);
      }
      expect(Array.isArray(candidate.path)).toBe(true);
      expect(obj(candidate.unique).text).toBe(false);
    }
    expect(candidates.some((candidate) => candidate.suggested !== undefined)).toBe(true);
    expect(obj(doc.untrusted)).toMatchObject({ provenance: "device-ui" });
    expect(list(obj(doc.untrusted).fields)).toContain("candidates");
    expect(obj(doc.observed).pkg).toBe("com.example.app");
    expect(fake.state.screen).toBe("dupes");
  });

  test("act selector ambiguity fails unless --first", async () => {
    const fake = await bridge();
    fake.state.screen = "dupes";
    const ambiguous = await runCli(["act", "click", "--text", "Open", "--json"], envFor(fake));
    expect(ambiguous.code).toBe(1);
    const doc = obj(JSON.parse(ambiguous.stdout));
    expect(doc.code).toBe("ambiguous");
    expect(list(doc.candidates)).toHaveLength(2);
    expect(list(obj(doc.untrusted).fields)).toContain("candidates");

    const first = await runCli(["act", "click", "--text", "Open", "--first", "--json"], envFor(fake));
    expect(first.code).toBe(0);
  });

  test("--first acts on the top ambiguous candidate with a warning", async () => {
    const fake = await bridge();
    fake.state.screen = "dupes";
    const result = await runCli(["auto", "click Open", "--first", "--json"], envFor(fake));
    expect(result.code).toBe(0);
    const doc = obj(JSON.parse(result.stdout));
    const warnings = list(obj(list(doc.steps)[0]).warnings).join(" ");
    expect(warnings).toContain("ambiguous");
  });

  test("--within excludes an out-of-scope duplicate", async () => {
    const fake = await bridge();
    fake.state.screen = "scoped";
    const inside = await runCli(["auto", "click Open", "--within", "#scope", "--json"], envFor(fake));
    expect(inside.code).toBe(0);
    expect<string>(fake.state.screen).toBe("welcome");

    fake.state.screen = "scoped";
    const ambiguous = await runCli(["auto", "click Open", "--json"], envFor(fake));
    expect(ambiguous.code).toBe(1);
    expect(obj(JSON.parse(ambiguous.stdout)).code).toBe("ambiguous");
  });

  test("within excludes the scope node itself", () => {
    const node = (key: string, id: string, children: UiNode[] = []): UiNode => ({
      key, idx: children.length, depth: key.split(".").length - 1, sid: key, gid: key, cls: "view", id, text: "", desc: "",
      pkg: "p", bounds: [0, 0, 10, 10], clickable: false, longClickable: false, scrollable: false, editable: false,
      checkable: false, checked: false, selected: false, enabled: true, visible: true, focused: false, children,
    });
    const target = node("0.0.0", "target");
    const scope = node("0.0", "scope", [target]);
    const outside = node("0.1", "outside");
    const tree: TreeInfo = {
      pkg: "p", activity: "", hash: "h", ts: 0, rotation: 0, density: 1, screen: { width: 10, height: 10 },
      root: node("0", "", [scope, outside]),
    };
    expect(nodeInScope(tree, target, [{ id: "scope" }])).toBe(true);
    expect(nodeInScope(tree, scope, [{ id: "scope" }])).toBe(false);
    expect(nodeInScope(tree, outside, [{ id: "scope" }])).toBe(false);
  });

  test("exhausts the recovery budget with a machine-readable document", async () => {
    const fake = await bridge();
    const result = await runCli(
      ["auto", "click definitely-absent", "--max-scroll", "0", "--max-recover", "1", "--no-back", "--json"],
      envFor(fake),
    );
    expect(result.code).toBe(1);
    const doc = obj(JSON.parse(result.stdout));
    expect(doc.code).toBe("exhausted");
    expect(list(doc.attempts).length).toBeGreaterThan(0);
    expect(obj(doc.observed).hash).toBeTruthy();
  });

  test("--app launches first and reports an open step", async () => {
    const fake = await bridge();
    const result = await runCli(
      ["auto", "type bob into username; click Login", "--app", "com.example.app", "--json"],
      envFor(fake),
    );
    expect(result.code).toBe(0);
    const doc = obj(JSON.parse(result.stdout));
    const steps = list(doc.steps).map(obj);
    expect(steps[0]?.action).toBe("open");
    expect(steps[0]?.target).toBe("com.example.app");
    expect<string>(fake.state.screen).toBe("welcome");
  });

  test("exhaustion exposes step and a failure journal with observed", async () => {
    const fake = await bridge();
    const dir = mkdtempSync(join(tmpdir(), "axui-failjournal-"));
    const journal = join(dir, "fail.jsonl");
    const result = await runCli(
      ["auto", "click definitely-absent", "--max-scroll", "0", "--max-recover", "1", "--journal", journal, "--json"],
      envFor(fake),
    );
    expect(result.code).toBe(1);
    const doc = obj(JSON.parse(result.stdout));
    expect(doc.code).toBe("exhausted");
    expect(doc.step).toBe(1);
    const lines = readFileSync(journal, "utf8").trim().split("\n").map((line) => obj(JSON.parse(line)));
    expect(lines.length).toBe(list(doc.attempts).length);
    for (const line of lines) {
      expect(line.ok).toBe(false);
      expect(obj(line.observed).hash).toBeTruthy();
    }
  });

  test("writes one JSONL journal line per attempt", async () => {
    const fake = await bridge();
    const dir = mkdtempSync(join(tmpdir(), "axui-journal-"));
    const journal = join(dir, "attempts.jsonl");
    fake.state.screen = "child";
    const result = await runCli(
      ["auto", "click Target row", "--journal", journal, "--json"],
      envFor(fake),
    );
    expect(result.code).toBe(0);
    const lines = readFileSync(journal, "utf8").trim().split("\n").map((line) => obj(JSON.parse(line)));
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) {
      for (const field of ["ts", "step", "action", "attempt", "strategy", "screenId", "ok", "ms"]) {
        expect(Object.hasOwn(line, field)).toBe(true);
      }
    }
    const recovered = lines.find((line) => line.strategy === "back");
    expect(recovered).toBeDefined();
    expect(recovered?.ok).toBe(true);
  });

  test("old flow selectors with structural fields still resolve", async () => {
    const fake = await bridge();
    const dir = mkdtempSync(join(tmpdir(), "axui-struct-"));
    const flowPath = join(dir, "struct.json");
    writeFileSync(
      flowPath,
      JSON.stringify({
        name: "struct",
        app: "com.example.app",
        steps: [
          {
            type: {
              sel: [{ id: "username", boundsInside: [0, 0, 1080, 2400] }],
              text: "bob",
            },
          },
          {
            click: {
              sel: [{ pkg: "com.example.app", clickable: true, textStartsWith: "Log", not: { text: "Missing" } }],
            },
          },
        ],
      }),
    );
    const result = await runCli(["flow", "run", flowPath], envFor(fake));
    expect(result.code).toBe(0);
    expect<string>(fake.state.screen).toBe("welcome");
  });

  test("two nodes sharing an id are ambiguous unless --first", async () => {
    const fake = await bridge();
    fake.state.screen = "dupids";
    const ambiguous = await runCli(["auto", "click title", "--json"], envFor(fake));
    expect(ambiguous.code).toBe(1);
    const doc = obj(JSON.parse(ambiguous.stdout));
    expect(doc.code).toBe("ambiguous");
    expect(list(doc.candidates)).toHaveLength(2);

    fake.state.screen = "dupids";
    const first = await runCli(["auto", "click title", "--first", "--json"], envFor(fake));
    expect(first.code).toBe(0);
    expect<string>(fake.state.screen).toBe("welcome");
  });

  test("--strict and --first together are a usage error", async () => {
    const fake = await bridge();
    const result = await runCli(["auto", "click Login", "--strict", "--first"], envFor(fake));
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("cannot be combined");
  });

  test("a missing --within scope fails as scope_not_found for every auto action", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    for (const args of [
      ["auto", "wait Sign in", "--within", "#nope", "--json"],
      ["auto", "swipe up", "--within", "#nope", "--json"],
      ["auto", "click Login", "--dry-run", "--within", "#nope", "--json"],
    ]) {
      const result = await runCli(args, env);
      expect(result.code).toBe(1);
      expect(obj(JSON.parse(result.stdout)).code).toBe("scope_not_found");
    }
  });

  test("flow --within fails as scope_not_found and scopes lookup", async () => {
    const fake = await bridge();
    fake.state.screen = "scoped";
    const dir = mkdtempSync(join(tmpdir(), "axui-flowscope-"));
    const flowPath = join(dir, "scope.json");
    writeFileSync(
      flowPath,
      JSON.stringify({ name: "scope", app: "com.example.app", steps: [{ click: { sel: [{ text: "Open" }] } }] }),
    );
    const missing = await runCli(["flow", "run", flowPath, "--within", "#nope", "--json"], envFor(fake));
    expect(missing.code).toBe(1);
    expect(obj(JSON.parse(missing.stdout.trim())).code).toBe("scope_not_found");

    fake.state.screen = "scoped";
    const scoped = await runCli(["flow", "run", flowPath, "--within", "#scope", "--json"], envFor(fake));
    expect(scoped.code).toBe(0);
    expect<string>(fake.state.screen).toBe("welcome");
  });

  test("bridge failures exit 3 without entering the recovery ladder", async () => {
    const fake = await bridge();
    const env = { ...envFor(fake), AX_URL: "http://127.0.0.1:1" };
    const dir = mkdtempSync(join(tmpdir(), "axui-bridge-"));
    const flowPath = join(dir, "f.json");
    writeFileSync(flowPath, JSON.stringify({ name: "f", app: "com.example.app", steps: [{ click: { sel: [{ text: "Login" }] } }] }));
    const auto = await runCli(["auto", "click Login", "--json"], env);
    expect(auto.code).toBe(3);
    const flow = await runCli(["flow", "run", flowPath, "--json"], env);
    expect(flow.code).toBe(3);
  });

  test("ambiguous attempts are journaled with observed context", async () => {
    const fake = await bridge();
    fake.state.screen = "dupes";
    const dir = mkdtempSync(join(tmpdir(), "axui-ambjournal-"));
    const journal = join(dir, "amb.jsonl");
    const result = await runCli(["auto", "click Open", "--journal", journal, "--json"], envFor(fake));
    expect(result.code).toBe(1);
    const lines = readFileSync(journal, "utf8").trim().split("\n").map((line) => obj(JSON.parse(line)));
    expect(lines.some((line) => line.code === "ambiguous")).toBe(true);
    expect(lines.every((line) => obj(line.observed).hash !== undefined)).toBe(true);
  });

  test("flow recover:false failures are journaled with observed context", async () => {
    const fake = await bridge();
    const dir = mkdtempSync(join(tmpdir(), "axui-falsejournal-"));
    const flowPath = join(dir, "false.json");
    const journal = join(dir, "false.jsonl");
    writeFileSync(
      flowPath,
      JSON.stringify({
        name: "false",
        app: "com.example.app",
        steps: [{ click: { sel: [{ text: "Missing" }] }, recover: false }],
      }),
    );
    const result = await runCli(["flow", "run", flowPath, "--journal", journal, "--json"], envFor(fake));
    expect(result.code).toBe(1);
    const lines = readFileSync(journal, "utf8").trim().split("\n").map((line) => obj(JSON.parse(line)));
    expect(lines).toHaveLength(1);
    expect(lines[0]?.ok).toBe(false);
    expect(obj(lines[0]?.observed).hash).toBeTruthy();
  });

  test("flow run rejects an empty journal path and nested recover", async () => {
    const fake = await bridge();
    const dir = mkdtempSync(join(tmpdir(), "axui-flowbad-"));
    const flowPath = join(dir, "bad.json");
    writeFileSync(flowPath, JSON.stringify({ name: "bad", app: "com.example.app", steps: [{ launch: { app: "com.example.app" } }] }));
    const emptyJournal = await runCli(["flow", "run", flowPath, "--journal", ""], envFor(fake));
    expect(emptyJournal.code).toBe(2);

    const nestedPath = join(dir, "nested.json");
    writeFileSync(
      nestedPath,
      JSON.stringify({
        name: "nested",
        app: "com.example.app",
        steps: [
          {
            retry: {
              attempts: 2,
              steps: [{ click: { sel: [{ text: "Login" }] }, recover: true }],
            },
          },
        ],
      }),
    );
    const nested = await runCli(["flow", "run", nestedPath], envFor(fake));
    expect(nested.code).toBe(2);
  });

  test("auto scopes only consuming segments: open ignores a missing scope", async () => {
    const fake = await bridge();
    const result = await runCli(["auto", "open com.example.app", "--within", "#nope", "--json"], envFor(fake));
    expect(result.code).toBe(0);
    expect(fake.state.pkg).toBe("com.example.app");
  });

  test("auto open may reveal the --within scope for the following click", async () => {
    const fake = await bridge();
    fake.state.launchScreen = "scoped";
    const result = await runCli(
      ["auto", "open com.example.app; click Open", "--within", "#scope", "--json"],
      envFor(fake),
    );
    expect(result.code).toBe(0);
    expect<string>(fake.state.screen).toBe("welcome");
  });

  test("auto wait reports an ambiguous in-scope target instead of timing out", async () => {
    const fake = await bridge();
    fake.state.screen = "dupes";
    const result = await runCli(["auto", "wait Open", "--json"], envFor(fake));
    expect(result.code).toBe(1);
    expect(obj(JSON.parse(result.stdout)).code).toBe("ambiguous");
  });

  test("auto type verifies the chosen duplicate-id key, not the first match", async () => {
    const fake = await bridge();
    fake.state.screen = "dupedit";
    const result = await runCli(["auto", "type bob into field", "--node", "0.1", "--json"], envFor(fake));
    expect(result.code).toBe(0);
    expect(fake.state.lastSetKey).toBe("0.1");
  });

  test("flow waitFor/waitGone/assert are scoped and reject a missing scope", async () => {
    const fake = await bridge();
    const dir = mkdtempSync(join(tmpdir(), "axui-waitscope-"));
    const runFlowFile = async (steps: unknown[], args: string[]) => {
      const path = join(dir, `f-${Math.random().toString(36).slice(2)}.json`);
      writeFileSync(path, JSON.stringify({ name: "scoped", app: "com.example.app", steps }));
      return runCli(["flow", "run", path, ...args, "--json"], envFor(fake));
    };

    fake.state.screen = "scoped";
    const waitMissing = await runFlowFile([{ waitFor: { sel: [{ text: "Sign in" }], timeoutMs: 1000 } }], ["--within", "#nope"]);
    expect(waitMissing.code).toBe(1);
    expect(obj(JSON.parse(waitMissing.stdout.trim())).code).toBe("scope_not_found");

    const waitOutside = await runFlowFile([{ waitFor: { sel: [{ text: "Target row" }], timeoutMs: 200 } }], ["--within", "#scope"]);
    expect(waitOutside.code).toBe(4);

    const goneOutside = await runFlowFile([{ waitGone: { sel: [{ text: "Target row" }], timeoutMs: 300 } }], ["--within", "#scope"]);
    expect(goneOutside.code).toBe(0);

    const goneInside = await runFlowFile([{ waitGone: { sel: [{ text: "Open" }], timeoutMs: 200 } }], ["--within", "#scope"]);
    expect(goneInside.code).toBe(4);

    const assertOutside = await runFlowFile(
      [{ assert: { sel: [{ text: "Target row" }], exists: true, timeoutMs: 200 } }],
      ["--within", "#scope"],
    );
    expect(assertOutside.code).toBe(5);

    const assertInside = await runFlowFile(
      [{ assert: { sel: [{ text: "Open" }], exists: true, timeoutMs: 1000 } }],
      ["--within", "#scope"],
    );
    expect(assertInside.code).toBe(0);

    const assertMissing = await runFlowFile(
      [{ assert: { sel: [{ text: "Open" }], exists: true, timeoutMs: 200 } }],
      ["--within", "#nope"],
    );
    expect(assertMissing.code).toBe(1);
    expect(obj(JSON.parse(assertMissing.stdout.trim())).code).toBe("scope_not_found");
  });

  test("scoped assert gone/exists:false converts timeout to assertion exit 5", async () => {
    const fake = await bridge();
    fake.state.screen = "scoped";
    const dir = mkdtempSync(join(tmpdir(), "axui-assertgone-"));
    const runAssert = async (args: string[]) => {
      const path = join(dir, `a-${Math.random().toString(36).slice(2)}.json`);
      writeFileSync(
        path,
        JSON.stringify({
          name: "assertgone",
          app: "com.example.app",
          steps: [{ assert: { sel: [{ text: "Open" }], exists: false, timeoutMs: 150 } }],
        }),
      );
      return runCli(["flow", "run", path, ...args, "--json"], envFor(fake));
    };
    const scoped = await runAssert(["--within", "#scope"]);
    expect(scoped.code).toBe(5);
    const unscoped = await runAssert([]);
    expect(unscoped.code).toBe(5);
  });

  test("structural-only selectors keep tree order instead of area scoring", async () => {
    const fake = await bridge();
    fake.state.screen = "headerrow";
    const dir = mkdtempSync(join(tmpdir(), "axui-structorder-"));
    const path = join(dir, "order.json");
    writeFileSync(
      path,
      JSON.stringify({ name: "order", app: "com.example.app", steps: [{ click: { sel: [{ clickable: true }] } }] }),
    );
    const result = await runCli(["flow", "run", path, "--json"], envFor(fake));
    expect(result.code).toBe(0);
    expect(obj(JSON.parse(result.stdout.trim())).value).toBeDefined();
    expect(obj(obj(JSON.parse(result.stdout.trim())).value).key).toBe("0.0");
  });

  test("flow --within scopes verifyText", async () => {
    const fake = await bridge();
    fake.state.screen = "scopetext";
    const dir = mkdtempSync(join(tmpdir(), "axui-verifytext-"));
    const path = join(dir, "verify.json");
    writeFileSync(
      path,
      JSON.stringify({
        name: "verify",
        app: "com.example.app",
        steps: [{ click: { sel: [{ text: "Go" }], verifyText: "Welcome", timeoutMs: 150 } }],
      }),
    );
    const scoped = await runCli(["flow", "run", path, "--within", "#scope", "--json"], envFor(fake));
    expect(scoped.code).toBe(5);

    fake.state.scopedText = false;
    const unscoped = await runCli(["flow", "run", path, "--json"], envFor(fake));
    expect(unscoped.code).toBe(0);
  });

  test("flow guards and retry nested steps honor --within", async () => {
    const fake = await bridge();
    const dir = mkdtempSync(join(tmpdir(), "axui-guardscope-"));
    const guardPath = join(dir, "guard.json");
    writeFileSync(
      guardPath,
      JSON.stringify({
        name: "guard",
        app: "com.example.app",
        guards: [{ sel: [{ text: "Target row" }], action: "click", cooldownMs: 0 }],
        steps: [{ log: "step" }],
      }),
    );
    fake.state.screen = "scoped";
    const guarded = await runCli(["flow", "run", guardPath, "--within", "#scope"], envFor(fake));
    expect(guarded.code).toBe(0);
    expect(fake.state.screen).toBe("scoped");
    expect(guarded.stderr).not.toContain("guard: click Target row");

    const guardMissing = await runCli(["flow", "run", guardPath, "--within", "#nope", "--json"], envFor(fake));
    expect(guardMissing.code).toBe(1);
    expect(obj(JSON.parse(guardMissing.stdout.trim())).code).toBe("scope_not_found");

    const retryPath = join(dir, "retry.json");
    writeFileSync(
      retryPath,
      JSON.stringify({
        name: "retry",
        app: "com.example.app",
        steps: [{ retry: { attempts: 2, delayMs: 10, steps: [{ click: { sel: [{ text: "Open" }] } }] } }],
      }),
    );
    fake.state.screen = "scoped";
    const retried = await runCli(["flow", "run", retryPath, "--within", "#scope"], envFor(fake));
    expect(retried.code).toBe(0);
    expect<string>(fake.state.screen).toBe("welcome");

    fake.state.screen = "scoped";
    const retryMissing = await runCli(["flow", "run", retryPath, "--within", "#nope", "--json"], envFor(fake));
    expect(retryMissing.code).toBe(1);
    expect(retryMissing.stdout).toContain("scope_not_found");
  });

  test("old flows without R1 fields still run", async () => {
    const fake = await bridge();
    const dir = mkdtempSync(join(tmpdir(), "axui-oldflow-"));
    const flowPath = join(dir, "old.json");
    writeFileSync(
      flowPath,
      JSON.stringify({
        name: "old",
        app: "com.example.app",
        steps: [
          { type: { sel: [{ id: "username" }], text: "bob" } },
          { click: { sel: [{ text: "Login" }] } },
          { assert: { sel: [{ textContains: "Welcome" }], timeoutMs: 2000 } },
        ],
      }),
    );
    const result = await runCli(["flow", "run", flowPath], envFor(fake));
    expect(result.code).toBe(0);
    expect<string>(fake.state.screen).toBe("welcome");
  });

  test("flow ambiguity fails by default and onAmbiguous:first overrides it", async () => {
    const fake = await bridge();
    fake.state.screen = "dupes";
    const dir = mkdtempSync(join(tmpdir(), "axui-flowamb-"));
    const strictPath = join(dir, "strict.json");
    writeFileSync(
      strictPath,
      JSON.stringify({
        name: "strict",
        app: "com.example.app",
        steps: [{ click: { sel: [{ text: "Open" }] } }],
      }),
    );
    const strict = await runCli(["flow", "run", strictPath, "--json"], envFor(fake));
    expect(strict.code).toBe(1);
    const record = obj(JSON.parse(strict.stdout.trim().split("\n")[0]));
    expect(record.code).toBe("ambiguous");
    expect(obj(record.untrusted).provenance).toBe("device-ui");
    const candidates = list(record.candidates).map(obj);
    expect(candidates.length).toBe(2);
    for (const candidate of candidates) {
      expect(Array.isArray(candidate.path)).toBe(true);
      expect(typeof candidate.role).toBe("string");
    }
    const chosen = candidates.find((candidate) => candidate.suggested !== undefined);
    expect(chosen).toBeDefined();
    const suggested = chosen?.suggested;
    expect(suggested).toBeDefined();

    const suggestedPath = join(dir, "suggested.json");
    writeFileSync(
      suggestedPath,
      JSON.stringify({
        name: "suggested",
        app: "com.example.app",
        steps: [{ click: { sel: suggested } }],
      }),
    );
    const roundTrip = await runCli(["flow", "run", suggestedPath, "--json"], envFor(fake));
    expect(roundTrip.code).toBe(0);
    const clicked = obj(JSON.parse(roundTrip.stdout.trim().split("\n")[0]));
    expect(obj(clicked.value).key).toBe(chosen?.key);
    fake.state.screen = "dupes";

    const firstPath = join(dir, "first.json");
    writeFileSync(
      firstPath,
      JSON.stringify({
        name: "first",
        app: "com.example.app",
        steps: [{ click: { sel: [{ text: "Open" }] }, onAmbiguous: "first" }],
      }),
    );
    const first = await runCli(["flow", "run", firstPath, "--json"], envFor(fake));
    expect(first.code).toBe(0);
    expect(first.stderr).toContain("ambiguous target");
  });
});

describe("within on explicit targets", () => {
  function scopedTree(): TreeInfo {
    const target = { ...uiNode("0.0.0", "Target"), id: "target", gid: "aaaaaaaaaaaa" };
    const scope = { ...uiNode("0.0", "Scope", false, [target]), id: "scope" };
    const outside = { ...uiNode("0.1", "Outside"), id: "outside", gid: "aaaaaaaaaaaa" };
    const root = { ...uiNode("0", "", false, [scope, outside]), cls: "android.widget.FrameLayout" };
    return {
      pkg: "com.example.app",
      activity: ".Main",
      screen: { width: 100, height: 100 },
      rotation: 0,
      density: 1,
      ts: 1,
      hash: "scoped-targets",
      root,
    };
  }

  test("--sid outside --within is rejected; an in-scope sid resolves", () => {
    const tree = scopedTree();
    const outside = resolveCandidates(tree, { sid: "sid-0.1", action: "click", within: [{ id: "scope" }] });
    expect(outside.candidate).toBeNull();
    expect(outside.candidates).toEqual([]);
    expect(outside.scopeMissing).toBe(false);

    const inside = resolveCandidates(tree, { sid: "sid-0.0.0", action: "click", within: [{ id: "scope" }] });
    expect(inside.candidate?.key).toBe("0.0.0");

    const missing = resolveCandidates(tree, { sid: "sid-0.0.0", action: "click", within: [{ id: "nope" }] });
    expect(missing.scopeMissing).toBe(true);
  });

  test("--gid only returns matches inside --within", () => {
    const tree = scopedTree();
    const scoped = resolveCandidates(tree, { gid: "aaaaaaaaaaaa", action: "click", within: [{ id: "scope" }] });
    expect(scoped.candidates.map((candidate) => candidate.key)).toEqual(["0.0.0"]);
    expect(scoped.ambiguous).toBe(false);

    const none = resolveCandidates(tree, { gid: "aaaaaaaaaaaa", action: "click", within: [{ id: "outside" }] });
    expect(none.candidate).toBeNull();
    expect(none.candidates).toEqual([]);
  });
});

describe("runWithRecovery fast paths", () => {
  function appTree(): TreeInfo {
    return {
      pkg: "com.example.app",
      activity: ".Main",
      screen: { width: 1080, height: 2400 },
      rotation: 0,
      density: 1,
      ts: 1,
      hash: "app-tree",
      root: uiNode("0", "", false, [uiNode("0.0", "Target")]),
    };
  }

  function budgets() {
    return {
      deadline: Number.POSITIVE_INFINITY,
      maxRecover: 2,
      maxScroll: 0,
      maxBack: 0,
      maxRelaunch: 0,
      allowBack: true,
      allowDismiss: false,
      allowRelaunch: false,
      state: { scrolls: 0, backs: 0, relaunches: 0 },
    };
  }

  test("initialTree removes the first-attempt tree dump", async () => {
    const tree = appTree();
    const reused = new TreeCountBridge(tree);
    const outcome = await runWithRecovery({
      client: reused,
      journal: new Journal(),
      step: 1,
      action: "click",
      budgets: budgets(),
      initialTree: tree,
      attempt: async () => "ok",
    });
    expect(outcome.attempts).toBe(1);
    expect(reused.treeCalls).toBe(0);

    const dumped = new TreeCountBridge(tree);
    await runWithRecovery({
      client: dumped,
      journal: new Journal(),
      step: 1,
      action: "click",
      budgets: budgets(),
      attempt: async () => "ok",
    });
    expect(dumped.treeCalls).toBe(1);
  });

  test("loop_detected stops the ladder immediately", async () => {
    const bridge = new TreeCountBridge(appTree());
    const failure = Object.assign(new Error("repeated screen state"), { code: "loop_detected" });
    let attempts = 0;
    let caught: unknown;
    try {
      await runWithRecovery({
        client: bridge,
        journal: new Journal(),
        step: 1,
        action: "click",
        budgets: budgets(),
        attempt: async () => {
          attempts++;
          throw failure;
        },
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBe(failure);
    expect(attempts).toBe(1);
  });
});

describe("--allow-permissions", () => {
  test("default auto never clicks a permission dialog", async () => {
    const fake = await bridge();
    fake.state.pkg = "com.android.permissioncontroller";
    fake.state.screen = "dialog";
    const result = await runCli(
      ["auto", "click definitely-absent", "--max-scroll", "0", "--no-back", "--json"],
      envFor(fake),
    );
    expect(result.code).toBe(1);
    const doc = obj(JSON.parse(result.stdout));
    expect(doc.code).toBe("exhausted");
    expect(String(list(doc.errors).join(" "))).toContain("--allow-permissions");
    expect(fake.state.lastAction).toBeNull();
    expect(fake.state.screen).toBe("dialog");
  });

  test("grants before settle/BACK even when BACK would cancel the dialog", async () => {
    const client = new BackCancelsBridge();
    const state: BudgetState = { scrolls: 0, backs: 0, relaunches: 0, grants: [] };
    const outcome = await runWithRecovery({
      client,
      journal: new Journal(),
      step: 1,
      action: "click",
      budgets: {
        deadline: Number.POSITIVE_INFINITY,
        maxRecover: 2,
        maxScroll: 5,
        maxBack: 2,
        maxRelaunch: 1,
        allowBack: true,
        allowDismiss: true,
        allowRelaunch: false,
        allowPermissions: true,
        state,
      },
      attempt: async () => {
        if (!client.granted) throw new OpError("not_found", "missing");
        return "ok";
      },
    });
    expect(outcome.permissions.map((grant) => grant.label)).toEqual(["Allow"]);
    expect(client.backCalls).toBe(0);
    expect(client.idleCalls).toBe(0);
  });

  test("non-dialog screens in a permission package keep the normal ladder", async () => {
    const client = new DialogBridge([permissionTree("com.miui.securitycenter", null, null)]);
    const state: BudgetState = { scrolls: 0, backs: 0, relaunches: 0, grants: [] };
    let attempts = 0;
    const outcome = await runWithRecovery({
      client,
      journal: new Journal(),
      step: 1,
      action: "click",
      budgets: {
        deadline: Number.POSITIVE_INFINITY,
        maxRecover: 2,
        maxScroll: 0,
        maxBack: 0,
        maxRelaunch: 0,
        allowBack: false,
        allowDismiss: true,
        allowRelaunch: false,
        allowPermissions: false,
        state,
      },
      attempt: async () => {
        attempts++;
        if (attempts === 1) throw new OpError("not_found", "missing");
        return "ok";
      },
    });
    expect(outcome.value).toBe("ok");
    expect(outcome.permissions).toEqual([]);
    expect(attempts).toBe(2);
  });

  test("Android 8/9 packageinstaller dialogs grant only with the flag", async () => {
    for (const pkg of ["com.android.packageinstaller", "com.google.android.packageinstaller"]) {
      const tree = permissionTree(pkg, "Allow");
      expect(permissionTarget(tree)?.label).toBe("Allow");

      const offState: BudgetState = { scrolls: 0, backs: 0, relaunches: 0, grants: [] };
      const off = new DialogBridge([tree]);
      let offError: unknown;
      try {
        await runWithRecovery({
          client: off,
          journal: new Journal(),
          step: 1,
          action: "click",
          budgets: {
            deadline: Number.POSITIVE_INFINITY,
            maxRecover: 2,
            maxScroll: 0,
            maxBack: 0,
            maxRelaunch: 0,
            allowBack: false,
            allowDismiss: true,
            allowRelaunch: false,
            allowPermissions: false,
            state: offState,
          },
          attempt: async () => {
            throw new OpError("not_found", "missing");
          },
        });
      } catch (err) {
        offError = err;
      }
      expect(offError).toBeInstanceOf(ExhaustedError);
      expect(off.clicks).toHaveLength(0);

      const onState: BudgetState = { scrolls: 0, backs: 0, relaunches: 0, grants: [] };
      const on = new DialogBridge([tree]);
      let attempts = 0;
      const outcome = await runWithRecovery({
        client: on,
        journal: new Journal(),
        step: 1,
        action: "click",
        budgets: {
          deadline: Number.POSITIVE_INFINITY,
          maxRecover: 2,
          maxScroll: 0,
          maxBack: 0,
          maxRelaunch: 0,
          allowBack: false,
          allowDismiss: true,
          allowRelaunch: false,
          allowPermissions: true,
          state: onState,
        },
        attempt: async () => {
          attempts++;
          if (attempts === 1) throw new OpError("not_found", "missing");
          return "ok";
        },
      });
      expect(outcome.permissions.map((grant) => grant.pkg)).toEqual([pkg]);
    }
  });

  test("flag taps Allow on a fake permissioncontroller dialog and logs the grant", async () => {
    const fake = await bridge();
    fake.state.pkg = "com.android.permissioncontroller";
    fake.state.screen = "dialog";
    const result = await runCli(
      ["auto", "click Target row", "--allow-permissions", "--no-dismiss", "--no-back", "--max-scroll", "0", "--json"],
      envFor(fake),
    );
    expect(fake.state.lastAction).toBe("click:Allow");
    const doc = obj(JSON.parse(result.stdout));
    expect(String(list(doc.warnings).join(" "))).toContain(
      'permission: granted com.android.permissioncontroller "Allow"',
    );
  });

  test("recognizes permission dialogs but refuses Deny-only, deny-shaped and unknown packages", () => {
    const allow = permissionTree("com.android.permissioncontroller", "Allow");
    expect(permissionTarget(allow)?.label).toBe("Allow");
    expect(permissionTarget(permissionTree("com.android.permissioncontroller", null))).toBeNull();
    expect(permissionTarget(permissionTree("com.android.permissioncontroller", "Allow", null))).toBeNull();
    expect(permissionTarget(permissionTree("com.example.app", "Allow"))).toBeNull();
    expect(permissionTarget(permissionTree("com.lbe.security.miui", "Allow"))).toBeNull();
  });

  test("accepts Russian labels and MIUI permission package", () => {
    expect(permissionTarget(permissionTree("com.miui.securitycenter", "Разрешить"))?.label).toBe("Разрешить");
    expect(permissionTarget(permissionTree("com.android.permissioncontroller", "Только в этот раз"))?.label).toBe(
      "Только в этот раз",
    );
    expect(
      permissionTarget(permissionTree("com.android.permissioncontroller", "При использовании приложения"))?.label,
    ).toBe("При использовании приложения");
  });

  test("refuses accessibility, install-unknown, overlay, IME and default-app dialogs", () => {
    for (const title of [
      "Accessibility",
      "Install unknown apps",
      "Display over other apps",
      "Input method",
      "Default browser",
    ]) {
      const tree = permissionTree("com.android.permissioncontroller", "Allow");
      tree.root.children.unshift(uiNode("0.9", title, false));
      expect(permissionTarget(tree)).toBeNull();
    }
  });

  test("multiple permission dialogs are all accepted without a grant cap", async () => {
    const dialogs = [
      permissionTree("com.android.permissioncontroller", "Allow"),
      permissionTree("com.android.permissioncontroller", "While using the app"),
      permissionTree("com.android.permissioncontroller", "Only this time"),
    ];
    const client = new DialogBridge(dialogs);
    const state: BudgetState = { scrolls: 0, backs: 0, relaunches: 0, grants: [] };
    let error: unknown;
    try {
      await runWithRecovery({
        client,
        journal: new Journal(),
        step: 1,
        action: "click",
        budgets: {
          deadline: Number.POSITIVE_INFINITY,
          maxRecover: 1,
          maxScroll: 0,
          maxBack: 0,
          maxRelaunch: 0,
          allowBack: false,
          allowDismiss: false,
          allowRelaunch: false,
          allowPermissions: true,
          state,
        },
        attempt: async () => {
          throw new OpError("unverified", "still missing");
        },
      });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(ExhaustedError);
    expect(client.clicks).toHaveLength(3);
    expect((state.grants ?? []).map((grant) => grant.label)).toEqual([
      "Allow",
      "While using the app",
      "Only this time",
    ]);
  });
});

describe("offscreen clipping, scroll scope, dialogs and IME recovery", () => {
  function treeWith(root: UiNode, width = 100, height = 100): TreeInfo {
    return {
      pkg: "com.example.app",
      activity: ".Main",
      screen: { width, height },
      rotation: 0,
      density: 1,
      ts: 1,
      hash: `tree:${width}x${height}`,
      root,
    };
  }

  function nodeAt(key: string, bounds: Bounds, extra: Partial<UiNode> = {}): UiNode {
    return { ...uiNode(key, "", false), bounds, ...extra };
  }

  test("isOffscreenNode clips against the screen and scrollable ancestors", () => {
    const far = nodeAt("0.0", [150, 0, 200, 50]);
    const partial = nodeAt("0.1", [95, -5, 150, 10]);
    const pane = nodeAt("0.2", [0, 0, 100, 50], {
      scrollable: true,
      children: [nodeAt("0.2.0", [0, 60, 50, 80])],
    });
    const tree = treeWith(nodeAt("0", [0, 0, 100, 100], { children: [far, partial, pane] }));
    expect(isOffscreenNode(tree, far)).toBe(true);
    expect(isOffscreenNode(tree, partial)).toBe(false);
    expect(isOffscreenNode(tree, pane.children[0]!)).toBe(true);
  });

  test("isOffscreenNode treats a 0x0 screen as onscreen", () => {
    const far = nodeAt("0.0", [900, 900, 950, 950]);
    const tree = treeWith(nodeAt("0", [0, 0, 100, 100], { children: [far] }), 0, 0);
    expect(isOffscreenNode(tree, far)).toBe(false);
  });

  test("isOffscreenNode clips the viewport against IME bounds", () => {
    const covered = nodeAt("0.0", [0, 180, 50, 220]);
    const above = nodeAt("0.1", [0, 20, 50, 60]);
    const tree = treeWith(nodeAt("0", [0, 0, 100, 240], { children: [covered, above] }), 100, 240);
    const ime: Bounds = [0, 160, 100, 240];
    expect(isOffscreenNode(tree, covered)).toBe(false);
    expect(isOffscreenNode(tree, covered, ime)).toBe(true);
    expect(isOffscreenNode(tree, above, ime)).toBe(false);
  });

  test("an unverified swipe fallback reports no scroll", async () => {
    const client = new SwipeFallbackBridge();
    const scrollable = nodeAt("0.0", [0, 0, 100, 100], { scrollable: true });
    const tree = treeWith(nodeAt("0", [0, 0, 100, 200], { children: [scrollable] }), 100, 200);
    expect(await scrollOnce(client, tree, null)).toBe(false);
    expect(client.swipeCalls).toBe(1);
  });

  test("scrollablesWithin returns every scrollable in pre-order within the scope", () => {
    const inner = nodeAt("0.1.0", [0, 0, 50, 50], { scrollable: true });
    const outer = nodeAt("0.1", [0, 0, 100, 100], { scrollable: true, text: "Results", children: [inner] });
    const other = nodeAt("0.2", [0, 0, 20, 20], { scrollable: true });
    const tree = treeWith(nodeAt("0", [0, 0, 100, 100], { children: [outer, other] }));
    expect(scrollablesWithin(tree).map((node) => node.key)).toEqual(["0.1", "0.1.0", "0.2"]);
    expect(scrollablesWithin(tree, [{ text: "Results" }]).map((node) => node.key)).toEqual(["0.1", "0.1.0"]);
    expect(scrollablesWithin(tree, [{ text: "Absent" }])).toEqual([]);
  });

  test("dismissDialog accepts safe EN/RU labels for gms and vending", async () => {
    for (const [pkg, label] of [
      ["com.google.android.gms", "Not now"],
      ["com.google.android.gms", "Не сейчас"],
      ["com.android.vending", "Нет, спасибо"],
    ] as const) {
      const tree = permissionTree(pkg, null, null);
      tree.root.children = [uiNode("0.0", label)];
      const client = new DialogBridge([tree]);
      expect(await dismissDialog(client, tree)).toBe(true);
      expect(client.clicks).toHaveLength(1);
    }
  });

  test("dismissDialog never taps destructive gms/vending controls", async () => {
    for (const [pkg, label] of [
      ["com.google.android.gms", "Update"],
      ["com.google.android.gms", "Обновить"],
      ["com.android.vending", "Buy"],
      ["com.android.vending", "Оплатить"],
    ] as const) {
      const tree = permissionTree(pkg, null, null);
      tree.root.children = [uiNode("0.0", label)];
      const client = new DialogBridge([tree]);
      expect(await dismissDialog(client, tree)).toBe(false);
      expect(client.clicks).toHaveLength(0);
    }
  });

  test("unverified action behind an IME presses BACK before the ladder", async () => {
    const client = new ImeBridge(true);
    const state: BudgetState = { scrolls: 0, backs: 0, relaunches: 0, grants: [] };
    let counted = 0;
    let attempts = 0;
    const outcome = await runWithRecovery({
      client,
      journal: new Journal(),
      step: 1,
      action: "click",
      budgets: {
        deadline: Number.POSITIVE_INFINITY,
        maxRecover: 2,
        maxScroll: 2,
        maxBack: 1,
        maxRelaunch: 0,
        allowBack: true,
        allowDismiss: false,
        allowRelaunch: false,
        state,
        countAction: () => {
          counted++;
        },
      },
      attempt: async () => {
        attempts++;
        if (attempts === 1) throw unverifiedError();
        return "ok";
      },
    });
    expect(outcome.value).toBe("ok");
    expect(outcome.strategies).toEqual(["ime-back"]);
    expect(client.backCalls).toBe(1);
    expect(state.backs).toBe(1);
    expect(state.scrolls).toBe(0);
    expect(counted).toBe(1);
    expect(attempts).toBe(2);
  });

  test("unverified action without an IME keeps the normal BACK rung", async () => {
    const client = new ImeBridge(false);
    const state: BudgetState = { scrolls: 0, backs: 0, relaunches: 0, grants: [] };
    let attempts = 0;
    const outcome = await runWithRecovery({
      client,
      journal: new Journal(),
      step: 1,
      action: "click",
      budgets: {
        deadline: Number.POSITIVE_INFINITY,
        maxRecover: 2,
        maxScroll: 0,
        maxBack: 1,
        maxRelaunch: 0,
        allowBack: true,
        allowDismiss: false,
        allowRelaunch: false,
        state,
      },
      attempt: async () => {
        attempts++;
        if (attempts === 1) throw unverifiedError();
        return "ok";
      },
    });
    expect(outcome.strategies).toEqual(["back"]);
    expect(client.backCalls).toBe(1);
    expect(state.backs).toBe(1);
  });

  test("IME-back respects maxRecover: 0", async () => {
    const client = new ImeBridge(true);
    const state: BudgetState = { scrolls: 0, backs: 0, relaunches: 0, grants: [] };
    let error: unknown;
    try {
      await runWithRecovery({
        client,
        journal: new Journal(),
        step: 1,
        action: "click",
        budgets: {
          deadline: Number.POSITIVE_INFINITY,
          maxRecover: 0,
          maxScroll: 2,
          maxBack: 1,
          maxRelaunch: 0,
          allowBack: true,
          allowDismiss: false,
          allowRelaunch: false,
          state,
        },
        attempt: async () => {
          throw unverifiedError();
        },
      });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(ExhaustedError);
    expect(client.backCalls).toBe(0);
    expect(state.backs).toBe(0);
  });

  test("inactive input-method window still triggers IME-back", async () => {
    const client = new ImeBridge(true, { imeActive: false });
    const state: BudgetState = { scrolls: 0, backs: 0, relaunches: 0, grants: [] };
    let attempts = 0;
    const outcome = await runWithRecovery({
      client,
      journal: new Journal(),
      step: 1,
      action: "click",
      budgets: {
        deadline: Number.POSITIVE_INFINITY,
        maxRecover: 2,
        maxScroll: 1,
        maxBack: 1,
        maxRelaunch: 0,
        allowBack: true,
        allowDismiss: false,
        allowRelaunch: false,
        state,
      },
      attempt: async () => {
        attempts++;
        if (attempts === 1) throw unverifiedError();
        return "ok";
      },
    });
    expect(outcome.strategies).toEqual(["ime-back"]);
    expect(client.backCalls).toBe(1);
  });

  test("failed post-BACK windows query with an unchanged tree is not an IME dismissal", async () => {
    const client = new ImeBridge(true, { failWindowsAfterBack: true, treeChangesAfterBack: false });
    const state: BudgetState = { scrolls: 0, backs: 0, relaunches: 0, grants: [] };
    let attempts = 0;
    let error: unknown;
    try {
      await runWithRecovery({
        client,
        journal: new Journal(),
        step: 1,
        action: "click",
        budgets: {
          deadline: Number.POSITIVE_INFINITY,
          maxRecover: 2,
          maxScroll: 0,
          maxBack: 1,
          maxRelaunch: 0,
          allowBack: true,
          allowDismiss: false,
          allowRelaunch: false,
          state,
        },
        attempt: async () => {
          attempts++;
          if (attempts === 1) throw unverifiedError();
          return "ok";
        },
      });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(ExhaustedError);
    expect(client.backCalls).toBe(1);
    expect(state.backs).toBe(1);
    expect(attempts).toBe(1);
  });

  test("disjoint scrollable ancestors make a spanning child offscreen", () => {
    const spanning = nodeAt("0.0.0.0", [0, 0, 200, 200]);
    const inner = nodeAt("0.0.0", [60, 60, 120, 120], { scrollable: true, children: [spanning] });
    const outer = nodeAt("0.0", [0, 0, 50, 50], { scrollable: true, children: [inner] });
    const tree = treeWith(nodeAt("0", [0, 0, 100, 100], { children: [outer] }));
    expect(isOffscreenNode(tree, spanning)).toBe(true);
  });

  test("relaunch fatal error propagates instead of collapsing into ExhaustedError", async () => {
    const client = new ImeBridge(false);
    let err: unknown;
    try {
      await runWithRecovery({
        client,
        journal: new Journal(),
        step: 1,
        action: "click",
        budgets: {
          deadline: Number.POSITIVE_INFINITY,
          maxRecover: 5,
          maxScroll: 0,
          maxBack: 0,
          maxRelaunch: 1,
          allowBack: false,
          allowDismiss: false,
          allowRelaunch: true,
        },
        attempt: async () => {
          throw new OpError("not_found", "missing");
        },
        relaunch: async () => {
          throw new OpError("landed_other_pkg", "wrong app");
        },
      });
    } catch (caught) {
      err = caught;
    }
    expect(err).toBeInstanceOf(OpError);
    expect((err as OpError).code).toBe("landed_other_pkg");
  });
  test("BACK that exits originPkg triggers relaunch instead of reporting back success", async () => {
    const inside: TreeInfo = { ...treeWith(nodeAt("0", [0, 0, 1080, 2400]), 1080, 2400), pkg: "com.example.app", hash: "in-1" };
    const outside: TreeInfo = { ...treeWith(nodeAt("0", [0, 0, 1080, 2400]), 1080, 2400), pkg: "com.termux", hash: "out-1" };
    let current = inside;
    let relaunched = 0;
    const client = {
      async call<O extends OpName>(op: O): Promise<CommandResult> {
        if (op === "tree") return { ok: true, value: current, ms: 1 };
        if (op === "key") {
          current = outside;
          return { ok: true, value: {}, ms: 1 };
        }
        return { ok: true, value: {}, ms: 1 };
      },
    } as unknown as BridgeClient;

    let attempts = 0;
    const outcome = await runWithRecovery({
      client,
      journal: new Journal(),
      step: 1,
      action: "click",
      budgets: {
        deadline: Number.POSITIVE_INFINITY,
        maxRecover: 2,
        maxScroll: 0,
        maxBack: 1,
        maxRelaunch: 1,
        allowBack: true,
        allowDismiss: false,
        allowRelaunch: true,
        originPkg: "com.example.app",
      },
      relaunch: async () => {
        relaunched += 1;
        current = inside;
      },
      attempt: async () => {
        attempts += 1;
        if (attempts === 1) throw new OpError("unverified", "missing");
        return "recovered";
      },
    });
    expect(outcome.value).toBe("recovered");
    expect(relaunched).toBe(1);
    expect(outcome.strategies).toContain("back+relaunch");
  });
});
