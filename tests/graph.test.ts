import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { BridgeClient } from "../src/client.ts";
import {
  MAX_BYTES,
  MAX_SCREENS,
  buildGraph,
  createGraphRecorder,
  exportGraphDot,
  exportGraphMermaid,
  findInGraph,
  graphDir,
  graphFilePath,
  listGraphs,
  listScreens,
  loadGraph,
  loadGraphByKeys,
  pathToFlow,
  peekClientGraph,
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
    const path = saveGraph(graph, { dir, persistLabels: true });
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
    const a = tree([node({ key: "0.0", gid: "wifi", cls: "android.widget.TextView", text: "Wi-Fi", clickable: true })], "hash-a");
    const b = tree(
      [node({ key: "0.0", gid: "detail", cls: "android.widget.Button", id: "detail_button", text: "Details", clickable: true })],
      "hash-b",
    );
    const screenA = recordScreen(graph, a, { persistLabels: true });
    const screenB = recordScreen(graph, b, { persistLabels: true });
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
    expect(client.stats.apps).toBe(3);
    expect(loadGraphByKeys("Test-Phone-sdk34", pkgA, { dir }).edges).toHaveLength(2);
    expect(await recorder.recordScreen(tree([], "perm", "x", "com.android.permissioncontroller"))).toBeUndefined();
    expect(await recorder.recordScreen(tree([], "sys", "x", "com.android.systemui"))).toBeUndefined();
    const miuiPerm = tree(
      [
        node({ key: "0.0", gid: "allow", cls: "android.widget.Button", text: "Allow", clickable: true }),
        node({ key: "0.1", gid: "deny", cls: "android.widget.Button", text: "Don't allow", clickable: true }),
      ],
      "miui-perm",
      "com.miui.securitycenter/.Perm",
      "com.miui.securitycenter",
    );
    expect(await recorder.recordScreen(miuiPerm)).toBeUndefined();
    expect(listGraphs(dir)).toHaveLength(3);
  });
});

describe("graph recorder client cache", () => {
  const pkg = "com.example.app";

  test("two recorders share the device and RAM graph while each checks the version", async () => {
    const dir = tempDir();
    const client = countingClient([pkg]);
    const first = createGraphRecorder(client, { dir });
    await first.recordScreen(
      tree([node({ key: "0.0", gid: "alpha", id: "alpha-btn", cls: "android.widget.Button", clickable: true })], "hash-a"),
    );
    const firstGraph = await first.peekGraph(pkg);
    expect(firstGraph?.screens).toHaveLength(1);
    expect(client.stats.health).toBe(1);
    expect(client.stats.apps).toBe(1);

    const second = createGraphRecorder(client, { dir });
    // RAM graph identity is shared; the version check is fresh for this run.
    expect(await second.peekGraph(pkg)).toBe(firstGraph);
    expect(client.stats.health).toBe(1);
    expect(client.stats.apps).toBe(2);

    await second.recordScreen(
      tree([node({ key: "0.0", gid: "beta", id: "beta-btn", cls: "android.widget.Button", clickable: true })], "hash-b"),
    );
    expect(client.stats.apps).toBe(2);
    expect((await first.peekGraph(pkg))?.screens).toHaveLength(2);
  });

  test("reloads after an external file change and after deletion", async () => {
    const dir = tempDir();
    const client = countingClient([pkg]);
    const first = createGraphRecorder(client, { dir });
    await first.recordScreen(
      tree([node({ key: "0.0", gid: "alpha", id: "alpha-btn", cls: "android.widget.Button", clickable: true })], "hash-a"),
    );
    const path = graphFilePath("Test-Phone-sdk34", pkg, dir);
    expect(existsSync(path)).toBe(true);

    const second = createGraphRecorder(client, { dir });
    expect((await second.peekGraph(pkg))?.screens).toHaveLength(1);

    const external = loadGraphByKeys("Test-Phone-sdk34", pkg, { dir });
    recordScreen(
      external,
      tree([node({ key: "0.0", gid: "beta", id: "beta-btn", cls: "android.widget.Button", clickable: true })], "hash-b"),
    );
    saveGraph(external, { dir });
    // Force a distinct mtime without guessing a wall-clock duration.
    utimesSync(path, 2_000_000_000, 2_000_000_000);
    expect((await second.peekGraph(pkg))?.screens).toHaveLength(2);
    expect(client.stats.apps).toBe(2);

    unlinkSync(path);
    expect(await second.peekGraph(pkg)).toBeUndefined();
    expect(client.stats.apps).toBe(2);

    await second.recordScreen(
      tree([node({ key: "0.0", gid: "gamma", id: "gamma-btn", cls: "android.widget.Button", clickable: true })], "hash-c"),
    );
    expect(loadGraphByKeys("Test-Phone-sdk34", pkg, { dir }).screens).toHaveLength(1);
  });

  test("failed device discovery retries on the next call", async () => {
    const dir = tempDir();
    let healthy = false;
    let healthCalls = 0;
    const client = {
      async health() {
        healthCalls += 1;
        if (!healthy) throw new Error("bridge down");
        return { agent: { brand: "Test", model: "Phone", sdk: 34 } };
      },
      async call(op: string) {
        if (op !== "apps") return { ok: false, code: "unknown_op", error: op, ms: 0 };
        return { ok: true, value: { apps: [{ pkg, label: pkg, versionCode: 1, versionName: "1.0" }] }, ms: 0 };
      },
    } as unknown as BridgeClient;
    const first = createGraphRecorder(client, { dir });
    await first.recordScreen(
      tree([node({ key: "0.0", gid: "alpha", id: "alpha-btn", cls: "android.widget.Button", clickable: true })], "hash-a"),
    );
    expect(healthCalls).toBe(1);

    healthy = true;
    const second = createGraphRecorder(client, { dir });
    expect(await second.peekGraph(pkg)).toBeUndefined();
    expect(healthCalls).toBe(2);
    await second.peekGraph(pkg);
    expect(healthCalls).toBe(2);
  });

  test("malformed health payload clears the cached device key", async () => {
    const dir = tempDir();
    let malformed = true;
    let healthCalls = 0;
    const client = {
      async health() {
        healthCalls += 1;
        return malformed ? {} : { agent: { brand: "Test", model: "Phone", sdk: 34 } };
      },
      async call(op: string) {
        if (op !== "apps") return { ok: false, code: "unknown_op", error: op, ms: 0 };
        return { ok: true, value: { apps: [{ pkg, label: pkg, versionCode: 1, versionName: "1.0" }] }, ms: 0 };
      },
    } as unknown as BridgeClient;
    const first = createGraphRecorder(client, { dir });
    await first.recordScreen(
      tree([node({ key: "0.0", gid: "alpha", id: "alpha-btn", cls: "android.widget.Button", clickable: true })], "hash-a"),
    );
    expect(healthCalls).toBe(1);

    malformed = false;
    const second = createGraphRecorder(client, { dir });
    await second.peekGraph(pkg);
    expect(healthCalls).toBe(2);
  });

  test("failed apps lookup retries instead of caching undefined", async () => {
    const dir = tempDir();
    let appsOk = false;
    let appsCalls = 0;
    const client = {
      async health() {
        return { agent: { brand: "Test", model: "Phone", sdk: 34 } };
      },
      async call(op: string) {
        if (op !== "apps") return { ok: false, code: "unknown_op", error: op, ms: 0 };
        appsCalls += 1;
        if (!appsOk) return { ok: false, code: "device_error", error: "unavailable", ms: 0 };
        return { ok: true, value: { apps: [{ pkg, label: pkg, versionCode: 1, versionName: "1.0" }] }, ms: 0 };
      },
    } as unknown as BridgeClient;
    const rec = createGraphRecorder(client, { dir });
    await rec.recordScreen(
      tree([node({ key: "0.0", gid: "alpha", id: "alpha-btn", cls: "android.widget.Button", clickable: true })], "hash-a"),
    );
    expect(appsCalls).toBe(1);
    expect(loadGraphByKeys("Test-Phone-sdk34", pkg, { dir }).appVersion).toBeUndefined();

    appsOk = true;
    await rec.recordScreen(
      tree([node({ key: "0.0", gid: "beta", id: "beta-btn", cls: "android.widget.Button", clickable: true })], "hash-b"),
    );
    expect(appsCalls).toBe(2);
    const recovered = loadGraphByKeys("Test-Phone-sdk34", pkg, { dir });
    expect(recovered.appVersion).toBe("1:1.0");
    expect(recovered.screens).toHaveLength(1);
  });

  test("a new recorder detects an app upgrade immediately and reuses the RAM graph", async () => {
    const dir = tempDir();
    let versionName = "1.0";
    let appsCalls = 0;
    let healthCalls = 0;
    const client = {
      async health() {
        healthCalls += 1;
        return { agent: { brand: "Test", model: "Phone", sdk: 34 } };
      },
      async call(op: string) {
        if (op !== "apps") return { ok: false, code: "unknown_op", error: op, ms: 0 };
        appsCalls += 1;
        return { ok: true, value: { apps: [{ pkg, label: pkg, versionCode: 1, versionName }] }, ms: 0 };
      },
    } as unknown as BridgeClient;
    const first = createGraphRecorder(client, { dir });
    await first.recordScreen(
      tree([node({ key: "0.0", gid: "alpha", id: "alpha-btn", cls: "android.widget.Button", clickable: true })], "hash-a"),
    );
    expect(appsCalls).toBe(1);
    expect(healthCalls).toBe(1);
    expect(loadGraphByKeys("Test-Phone-sdk34", pkg, { dir }).appVersion).toBe("1:1.0");

    versionName = "2.0";
    const second = createGraphRecorder(client, { dir });
    expect(await second.peekGraph(pkg)).toBeUndefined();
    expect(healthCalls).toBe(1);
    expect(appsCalls).toBe(2);

    await second.recordScreen(
      tree([node({ key: "0.0", gid: "beta", id: "beta-btn", cls: "android.widget.Button", clickable: true })], "hash-b"),
    );
    expect(appsCalls).toBe(2);
    const upgraded = await second.peekGraph(pkg);
    expect(upgraded?.appVersion).toBe("1:2.0");
    expect(upgraded?.screens).toHaveLength(1);

    // A matching-version run still gets the same RAM GraphFile, not a disk read.
    const third = createGraphRecorder(client, { dir });
    expect(await third.peekGraph(pkg)).toBe(upgraded);
    expect(healthCalls).toBe(1);
    expect(appsCalls).toBe(3);
  });

  test("external disk update wins over a stale in-memory app version", async () => {
    const dir = tempDir();
    const client = countingClient([pkg]);
    const rec = createGraphRecorder(client, { dir });
    await rec.recordScreen(
      tree([node({ key: "0.0", gid: "alpha", id: "alpha-btn", cls: "android.widget.Button", clickable: true })], "hash-a"),
    );
    const path = graphFilePath("Test-Phone-sdk34", pkg, dir);
    saveGraph(
      {
        schema: 1,
        device: "Test-Phone-sdk34",
        pkg,
        appVersion: "2:2.0",
        updatedAt: 0,
        screens: [screen("external", 1000)],
        edges: [],
      },
      { dir },
    );
    // Force a distinct mtime without guessing a wall-clock duration.
    utimesSync(path, 2_000_000_000, 2_000_000_000);

    const reloaded = await peekClientGraph(client, pkg, { dir, appVersion: "2:2.0" });
    expect(reloaded?.appVersion).toBe("2:2.0");
    expect(reloaded?.screens.map((entry) => entry.id)).toEqual(["external"]);
  });

  test("sharedCache:false keeps recorder caches separate", async () => {
    const dir = tempDir();
    const client = countingClient([pkg]);
    const first = createGraphRecorder(client, { dir, sharedCache: false });
    await first.recordScreen(
      tree([node({ key: "0.0", gid: "alpha", id: "alpha-btn", cls: "android.widget.Button", clickable: true })], "hash-a"),
    );
    const firstGraph = await first.peekGraph(pkg);
    expect(firstGraph?.screens).toHaveLength(1);

    const second = createGraphRecorder(client, { dir, sharedCache: false });
    const secondGraph = await second.peekGraph(pkg);
    expect(secondGraph?.screens).toHaveLength(1);
    expect(secondGraph).not.toBe(firstGraph);
    expect(client.stats.health).toBe(2);
    expect(client.stats.apps).toBe(2);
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

  test("presses BACK after entering a blocked system window and continues when it returns", async () => {
    const dir = tempDir();
    const home = tree(
      [node({ key: "0.0", gid: "open", cls: "android.widget.Button", id: "open", text: "Open", clickable: true })],
      "home",
    );
    const blocked = tree(
      [node({ key: "0.0", gid: "elsewhere", cls: "android.widget.TextView", text: "SystemUI", pkg: "com.android.systemui" })],
      "blocked",
      "com.android.systemui/.Main",
      "com.android.systemui",
    );
    const client = machineClient({
      pkg: "com.example.app",
      states: { home, blocked },
      initial: "home",
      click: (state, key) => (state === "home" && key === "0.0" ? "blocked" : undefined),
      back: (state) => (state === "blocked" ? "home" : undefined),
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

  test("stops when BACK cannot return from a blocked system window", async () => {
    const dir = tempDir();
    const home = tree(
      [node({ key: "0.0", gid: "open", cls: "android.widget.Button", id: "open", text: "Open", clickable: true })],
      "home",
    );
    const blocked = tree(
      [node({ key: "0.0", gid: "elsewhere", cls: "android.widget.TextView", text: "SystemUI", pkg: "com.android.systemui" })],
      "blocked",
      "com.android.systemui/.Main",
      "com.android.systemui",
    );
    const client = machineClient({
      pkg: "com.example.app",
      states: { home, blocked },
      initial: "home",
      click: (state, key) => (state === "home" && key === "0.0" ? "blocked" : undefined),
      back: (state) => (state === "blocked" ? "blocked" : undefined),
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
    expect(client.stats.backs).toBe(1);
    expect(result.saved).toBe(true);
  });

  test("crawls and records non-blocked cross-package transitions", async () => {
    const dir = tempDir();
    const home = tree(
      [node({ key: "0.0", gid: "battery", cls: "android.widget.Button", id: "battery", text: "Battery", clickable: true })],
      "home",
    );
    const foreign = tree(
      [node({ key: "0.0", gid: "usage", cls: "android.widget.TextView", text: "Usage", pkg: "com.other.app" })],
      "foreign",
      "com.other.app/.Battery",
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
    expect(result.screens).toBe(2);
    expect(result.edges).toBe(1);
    expect(result.failures).toHaveLength(0);
    const originGraph = loadGraphByKeys("test-device", "com.example.app", { dir });
    expect(originGraph.screens).toHaveLength(2);
    expect(originGraph.edges).toHaveLength(1);
    expect(originGraph.screens.some((s) => s.pkg === "com.other.app")).toBe(true);
    const otherGraph = loadGraphByKeys("test-device", "com.other.app", { dir });
    expect(otherGraph.screens).toHaveLength(1);
  });
});


describe("privacy", () => {
  test("omits editable and PII-looking text from summaries and disk", () => {
    const dir = tempDir();
    const secret = tree(
      [
        node({ key: "0.0", gid: "edit", cls: "android.widget.EditText", text: "hunter2 secret", desc: "hunter2 desc", editable: true }),
        node({ key: "0.1", gid: "mail", cls: "android.widget.TextView", text: "alice@example.com" }),
        node({ key: "0.2", gid: "code", cls: "android.widget.TextView", text: "code 123456" }),
        node({ key: "0.3", gid: "long", cls: "android.widget.TextView", text: "x".repeat(70) }),
        node({ key: "0.4", gid: "safe", cls: "android.widget.TextView", text: "Wi-Fi", clickable: true }),
      ],
      "privacy",
    );
    const graph = emptyGraph();
    const stored = recordScreen(graph, secret);
    expect(stored).toBeDefined();
    const byGid = new Map(stored!.nodes.map((entry) => [entry.gid, entry]));
    for (const gid of ["edit", "mail", "code", "long", "safe"]) {
      expect(byGid.get(gid)?.label).toBeUndefined();
      expect(byGid.get(gid)?.desc).toBeUndefined();
    }
    expect(stored!.labels).toEqual([]);

    const path = saveGraph(graph, { dir });
    const raw = readFileSync(path, "utf8");
    for (const value of ["hunter2", "alice@example.com", "code 123456", "x".repeat(70), "Wi-Fi"]) {
      expect(raw).not.toContain(value);
    }
  });

  test("keeps only static control labels and allowlisted dismiss guards", async () => {
    const dir = tempDir();
    const graph = emptyGraph();
    const secret = tree(
      [
        node({ key: "0.0", gid: "title", cls: "android.widget.TextView", text: "Settings" }),
        node({
          key: "0.1",
          gid: "wifi",
          cls: "android.widget.Button",
          text: "Wi-Fi",
          desc: "Open network alice@example.com",
          clickable: true,
        }),
        node(
          { key: "0.2", gid: "dialog", cls: "android.app.AlertDialog", text: "Sign in with code 123456" },
          [
            node({ key: "0.2.0", gid: "ok", cls: "android.widget.Button", text: "OK", clickable: true }),
            node({ key: "0.2.1", gid: "body", cls: "android.widget.TextView", text: "Enter password for alice@example.com" }),
          ],
        ),
      ],
      "labels",
    );
    const stored = recordScreen(graph, secret, { persistLabels: true })!;
    const byGid = new Map(stored.nodes.map((entry) => [entry.gid, entry]));
    expect(byGid.get("title")?.label).toBeUndefined();
    expect(byGid.get("wifi")?.label).toBe("Wi-Fi");
    expect(byGid.get("wifi")?.desc).toBeUndefined();
    expect(byGid.get("body")?.label).toBeUndefined();
    expect(stored.labels).toEqual(["OK", "Wi-Fi"]);

    const before = tree([node({ key: "0.0", gid: "open", cls: "android.widget.Button", text: "Open", clickable: true })], "before");
    const after = tree(
      [
        node({ key: "0.0", gid: "open", cls: "android.widget.Button", text: "Open", clickable: true }),
        node(
          { key: "0.1", gid: "dialog", cls: "android.app.AlertDialog", text: "Enter password for alice@example.com" },
          [node({ key: "0.1.0", gid: "ok", cls: "android.widget.Button", text: "OK", clickable: true })],
        ),
      ],
      "after",
    );
    const recorder = createGraphRecorder(countingClient(["com.example.app"]), {
      dir,
      deviceKey: "test-device",
      persistLabels: true,
    });
    await recorder.recordTransition(before, after, { action: "click", gid: "open" });
    const persisted = loadGraphByKeys("test-device", "com.example.app", { dir });
    expect(persisted.edges[0]?.guards).toEqual(["OK"]);
    expect(JSON.stringify(persisted)).not.toContain("alice@example.com");
    expect(JSON.stringify(persisted)).not.toContain("password");
  });

  test("stores structure only unless persistLabels is enabled", async () => {
    const dir = tempDir();
    const screenTree = tree(
      [
        node({ key: "0.0", gid: "open", cls: "android.widget.Button", id: "open", text: "Open", clickable: true }),
        node({ key: "0.1", gid: "title", cls: "android.widget.TextView", text: "Settings" }),
      ],
      "structure",
    );
    const client = countingClient(["com.example.app"]);
    const recorder = createGraphRecorder(client, { dir, deviceKey: "test-device" });
    await recorder.recordScreen(screenTree);
    const plain = loadGraphByKeys("test-device", "com.example.app", { dir });
    expect(plain.screens[0]?.labels).toEqual([]);
    expect(plain.screens[0]?.nodes.every((entry) => entry.label === undefined)).toBe(true);
    expect(JSON.stringify(plain)).not.toContain("Open");
    expect(JSON.stringify(plain)).not.toContain("Settings");

    const graph = emptyGraph();
    recordScreen(graph, screenTree, { persistLabels: true });
    expect(graph.screens[0]?.labels).toEqual(["Open"]);
    expect(graph.screens[0]?.nodes.find((entry) => entry.gid === "open")?.label).toBe("Open");
    expect(findInGraph(graph, "open").some((hit) => hit.matched === "label")).toBe(true);
  });

  test("omits sensitive dialog guard labels", async () => {
    const dir = tempDir();
    const client = countingClient(["com.example.app"]);
    const recorder = createGraphRecorder(client, { dir, deviceKey: "test-device" });
    const before = tree([node({ key: "0.0", gid: "open", cls: "android.widget.Button", text: "Open", clickable: true })], "before");
    const after = tree(
      [
        node({ key: "0.0", gid: "open", cls: "android.widget.Button", text: "Open", clickable: true }),
        node({ key: "0.1", gid: "dialog", cls: "android.app.AlertDialog", text: "alice@example.com" }),
      ],
      "after",
    );
    await recorder.recordTransition(before, after, { action: "click", gid: "open" });
    const graph = loadGraphByKeys("test-device", "com.example.app", { dir });
    expect(graph.edges[0]?.guards ?? []).not.toContain("alice@example.com");
  });
});

describe("storage hardening", () => {
  test("filenames are collision-resistant and bounded", () => {
    const dir = tempDir();
    const a = graphFilePath("a/b", "c", dir);
    const b = graphFilePath("a:b", "c", dir);
    expect(a).not.toBe(b);
    expect(basename(a)).toMatch(/^[A-Za-z0-9._-]+\.json$/);
    expect(basename(a).length).toBeLessThan(255);
    expect(basename(a)).toContain("__");
  });

  test("loadGraph rejects .. after a symlinked segment", () => {
    const base = tempDir();
    const outside = join(base, "outside");
    mkdirSync(outside, { mode: 0o700 });
    writeFileSync(join(outside, "graph.json"), JSON.stringify(emptyGraph()), { mode: 0o600 });
    symlinkSync(outside, join(base, "link"));
    const escaped = `${join(base, "link")}/../outside/graph.json`;
    expect(loadGraph(escaped).screens).toHaveLength(0);
  });

  test("rejects symlinked graph roots and files", () => {
    const base = tempDir();
    const real = join(base, "real");
    const other = join(base, "other");
    mkdirSync(real, { mode: 0o700 });
    mkdirSync(other, { mode: 0o700 });
    saveGraph(emptyGraph(), { dir: real });
    const realPath = graphFilePath("test-device", "com.example.app", real);
    const linkPath = graphFilePath("test-device", "com.example.app", other);
    symlinkSync(realPath, linkPath);
    expect(loadGraphByKeys("test-device", "com.example.app", { dir: other }).screens).toHaveLength(0);

    const linkRoot = join(base, "link-root");
    symlinkSync(real, linkRoot);
    expect(loadGraphByKeys("test-device", "com.example.app", { dir: linkRoot }).screens).toHaveLength(0);
    expect(() => saveGraph(emptyGraph(), { dir: linkRoot })).toThrow();
  });

  test("rejects oversized files before parsing", () => {
    const dir = tempDir();
    const path = graphFilePath("test-device", "com.example.app", dir);
    writeFileSync(path, "x".repeat(MAX_BYTES + 1), { mode: 0o600 });
    expect(loadGraphByKeys("test-device", "com.example.app", { dir }).screens).toHaveLength(0);
  });

  test("rejects a keyed load whose stored identity does not match", () => {
    const dir = tempDir();
    const path = graphFilePath("test-device", "com.example.app", dir);
    const graph = emptyGraph();
    graph.device = "other-device";
    writeFileSync(path, JSON.stringify(graph), { mode: 0o600 });
    expect(loadGraphByKeys("test-device", "com.example.app", { dir }).screens).toHaveLength(0);
  });

  test("structure-only save strips legacy UI text from every screen and edge", () => {
    const dir = tempDir();
    const graph = emptyGraph();
    const stored = screen("s1", 1, ["Open"]);
    stored.nodes = [
      {
        gid: "open",
        role: "button",
        cls: "android.widget.Button",
        id: "open",
        clickable: true,
        longClickable: false,
        scrollable: false,
        editable: false,
        depth: 0,
        label: "Open",
        desc: "legacy description",
      },
    ];
    graph.screens.push(stored, screen("s2", 2, ["Settings"]));
    graph.edges.push({
      from: "s1",
      to: "s2",
      action: { kind: "click", gid: "open" },
      seen: 1,
      ok: 1,
      lastSeen: 1,
      guards: ["OK"],
    });
    const path = saveGraph(graph, { dir });
    const raw = readFileSync(path, "utf8");
    for (const text of ["Open", "Settings", "legacy description", "OK"]) expect(raw).not.toContain(text);
    const loaded = loadGraphByKeys("test-device", "com.example.app", { dir });
    expect(loaded.screens.every((entry) => entry.labels.length === 0)).toBe(true);
    expect(loaded.screens[0]?.nodes[0]?.label).toBeUndefined();
    expect(loaded.screens[0]?.nodes[0]?.desc).toBeUndefined();
    expect(loaded.edges[0]?.guards).toBeUndefined();

    const labeled = emptyGraph();
    const withText = screen("s1", 1, ["Open"]);
    withText.nodes = [{ ...stored.nodes[0]!, label: "Open", desc: "kept" }];
    labeled.screens.push(withText);
    labeled.edges.push({
      from: "s1",
      to: "s1",
      action: { kind: "click", gid: "open" },
      seen: 1,
      ok: 1,
      lastSeen: 1,
      guards: ["OK"],
    });
    saveGraph(labeled, { dir, persistLabels: true });
    const kept = loadGraphByKeys("test-device", "com.example.app", { dir });
    expect(kept.screens[0]?.labels).toEqual(["Open"]);
    expect(kept.screens[0]?.nodes[0]?.desc).toBe("kept");
    expect(kept.edges[0]?.guards).toEqual(["OK"]);
  });

  test("invalidates an unversioned cache when a version appears", () => {
    const dir = tempDir();
    const graph = emptyGraph();
    graph.screens.push(screen("s1", 1));
    saveGraph(graph, { dir });
    const loaded = loadGraphByKeys("test-device", graph.pkg, { dir, appVersion: "1:1.0" });
    expect(loaded.screens).toHaveLength(0);
    expect(loaded.appVersion).toBe("1:1.0");
  });

  test("prefers the most-observed equal-length path", () => {
    const graph = emptyGraph();
    for (const id of ["S", "A", "B", "T"]) graph.screens.push(screen(id, 1));
    const edge = (from: string, to: string, gid: string, seen: number) => ({
      from,
      to,
      action: { kind: "click" as const, gid },
      seen,
      ok: seen,
      lastSeen: 1,
    });
    graph.edges.push(edge("S", "A", "a", 1), edge("S", "B", "b", 9), edge("A", "T", "a", 1), edge("B", "T", "b", 1));
    const path = shortestPath(graph, "S", { toScreenId: "T" });
    expect(path?.map((step) => step.to)).toEqual(["B", "T"]);
  });
});

  test("allows a 0755 ancestor with a 0700 leaf", () => {
    const base = tempDir();
    const parent = join(base, "parent");
    const leaf = join(parent, "leaf");
    mkdirSync(parent, { mode: 0o755 });
    chmodSync(parent, 0o755);
    mkdirSync(leaf, { mode: 0o700 });
    const path = saveGraph(emptyGraph(), { dir: leaf });
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test("rejects a group-writable custom-path ancestor", () => {
    const base = tempDir();
    const group = join(base, "group");
    const leaf = join(group, "leaf");
    mkdirSync(group, { mode: 0o700 });
    chmodSync(group, 0o775);
    mkdirSync(leaf, { mode: 0o700 });
    expect(() => saveGraph(emptyGraph(), { dir: leaf })).toThrow(/group|unsafe/);
  });

  test("prune preserves labels saved with persistLabels", () => {
    const dir = tempDir();
    const graph = emptyGraph();
    const first = screen("s1", Date.now(), ["Keep"]);
    first.nodes = [
      {
        gid: "keep",
        role: "button",
        cls: "android.widget.Button",
        id: "keep",
        clickable: true,
        longClickable: false,
        scrollable: false,
        editable: false,
        depth: 0,
        label: "Keep",
      },
    ];
    graph.screens.push(first, screen("s2", Date.now()));
    graph.edges.push({
      from: "s1",
      to: "s2",
      action: { kind: "click", gid: "keep" },
      seen: 1,
      ok: 1,
      lastSeen: Date.now(),
    });
    saveGraph(graph, { dir, persistLabels: true });
    pruneGraphs({ dir, olderThanMs: 60_000 });
    const loaded = loadGraphByKeys("test-device", "com.example.app", { dir });
    expect(loaded.screens.find((entry) => entry.id === "s1")?.labels).toEqual(["Keep"]);
    expect(loaded.screens.find((entry) => entry.id === "s1")?.nodes[0]?.label).toBe("Keep");
  });

  test("rejects .. after a symlinked segment before creating directories", () => {
    const base = tempDir();
    const outside = join(base, "outside");
    mkdirSync(outside, { mode: 0o700 });
    symlinkSync(outside, join(base, "link"));
    const escaped = `${join(base, "link")}/../created/leaf`;
    expect(() => saveGraph(emptyGraph(), { dir: escaped })).toThrow(/unsafe/);
    expect(existsSync(join(base, "created"))).toBe(false);
  });

  test("rejects group/world-accessible graph directories", () => {
    for (const mode of [0o770, 0o777]) {
      const dir = tempDir();
      saveGraph(emptyGraph(), { dir });
      chmodSync(dir, mode);
      try {
        expect(loadGraphByKeys("test-device", "com.example.app", { dir }).screens).toHaveLength(0);
        expect(listGraphs(dir)).toHaveLength(0);
        expect(() => saveGraph(emptyGraph(), { dir })).toThrow();
      } finally {
        chmodSync(dir, 0o700);
      }
    }
  });

  test("prune ignores files whose stored identity does not match their name", () => {
    const dir = tempDir();
    const graph = emptyGraph();
    graph.screens.push(screen("stale", 1));
    const wrong = join(dir, "mismatch.json");
    writeFileSync(wrong, JSON.stringify(graph), { mode: 0o600 });
    const result = pruneGraphs({ dir, olderThanMs: 10 });
    expect(result.removedScreens).toBe(0);
    expect(readdirSync(dir)).toContain("mismatch.json");
  });

describe("crawler safety", () => {
  test("rejects a container whose descendant label is destructive", async () => {
    const dir = tempDir();
    const home = tree(
      [
        node({ key: "0.0", gid: "card", cls: "android.widget.LinearLayout", id: "card", clickable: true }, [
          node({ key: "0.0.0", gid: "child-delete", cls: "android.widget.TextView", id: "child-delete", text: "Delete" }),
        ]),
      ],
      "home",
    );
    const client = machineClient({ pkg: "com.example.app", states: { home }, initial: "home" });
    const result = await buildGraph(client, {
      dir,
      deviceKey: "test-device",
      maxActions: 5,
      timeoutMs: 5000,
    });
    expect(client.stats.clicks).toHaveLength(0);
    expect(result.skipped).toBeGreaterThanOrEqual(1);
  });

  test("aborts when the live tree changes before the tap", async () => {
    const dir = tempDir();
    const original = tree(
      [node({ key: "0.0", gid: "open", cls: "android.widget.Button", id: "open", text: "Open", clickable: true })],
      "one",
    );
    const changed = tree(
      [
        node({ key: "0.0", gid: "open1", cls: "android.widget.Button", id: "open1", text: "Open", clickable: true }),
        node({ key: "0.1", gid: "open2", cls: "android.widget.Button", id: "open2", text: "Open", clickable: true }),
      ],
      "two",
    );
    let treeCalls = 0;
    let clicks = 0;
    const client = {
      async call(op: string) {
        if (op === "tree") {
          treeCalls += 1;
          return { ok: true, value: treeCalls === 1 ? original : changed, ms: 0 };
        }
        if (op === "currentApp") {
          return { ok: true, value: { pkg: "com.example.app", activity: "com.example.app/.Main" }, ms: 0 };
        }
        if (op === "apps") {
          return { ok: true, value: { apps: [{ pkg: "com.example.app", label: "App", versionCode: 1, versionName: "1.0" }] }, ms: 0 };
        }
        if (op === "click") {
          clicks += 1;
          return { ok: true, value: { key: "0.0", text: "", bounds: [0, 0, 1, 1], byCoord: false }, ms: 0 };
        }
        if (op === "idle") return { ok: true, value: { stable: true, hash: "", waitedMs: 0 }, ms: 0 };
        if (op === "key") return { ok: true, value: { name: "back" }, ms: 0 };
        return { ok: false, code: "unknown_op", error: op, ms: 0 };
      },
    } as unknown as BridgeClient;
    const result = await buildGraph(client, {
      dir,
      deviceKey: "test-device",
      maxActions: 3,
      timeoutMs: 5000,
    });
    expect(clicks).toBe(0);
    expect(result.failures.some((failure) => failure.reason.includes("uniquely"))).toBe(true);
  });

  test("counts BACK against maxActions and stops unwinding extra BACKs", async () => {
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
      maxScreens: 5,
      maxActions: 2,
      maxDepth: 5,
      timeoutMs: 5000,
    });
    expect(result.screens).toBe(3);
    expect(client.stats.clicks).toHaveLength(2);
    expect(client.stats.backs).toBe(0);
    expect(result.saved).toBe(true);
  });

  test("recognizes a variant screen while backing out", async () => {
    const dir = tempDir();
    const home = tree(
      [node({ key: "0.0", gid: "open", cls: "android.widget.Button", id: "open", text: "Open", clickable: true })],
      "home",
    );
    const child = tree(
      [node({ key: "0.0", gid: "detail", cls: "android.widget.TextView", id: "detail", text: "Detail" })],
      "child",
    );
    const variant = tree(
      [node({ key: "0.0", gid: "open", cls: "android.widget.Button", id: "open", text: "Open again", clickable: true })],
      "variant",
      "com.example.app/.Main",
    );
    const client = machineClient({
      pkg: "com.example.app",
      states: { home, child, variant },
      initial: "home",
      click: (state, key) => (state === "home" && key === "0.0" ? "child" : undefined),
      back: (state) => (state === "child" ? "variant" : "home"),
    });
    const result = await buildGraph(client, {
      dir,
      deviceKey: "test-device",
      maxScreens: 5,
      maxActions: 10,
      timeoutMs: 5000,
    });
    expect(result.saved).toBe(true);
    expect(client.stats.backs).toBe(1);
    expect(client.current()).toBe("variant");
    expect(loadGraphByKeys("test-device", "com.example.app", { dir }).screens).toHaveLength(2);
  });

  test("requires the exact fingerprint when backing out", async () => {
    const dir = tempDir();
    const home = tree(
      [node({ key: "0.0", gid: "open", cls: "android.widget.Button", id: "open", text: "Open", clickable: true })],
      "home",
    );
    const child = tree(
      [node({ key: "0.0", gid: "detail", cls: "android.widget.TextView", id: "detail", text: "Detail" })],
      "child",
    );
    const variant = tree(
      [node({ key: "0.0", gid: "open", cls: "android.widget.Button", id: "open", text: "Open again", clickable: true })],
      "variant",
    );
    const client = machineClient({
      pkg: "com.example.app",
      states: { home, child, variant },
      initial: "home",
      click: (state, key) => (state === "home" && key === "0.0" ? "child" : undefined),
      back: (state) => (state === "child" ? "variant" : state === "variant" ? "home" : undefined),
    });
    const result = await buildGraph(client, {
      dir,
      deviceKey: "test-device",
      maxScreens: 5,
      maxActions: 10,
      timeoutMs: 5000,
      persistLabels: true,
    });
    expect(result.saved).toBe(true);
    expect(client.stats.backs).toBe(2);
    expect(client.current()).toBe("home");
  });

  test("times out a stalled click body within the crawl budget", async () => {
    const dir = tempDir();
    const home = tree(
      [node({ key: "0.0", gid: "open", cls: "android.widget.Button", id: "open", text: "Open", clickable: true })],
      "home",
    );
    const client = {
      async call(op: string) {
        if (op === "tree") return { ok: true, value: home, ms: 0 };
        if (op === "currentApp") return { ok: true, value: { pkg: home.pkg, activity: home.activity }, ms: 0 };
        if (op === "apps") return { ok: true, value: { apps: [{ pkg: home.pkg, versionCode: 1, versionName: "1.0" }] }, ms: 0 };
        if (op === "idle") return { ok: true, value: { stable: true, hash: home.hash, waitedMs: 0 }, ms: 0 };
        if (op === "click") return new Promise(() => {});
        return { ok: false, code: "unknown_op", error: op, ms: 0 };
      },
    } as unknown as BridgeClient;
    const started = Date.now();
    const result = await buildGraph(client, {
      dir,
      deviceKey: "test-device",
      maxActions: 3,
      timeoutMs: 250,
    });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(result.failures.some((failure) => failure.reason.includes("click timed out"))).toBe(true);
  });

  test("backs out when a tap changes only the fingerprint", async () => {
    const dir = tempDir();
    const home = tree(
      [node({ key: "0.0", gid: "open", cls: "android.widget.Button", id: "open", text: "Open", clickable: true })],
      "home",
    );
    const variant = tree(
      [node({ key: "0.0", gid: "open", cls: "android.widget.Button", id: "open", text: "Open again", clickable: true })],
      "variant",
    );
    const client = machineClient({
      pkg: "com.example.app",
      states: { home, variant },
      initial: "home",
      click: (state, key) => (state === "home" && key === "0.0" ? "variant" : undefined),
      back: (state) => (state === "variant" ? "home" : undefined),
    });
    const result = await buildGraph(client, {
      dir,
      deviceKey: "test-device",
      maxActions: 5,
      timeoutMs: 5000,
      persistLabels: true,
    });
    expect(client.stats.clicks).toEqual(["0.0"]);
    expect(client.stats.backs).toBe(1);
    expect(client.current()).toBe("home");
    expect(result.saved).toBe(true);
  });

  test("reports saved:false when the graph directory cannot be written", async () => {
    const base = tempDir();
    const blocked = join(base, "blocked");
    writeFileSync(blocked, "not a directory");
    const home = tree([], "home");
    const client = machineClient({ pkg: "com.example.app", states: { home }, initial: "home" });
    const result = await buildGraph(client, {
      dir: blocked,
      deviceKey: "test-device",
      maxActions: 2,
      timeoutMs: 5000,
    });
    expect(result.saved).toBe(false);
  });

  test("resolves app labels and refuses blocked packages before launch", async () => {
    const dir = tempDir();
    const calls: string[] = [];
    const client = {
      async health() {
        return { agent: { brand: "Test", model: "Phone", sdk: 34 } };
      },
      async call(op: string) {
        calls.push(op);
        if (op === "apps") {
          return {
            ok: true,
            value: { apps: [{ pkg: "com.android.permissioncontroller", label: "Permission", versionCode: 1 }] },
            ms: 0,
          };
        }
        return { ok: false, code: "unexpected", error: op, ms: 0 };
      },
    } as unknown as BridgeClient;
    const result = await buildGraph(client, { app: "Permission", dir, deviceKey: "test-device", timeoutMs: 5000 });
    expect(calls).toContain("apps");
    expect(calls).not.toContain("launch");
    expect(result.failures.some((failure) => failure.reason.includes("system package"))).toBe(true);
  });

  test("refuses permission/package hosts before launch", async () => {
    const dir = tempDir();
    const home = tree([], "home");
    const client = machineClient({ pkg: "com.example.app", states: { home }, initial: "home" });
    const result = await buildGraph(client, {
      app: "com.android.permissioncontroller",
      dir,
      deviceKey: "test-device",
      timeoutMs: 5000,
    });
    expect(result.failures.some((failure) => failure.reason.includes("system package"))).toBe(true);
    expect(client.stats.healthCalls).toBe(0);
    expect(client.stats.appCalls).toBe(0);
  });

  test("existing non-private leaf directory is rejected without changing its permissions", () => {
    const dir = tempDir();
    chmodSync(dir, 0o755);
    try {
      expect(() => saveGraph(emptyGraph(), { dir })).toThrow(/group\/world-accessible/);
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  test("type transitions store only gid (no valueHash of typed secrets)", async () => {
    const dir = tempDir();
    const before = tree([node({ key: "0.0", gid: "pin", cls: "android.widget.EditText", editable: true })], "a");
    const after = tree([node({ key: "0.0", gid: "pin", cls: "android.widget.EditText", editable: true })], "b");
    const client = machineClient({ pkg: "com.example.app", states: { a: before }, initial: "a" });
    const rec = createGraphRecorder(client, { dir, deviceKey: "test-device" });
    await rec.recordTransition(before, after, { action: "type", gid: "pin", target: "1234" });
    const loaded = loadGraphByKeys("test-device", "com.example.app", { dir });
    expect(loaded.edges[0]?.action).toEqual({ kind: "type", gid: "pin" });
  });

  test("noteInput suppresses echoed typed tokens even with persistLabels: true", async () => {
    const dir = tempDir();
    const before = tree([node({ key: "0.0", gid: "ok", cls: "android.widget.Button", text: "Continue", clickable: true })], "a");
    const after = tree(
      [
        node({ key: "0.0", gid: "echo", cls: "android.widget.Button", text: "Hi secret42", clickable: true }),
        node({ key: "0.1", gid: "save", cls: "android.widget.Button", text: "Save", clickable: true }),
      ],
      "b",
    );
    const client = machineClient({ pkg: "com.example.app", states: { a: before }, initial: "a" });
    const rec = createGraphRecorder(client, { dir, deviceKey: "test-device", persistLabels: true });
    rec.noteInput("secret42");
    await rec.recordTransition(before, after, { action: "type", gid: "pin" });
    const loaded = loadGraphByKeys("test-device", "com.example.app", { dir });
    const screenB = loaded.screens.find((s) => s.id !== loaded.screens[0]?.id) ?? loaded.screens[1];
    expect(screenB?.labels).toEqual(["Save"]);
    expect(screenB?.nodes.find((n) => n.gid === "echo")?.label).toBeUndefined();
  });
});
describe("graph export and pathToFlow", () => {
  test("exports valid mermaid and dot diagrams and converts paths to Flow JSON", () => {
    const graph = emptyGraph();
    graph.screens.push(
      {
        id: "scr1",
        fingerprint: "fp1",
        pkg: "com.example.app",
        activity: "com.example.app/.Home",
        windowType: 0,
        labels: ["Home"],
        nodes: [
          {
            gid: "gid_open_001",
            role: "button",
            cls: "android.widget.Button",
            id: "com.example.app:id/open",
            label: "Open",
            clickable: true,
            longClickable: false,
            scrollable: false,
            editable: false,
            depth: 1,
          },
        ],
        seen: 1,
        lastSeen: 1000,
      },
      {
        id: "scr2",
        fingerprint: "fp2",
        pkg: "com.example.app",
        activity: "com.example.app/.Detail",
        windowType: 0,
        labels: ["Detail"],
        nodes: [],
        seen: 1,
        lastSeen: 1000,
      },
    );
    graph.edges.push({
      from: "scr1",
      to: "scr2",
      action: { kind: "click", gid: "gid_open_001" },
      seen: 1,
      ok: 1,
      lastSeen: 1000,
    });
    const mmd = exportGraphMermaid(graph);
    expect(mmd).toContain("flowchart LR");
    expect(mmd).toContain("s_scr1");
    expect(mmd).toContain("-->|\"click:gid_op\"| s_scr2");

    const dot = exportGraphDot(graph);
    expect(dot).toContain("digraph \"com.example.app\"");
    expect(dot).toContain("\"s_scr1\" -> \"s_scr2\"");

    const path = shortestPath(graph, "scr1", "scr2");
    expect(path).not.toBeNull();
    const flow = pathToFlow(graph, path!);
    expect(flow.app).toBe("com.example.app");
    expect(flow.steps).toEqual([
      { launch: { app: "com.example.app" } },
      { click: { sel: [{ id: "com.example.app:id/open" }] } },
    ]);
  });

  test("peekGraph does not create empty graph files on disk", async () => {
    const dir = tempDir();
    const client = machineClient({
      pkg: "com.example.app",
      states: { a: tree([node({ key: "0.0", gid: "ok", cls: "android.widget.Button", clickable: true })], "a") },
      initial: "a",
    });
    const rec = createGraphRecorder(client, { dir, deviceKey: "test-device" });
    expect(await rec.peekGraph("com.example.app")).toBeUndefined();
    expect(await rec.flush()).toBe(true);
    expect(readdirSync(dir)).toHaveLength(0);
  });
});
