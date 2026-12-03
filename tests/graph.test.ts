import { describe, expect, test } from "bun:test";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { BridgeClient } from "../src/client.ts";
import {
  MAX_SCREENS,
  buildGraph,
  findInGraph,
  graphDir,
  loadGraphByKeys,
  pruneGraphs,
  recordScreen,
  resolveAppVersion,
  resolveDeviceKey,
  saveGraph,
  shortestPath,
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

function tree(children: UiNode[], hash: string, activity = "com.example.app/.Main"): TreeInfo {
  return {
    pkg: "com.example.app",
    activity,
    screen: { width: 1000, height: 2000 },
    rotation: 0,
    density: 1,
    ts: 0,
    hash,
    root: node({ key: "0", gid: "root", cls: "android.widget.FrameLayout", bounds: [0, 0, 1000, 2000] }, children),
  };
}

function emptyGraph(pkg = "com.example.app"): GraphFile {
  return { schema: 1, device: "test-device", pkg, updatedAt: 0, screens: [], edges: [] };
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "axui-graph-"));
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
          return {
            ok: true,
            value: { apps: [{ pkg, label: "Example", versionCode: 7, versionName: "1.2.3" }] },
            ms: 0,
          };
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

  test("sanitizes filenames, writes 0600, and loads by keys", () => {
    const dir = tempDir();
    const graph = emptyGraph("../evil");
    graph.device = "../../etc";
    const path = saveGraph(graph, { dir });
    expect(path.startsWith(`${dir}/`)).toBe(true);
    expect(basename(path)).toMatch(/^[A-Za-z0-9._-]+\.json$/);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    const loaded = loadGraphByKeys("../../etc", "../evil", { dir });
    expect(loaded.pkg).toBe("../evil");
    expect(loaded.device).toBe("../../etc");
  });

  test("appVersion change invalidates a stored graph", () => {
    const dir = tempDir();
    const graph = emptyGraph();
    graph.appVersion = "1:1.0";
    graph.screens.push({
      id: "s1",
      fingerprint: "f1",
      pkg: graph.pkg,
      activity: "a",
      windowType: 0,
      labels: [],
      nodes: [],
      seen: 1,
      lastSeen: 1,
    });
    saveGraph(graph, { dir });
    expect(loadGraphByKeys("test-device", graph.pkg, { dir, appVersion: "1:1.0" }).screens).toHaveLength(1);
    const upgraded = loadGraphByKeys("test-device", graph.pkg, { dir, appVersion: "2:2.0" });
    expect(upgraded.screens).toHaveLength(0);
    expect(upgraded.appVersion).toBe("2:2.0");
  });

  test("evicts the oldest screens above MAX_SCREENS", () => {
    const dir = tempDir();
    const graph = emptyGraph();
    for (let i = 0; i < MAX_SCREENS + 5; i += 1) {
      graph.screens.push({
        id: `s${i}`,
        fingerprint: `f${i}`,
        pkg: graph.pkg,
        activity: "a",
        windowType: 0,
        labels: [],
        nodes: [],
        seen: 1,
        lastSeen: i,
      });
    }
    saveGraph(graph, { dir });
    const loaded = loadGraphByKeys("test-device", graph.pkg, { dir });
    expect(loaded.screens).toHaveLength(MAX_SCREENS);
    expect(loaded.screens.some((screen) => screen.id === "s0")).toBe(false);
  });
});

describe("graph queries", () => {
  test("records screens, finds text, and builds shortest paths", () => {
    const graph = emptyGraph();
    const a = tree(
      [node({ key: "0.0", gid: "wifi", cls: "android.widget.TextView", text: "Wi-Fi" })],
      "hash-a",
    );
    const b = tree(
      [node({ key: "0.0", gid: "detail", cls: "android.widget.TextView", text: "Details" })],
      "hash-b",
    );
    const screenA = recordScreen(graph, a);
    const screenB = recordScreen(graph, b);
    expect(screenA).toBeDefined();
    expect(screenB).toBeDefined();
    const hits = findInGraph(graph, "wi-fi");
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]?.matched).toBe("label");

    graph.edges.push({
      from: screenA!.id,
      to: screenB!.id,
      action: { kind: "click", gid: "wifi" },
      seen: 1,
      ok: 1,
      lastSeen: 1,
    });
    const path = shortestPath(graph, screenA!.id, { toScreenId: screenB!.id });
    expect(path).toHaveLength(1);
    expect(path?.[0]?.to).toBe(screenB!.id);
    expect(shortestPath(graph, screenA!.id, "Details")).toHaveLength(1);
    expect(shortestPath(graph, screenB!.id, { toScreenId: screenA!.id })).toBeNull();
  });

  test("records a screen with no interactive nodes", () => {
    const graph = emptyGraph();
    const screen = recordScreen(graph, tree([], "h1"));
    expect(screen).toBeDefined();
    expect(graph.screens).toHaveLength(1);
  });

  test("prune removes stale edges and unreferenced screens", () => {
    const dir = tempDir();
    const graph = emptyGraph();
    const screen: GraphScreen = {
      id: "s1",
      fingerprint: "f1",
      pkg: graph.pkg,
      activity: "a",
      windowType: 0,
      labels: [],
      nodes: [],
      seen: 1,
      lastSeen: 1,
    };
    graph.screens.push(screen, { ...screen, id: "s2", fingerprint: "f2", lastSeen: 2 });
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
});

describe("graph recorder and crawler", () => {
  test("resolve helpers fall back cleanly", async () => {
    const broken = { async call() { throw new Error("down"); }, async health() { throw new Error("down"); } } as unknown as BridgeClient;
    expect(await resolveDeviceKey(broken)).toBe("default");
    expect(await resolveAppVersion(broken, "com.example.app")).toBeUndefined();
  });

  test("crawls safe controls, records an edge, and skips destructive labels", async () => {
    const dir = tempDir();
    const pkg = "com.example.app";
    const treeA = tree(
      [
        node({ key: "0.0", gid: "btn-open", cls: "android.widget.Button", id: "open", text: "Open", clickable: true }),
        node({ key: "0.1", gid: "btn-delete", cls: "android.widget.Button", id: "delete", text: "Delete", clickable: true }),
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
    expect(result.skipped).toBeGreaterThanOrEqual(1);
    expect(result.saved).toBe(true);
    expect(client.clicks).not.toContain("0.1");
    const graph = loadGraphByKeys("test-device", pkg, { dir });
    expect(graph.screens).toHaveLength(2);
    expect(graph.edges).toHaveLength(1);
    const edge = graph.edges[0] as GraphFile["edges"][number] | undefined;
    expect(edge?.from).not.toBe(edge?.to);
    expect(edge?.action.kind).toBe("click");
  });
});
