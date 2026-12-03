import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { BridgeClient } from "../src/client.ts";
import {
  MAX_BYTES,
  MAX_SCREENS,
  buildGraph,
  createGraphRecorder,
  findInGraph,
  graphDir,
  listGraphs,
  listScreens,
  loadGraphByKeys,
  pruneGraphs,
  recordScreen,
  resolveAppVersion,
  resolveDeviceKey,
  saveGraph,
  shortestPath,
  showScreen,
} from "../src/graph.ts";
import type { GraphFile, GraphScreen, TreeInfo, UiNode } from "../src/types.ts";

function node(overrides: Partial<UiNode> & { cls: string; key: string }, children: UiNode[] = []): UiNode {
  return {
    key: overrides.key,
    idx: overrides.idx ?? 0,
    depth: overrides.depth ?? 0,
    sid: overrides.sid ?? "",
    gid: overrides.gid ?? "",
    cls: overrides.cls,
    id: overrides.id ?? "",
    text: overrides.text ?? "",
    desc: overrides.desc ?? "",
    pkg: overrides.pkg ?? "com.example.app",
    bounds: overrides.bounds ?? [0, 0, 100, 100],
    clickable: overrides.clickable ?? false,
    longClickable: overrides.longClickable ?? false,
    scrollable: overrides.scrollable ?? false,
    editable: overrides.editable ?? false,
    checkable: overrides.checkable ?? false,
    checked: overrides.checked ?? false,
    selected: overrides.selected ?? false,
    enabled: overrides.enabled ?? true,
    visible: overrides.visible ?? true,
    focused: overrides.focused ?? false,
    children,
  };
}

function tree(
  children: UiNode[],
  hash: string,
  activity = "com.example.app/.Main",
  pkg = "com.example.app",
): TreeInfo {
  return {
    pkg,
    activity,
    screen: { width: 1000, height: 2000 },
    rotation: 0,
    density: 1,
    ts: 0,
    hash,
    root: node({ key: "0", gid: "root", cls: "android.widget.FrameLayout", bounds: [0, 0, 1000, 2000], pkg }, children),
  };
}

function emptyGraph(pkg = "com.example.app"): GraphFile {
  return { schema: 1, device: "test-device", pkg, updatedAt: 0, screens: [], edges: [] };
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "axui-graph-"));
}

function screen(id: string, lastSeen: number, labels: string[] = []): GraphScreen {
  return {
    id,
    fingerprint: `f-${id}`,
    pkg: "com.example.app",
    activity: "com.example.app/.Main",
    windowType: 0,
    labels,
    nodes: [],
    seen: 1,
    lastSeen,
  };
}

function fakeClient(treeA: TreeInfo, treeB: TreeInfo): BridgeClient & { clicks: string[] } {
  let current = treeA;
  const clicks: string[] = [];
  const pkg = treeA.pkg;
  const client = {
    async call(op: string, args: Record<string, unknown> = {}) {
      switch (op) {
        case "tree":
          return { ok: true, value: current, ms: 0 };
        case "currentApp":
          return { ok: true, value: { pkg, activity: treeA.activity }, ms: 0 };
        case "apps":
          return { ok: true, value: { apps: [{ pkg, label: "Example", versionCode: 7, versionName: "1.2.3" }] }, ms: 0 };
        case "idle":
          return { ok: true, value: { stable: true, hash: current.hash, waitedMs: 0 }, ms: 0 };
        case "click":
          clicks.push(String(args.key ?? ""));
          if (current === treeA && args.key === "0.0") current = treeB;
          return { ok: true, value: { key: String(args.key ?? ""), text: "", bounds: [0, 0, 10, 10], byCoord: false }, ms: 0 };
        case "key":
          if (args.name === "back") current = treeA;
          return { ok: true, value: { name: args.name }, ms: 0 };
        default:
          return { ok: false, code: "unknown_op", error: op, ms: 0 };
      }
    },
  } as unknown as BridgeClient;
  return Object.assign(client, { clicks });
}

interface StateMachine {
  pkg: string;
  states: Record<string, TreeInfo>;
  initial: string;
  click?: (state: string, key: string) => string | undefined;
  back?: (state: string) => string | undefined;
}

type MachineClient = BridgeClient & {
  stats: { clicks: string[]; backs: number; appCalls: number; healthCalls: number };
  current(): string;
};

function machineClient(machine: StateMachine): MachineClient {
  let current = machine.initial;
  const stats = { clicks: [] as string[], backs: 0, appCalls: 0, healthCalls: 0 };
  const client = {
    async health() {
      stats.healthCalls += 1;
      return {
        ok: true,
        version: "test",
        overlay: false,
        foreground: true,
        uptimeMs: 0,
        clients: 1,
        lastClientAt: 0,
        agent: {
          connected: true,
          ready: true,
          pkg: machine.pkg,
          sdk: 34,
          model: "Phone",
          manufacturer: "Test",
          brand: "Test",
          lastSeen: 0,
        },
      };
    },
    async call(op: string, args: Record<string, unknown> = {}) {
      const state = machine.states[current];
      switch (op) {
        case "tree":
          return { ok: true, value: state, ms: 0 };
        case "currentApp":
          return { ok: true, value: { pkg: state?.pkg ?? machine.pkg, activity: state?.activity ?? "" }, ms: 0 };
        case "apps":
          stats.appCalls += 1;
          return {
            ok: true,
            value: { apps: [{ pkg: machine.pkg, label: "App", versionCode: 1, versionName: "1.0" }] },
            ms: 0,
          };
        case "idle":
          return { ok: true, value: { stable: true, hash: state?.hash ?? "", waitedMs: 0 }, ms: 0 };
        case "click": {
          const key = String(args.key ?? "");
          stats.clicks.push(key);
          const next = machine.click?.(current, key);
          if (next !== undefined) current = next;
          return { ok: true, value: { key, text: "", bounds: [0, 0, 10, 10], byCoord: false }, ms: 0 };
        }
        case "key":
          if (args.name === "back") {
            stats.backs += 1;
            const next = machine.back?.(current);
            if (next !== undefined) current = next;
          }
          return { ok: true, value: { name: args.name }, ms: 0 };
        default:
          return { ok: false, code: "unknown_op", error: op, ms: 0 };
      }
    },
  } as unknown as BridgeClient;
  return Object.assign(client, { stats, current: () => current });
}

type CountingClient = BridgeClient & { stats: { health: number; apps: number } };

function countingClient(pkgs: string[]): CountingClient {
  const stats = { health: 0, apps: 0 };
  const client = {
    async health() {
      stats.health += 1;
      return {
        agent: { brand: "Test", manufacturer: "Test", model: "Phone", sdk: 34 },
      };
    },
    async call(op: string) {
      if (op !== "apps") return { ok: false, code: "unknown_op", error: op, ms: 0 };
      stats.apps += 1;
      return {
        ok: true,
        value: { apps: pkgs.map((pkg) => ({ pkg, label: pkg, versionCode: 1, versionName: "1.0" })) },
        ms: 0,
      };
    },
  } as unknown as BridgeClient;
  return Object.assign(client, { stats });
}

describe("graph storage", () => {
  test("graphDir honors AX_GRAPH_DIR then XDG_DATA_HOME", () => {
    const saved = { ax: process.env.AX_GRAPH_DIR, xdg: process.env.XDG_DATA_HOME };
    try {
      process.env.AX_GRAPH_DIR = "/tmp/custom";
      expect(graphDir()).toBe("/tmp/custom");
      delete process.env.AX_GRAPH_DIR;
      process.env.XDG_DATA_HOME = "/tmp/xdg";
      expect(graphDir()).toBe("/tmp/xdg/axui/graph");
    } finally {
      if (saved.ax === undefined) delete process.env.AX_GRAPH_DIR;
      else process.env.AX_GRAPH_DIR = saved.ax;
      if (saved.xdg === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = saved.xdg;
    }
  });

  test("sanitizes traversal names, writes atomically, and enforces 0600/0700", () => {
    const dir = tempDir();
    const graph = emptyGraph("../evil");
    graph.device = "../../etc";
    const path = saveGraph(graph, { dir });
    expect(path.startsWith(`${dir}/`)).toBe(true);
    expect(basename(path)).toMatch(/^[A-Za-z0-9._-]+\.json$/);
    expect(basename(path)).not.toContain("..");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(readFileSync(path, "utf8")).toContain('"pkg":"../evil"');
    expect(readdirSync(dir).some((name) => name.includes(".tmp."))).toBe(false);
    const loaded = loadGraphByKeys("../../etc", "../evil", { dir });
    expect(loaded.pkg).toBe("../evil");
    expect(loaded.device).toBe("../../etc");
  });

  test("appVersion change invalidates a stored graph", () => {
    const dir = tempDir();
    const graph = emptyGraph();
    graph.appVersion = "1:1.0";
    graph.screens.push(screen("s1", 1));
    saveGraph(graph, { dir });
    expect(loadGraphByKeys("test-device", graph.pkg, { dir, appVersion: "1:1.0" }).screens).toHaveLength(1);
    const upgraded = loadGraphByKeys("test-device", graph.pkg, { dir, appVersion: "2:2.0" });
    expect(upgraded.screens).toHaveLength(0);
    expect(upgraded.appVersion).toBe("2:2.0");
  });

  test("evicts the oldest screens above MAX_SCREENS", () => {
    const dir = tempDir();
    const graph = emptyGraph();
    for (let i = 0; i < MAX_SCREENS + 5; i += 1) graph.screens.push(screen(`s${i}`, i));
    saveGraph(graph, { dir });
    const loaded = loadGraphByKeys("test-device", graph.pkg, { dir });
    expect(loaded.screens).toHaveLength(MAX_SCREENS);
    expect(loaded.screens.some((entry) => entry.id === "s0")).toBe(false);
    expect(loaded.screens.some((entry) => entry.id === `s${MAX_SCREENS + 4}`)).toBe(true);
  });

  test("evicts oldest screens until the file is under MAX_BYTES", () => {
    const dir = tempDir();
    const graph = emptyGraph();
    for (let i = 0; i < 12; i += 1) {
      graph.screens.push(screen(`big${i}`, i, [`${i}-${"x".repeat(250_000)}`]));
    }
    const path = saveGraph(graph, { dir });
    expect(statSync(path).size).toBeLessThanOrEqual(MAX_BYTES);
    const loaded = loadGraphByKeys("test-device", graph.pkg, { dir });
    expect(loaded.screens.length).toBeLessThan(12);
    expect(loaded.screens.some((entry) => entry.id === "big11")).toBe(true);
    expect(loaded.screens.some((entry) => entry.id === "big0")).toBe(false);
  });
});

describe("graph queries", () => {
  test("records screens, sorts screens, finds text, and builds shortest paths", () => {
    const graph = emptyGraph();
    const a = tree([node({ key: "0.0", gid: "wifi", cls: "android.widget.TextView", text: "Wi-Fi" })], "hash-a");
    const b = tree(
      [node({ key: "0.0", gid: "detail", cls: "android.widget.Button", id: "detail_button", text: "Details", clickable: true })],
      "hash-b",
    );
    const screenA = recordScreen(graph, a);
    const screenB = recordScreen(graph, b);
    expect(screenA).toBeDefined();
    expect(screenB).toBeDefined();
    screenA!.lastSeen = 2;
    screenB!.lastSeen = 5;
    expect(listScreens(graph).map((entry) => entry.id)).toEqual([screenB!.id, screenA!.id]);
    expect(showScreen(graph, screenA!.id)).toBe(screenA!);
    expect(showScreen(graph, "missing")).toBeUndefined();

    expect(findInGraph(graph, "wi-fi")[0]?.matched).toBe("label");
    expect(findInGraph(graph, "wifi").some((hit) => hit.matched === "gid")).toBe(true);
    expect(findInGraph(graph, "detail_button").some((hit) => hit.matched === "id")).toBe(true);
    expect(findInGraph(graph, "text").some((hit) => hit.matched === "role")).toBe(true);
    expect(findInGraph(graph, "   ")).toHaveLength(0);

    graph.edges.push({
      from: screenA!.id,
      to: screenB!.id,
      action: { kind: "click", gid: "wifi" },
      seen: 1,
      ok: 1,
      lastSeen: 1,
    });
    expect(shortestPath(graph, screenA!.id, { toScreenId: screenB!.id })).toHaveLength(1);
    expect(shortestPath(graph, screenA!.id, "Details")).toHaveLength(1);
    expect(shortestPath(graph, screenA!.id, { toQuery: "Details" })).toHaveLength(1);
    expect(shortestPath(graph, screenA!.id, { matchScreen: (entry) => entry.id === screenB!.id })).toHaveLength(1);
    expect(shortestPath(graph, screenB!.id, { toScreenId: screenA!.id })).toBeNull();
    expect(shortestPath(graph, screenA!.id, {})).toBeNull();
  });

  test("records a screen with no interactive nodes", () => {
    const graph = emptyGraph();
    expect(recordScreen(graph, tree([], "h1"))).toBeDefined();
    expect(graph.screens).toHaveLength(1);
  });

  test("prune removes stale edges and unreferenced screens", () => {
    const dir = tempDir();
    const graph = emptyGraph();
    graph.screens.push(screen("s1", 1), screen("s2", 2));
    graph.edges.push({
      from: "s1",
      to: "s2",
      action: { kind: "click", gid: "" },
      seen: 1,
      ok: 1,
      lastSeen: 1,
    });
    saveGraph(graph, { dir });
    const result = pruneGraphs({ dir, olderThanMs: 10 });
    expect(result.removedEdges).toBe(1);
    expect(result.removedScreens).toBe(2);
    expect(result.removedFiles).toBe(1);
    expect(loadGraphByKeys("test-device", graph.pkg, { dir }).edges).toHaveLength(0);
  });

  test("prune with pkg only touches that app", () => {
    const dir = tempDir();
    const stale = emptyGraph("com.example.a");
    stale.screens.push(screen("a1", 1));
    saveGraph(stale, { dir });
    const recent = emptyGraph("com.example.b");
    recent.screens.push({ ...screen("b1", Date.now()), pkg: recent.pkg });
    saveGraph(recent, { dir });

    const result = pruneGraphs({ dir, pkg: "com.example.a", olderThanMs: 1_000 });
    expect(result.removedFiles).toBe(1);
    const entries = listGraphs(dir);
    expect(entries.some((entry) => entry.pkg === "com.example.a")).toBe(false);
    expect(entries.some((entry) => entry.pkg === "com.example.b")).toBe(true);
  });
});

describe("graph recorder", () => {
  test("caches health and apps once per pkg and run, and skips foreign/permission windows", async () => {
    const dir = tempDir();
    const pkgA = "com.example.a";
    const pkgB = "com.example.b";
    const client = countingClient([pkgA, pkgB]);
    const recorder = createGraphRecorder(client, { dir });
    const a1 = tree([node({ key: "0.0", gid: "a1", cls: "android.widget.TextView", text: "Alpha", pkg: pkgA })], "a1", "com.example.a/.Main", pkgA);
    const a2 = tree([node({ key: "0.0", gid: "a2", cls: "android.widget.TextView", text: "Beta", pkg: pkgA })], "a2", "com.example.a/.Main", pkgA);
    const b1 = tree([node({ key: "0.0", gid: "b1", cls: "android.widget.TextView", text: "Gamma", pkg: pkgB })], "b1", "com.example.b/.Main", pkgB);
    const b2 = tree([node({ key: "0.0", gid: "b2", cls: "android.widget.TextView", text: "Delta", pkg: pkgB })], "b2", "com.example.b/.Main", pkgB);

    await recorder.recordTransition(a1, a2, { action: "click", gid: "a1" });
    await recorder.recordTransition(a1, a2, { action: "click", gid: "a1" });
    await recorder.recordTransition(b1, b2, { action: "click", gid: "b1" });
    await recorder.flush();

    expect(client.stats.health).toBe(1);
    expect(client.stats.apps).toBe(2);
    const entries = listGraphs(dir);
    expect(entries).toHaveLength(2);
    const graphA = loadGraphByKeys("Test-Phone-sdk34", pkgA, { dir });
    const graphB = loadGraphByKeys("Test-Phone-sdk34", pkgB, { dir });
    expect(graphA.edges).toHaveLength(1);
    expect(graphA.edges[0]?.seen).toBe(2);
    expect(graphA.edges[0]?.ok).toBe(2);
    expect(graphB.edges[0]?.seen).toBe(1);

    const foreign = tree([], "foreign", "com.other/.Main", "com.other");
    await recorder.recordTransition(a1, foreign, { action: "click", gid: "a1" });
    expect(client.stats.apps).toBe(2);
    expect(await recorder.recordScreen(tree([], "perm", "x", "com.android.permissioncontroller"))).toBeUndefined();
    expect(await recorder.recordScreen(tree([], "sys", "x", "com.android.systemui"))).toBeUndefined();
    expect(listGraphs(dir)).toHaveLength(2);
  });
});

describe("graph crawler", () => {
  test("resolve helpers fall back cleanly", async () => {
    const broken = {
      async call() {
        throw new Error("down");
      },
      async health() {
        throw new Error("down");
      },
    } as unknown as BridgeClient;
    expect(await resolveDeviceKey(broken)).toBe("default");
    expect(await resolveAppVersion(broken, "com.example.app")).toBeUndefined();
  });

  test("crawls safe controls, records an edge, and skips destructive/session labels", async () => {
    const dir = tempDir();
    const pkg = "com.example.app";
    const treeA = tree(
      [
        node({ key: "0.0", gid: "btn-open", cls: "android.widget.Button", id: "open", text: "Open", clickable: true }),
        node({ key: "0.1", gid: "btn-delete", cls: "android.widget.Button", id: "delete", text: "Delete", clickable: true }),
        node({ key: "0.2", gid: "btn-logout", cls: "android.widget.Button", id: "logout", text: "Log out", clickable: true }),
      ],
      "hash-a",
    );
    const treeB = tree([node({ key: "0.0", gid: "txt-detail", cls: "android.widget.TextView", text: "Details" })], "hash-b");
    const client = fakeClient(treeA, treeB);
    const result = await buildGraph(client, {
      dir,
      deviceKey: "test-device",
      maxScreens: 5,
      maxActions: 5,
      timeoutMs: 5000,
    });
    expect(result.pkg).toBe(pkg);
    expect(result.screens).toBe(2);
    expect(result.edges).toBe(1);
    expect(result.skipped).toBeGreaterThanOrEqual(2);
    expect(result.saved).toBe(true);
    expect(client.clicks).not.toContain("0.1");
    expect(client.clicks).not.toContain("0.2");
    const graph = loadGraphByKeys("test-device", pkg, { dir });
    expect(graph.screens).toHaveLength(2);
    expect(graph.edges).toHaveLength(1);
    expect(graph.edges[0]?.from).not.toBe(graph.edges[0]?.to);
    expect(graph.edges[0]?.action.kind).toBe("click");
  });

  test("respects maxScreens before storing the next screen", async () => {
    const dir = tempDir();
    const states: Record<string, TreeInfo> = {};
    for (let i = 0; i < 4; i += 1) {
      states[`s${i}`] = tree(
        [node({ key: "0.0", gid: `next-${i}`, cls: "android.widget.Button", id: `next-${i}`, text: "Next", clickable: true })],
        `hash-${i}`,
      );
    }
    const client = machineClient({
      pkg: "com.example.app",
      states,
      initial: "s0",
      click: (state, key) => {
        if (key !== "0.0") return undefined;
        const index = Number(state.slice(1)) + 1;
        return index < 4 ? `s${index}` : undefined;
      },
      back: (state) => {
        const index = Number(state.slice(1));
        return index > 0 ? `s${index - 1}` : undefined;
      },
    });
    const result = await buildGraph(client, {
      dir,
      deviceKey: "test-device",
      maxScreens: 2,
      maxActions: 10,
      maxDepth: 5,
      timeoutMs: 5000,
    });
    expect(result.screens).toBe(2);
    expect(result.edges).toBe(1);
    expect(result.skipped).toBeGreaterThanOrEqual(1);
    expect(loadGraphByKeys("test-device", "com.example.app", { dir }).screens).toHaveLength(2);
  });

  test("respects maxActions", async () => {
    const dir = tempDir();
    const home = tree(
      [
        node({ key: "0.0", gid: "a", cls: "android.widget.Button", id: "a", text: "A", clickable: true }),
        node({ key: "0.1", gid: "b", cls: "android.widget.Button", id: "b", text: "B", clickable: true }),
        node({ key: "0.2", gid: "c", cls: "android.widget.Button", id: "c", text: "C", clickable: true }),
      ],
      "home",
    );
    const client = machineClient({ pkg: "com.example.app", states: { home }, initial: "home" });
    const result = await buildGraph(client, {
      dir,
      deviceKey: "test-device",
      maxScreens: 5,
      maxActions: 1,
      timeoutMs: 5000,
    });
    expect(result.screens).toBe(1);
    expect(client.stats.clicks).toHaveLength(1);
    expect(result.failures.some((failure) => failure.reason.includes("budget"))).toBe(true);
  });

  test("presses BACK after leaving targetPkg and continues when it returns", async () => {
    const dir = tempDir();
    const home = tree(
      [node({ key: "0.0", gid: "open", cls: "android.widget.Button", id: "open", text: "Open", clickable: true })],
      "home",
    );
    const foreign = tree(
      [node({ key: "0.0", gid: "elsewhere", cls: "android.widget.TextView", text: "Elsewhere", pkg: "com.other.app" })],
      "foreign",
      "com.other.app/.Main",
      "com.other.app",
    );
    const client = machineClient({
      pkg: "com.example.app",
      states: { home, foreign },
      initial: "home",
      click: (state, key) => (state === "home" && key === "0.0" ? "foreign" : undefined),
      back: (state) => (state === "foreign" ? "home" : undefined),
    });
    const result = await buildGraph(client, {
      dir,
      deviceKey: "test-device",
      maxScreens: 5,
      maxActions: 5,
      timeoutMs: 5000,
    });
    expect(result.screens).toBe(1);
    expect(result.edges).toBe(0);
    expect(result.failures.some((failure) => failure.reason.includes("left the target app"))).toBe(true);
    expect(client.stats.backs).toBe(1);
    expect(loadGraphByKeys("test-device", "com.example.app", { dir }).screens).toHaveLength(1);
  });

  test("stops when BACK cannot restore targetPkg", async () => {
    const dir = tempDir();
    const home = tree(
      [node({ key: "0.0", gid: "open", cls: "android.widget.Button", id: "open", text: "Open", clickable: true })],
      "home",
    );
    const foreign = tree(
      [node({ key: "0.0", gid: "elsewhere", cls: "android.widget.TextView", text: "Elsewhere", pkg: "com.other.app" })],
      "foreign",
      "com.other.app/.Main",
      "com.other.app",
    );
    const client = machineClient({
      pkg: "com.example.app",
      states: { home, foreign },
      initial: "home",
      click: (state, key) => (state === "home" && key === "0.0" ? "foreign" : undefined),
      back: (state) => (state === "foreign" ? "foreign" : undefined),
    });
    const result = await buildGraph(client, {
      dir,
      deviceKey: "test-device",
      maxScreens: 5,
      maxActions: 5,
      timeoutMs: 5000,
    });
    expect(result.screens).toBe(1);
    expect(result.failures.some((failure) => failure.reason.includes("left the target app"))).toBe(true);
    expect(client.stats.backs).toBe(3);
    expect(result.saved).toBe(true);
  });
});
