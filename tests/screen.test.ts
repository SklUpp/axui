import { describe, expect, test } from "bun:test";
import { buildScreen, renderScreen, screenIdOf, toBriefNode } from "../src/screen.ts";
import type { TreeInfo, UiNode } from "../src/types.ts";

function node(p: Partial<UiNode> & { cls: string; key: string }, children: UiNode[] = []): UiNode {
  return {
    key: p.key,
    idx: p.idx ?? 0,
    depth: p.depth ?? 0,
    sid: p.sid ?? "",
    gid: p.gid ?? "",
    cls: p.cls,
    id: p.id ?? "",
    text: p.text ?? "",
    desc: p.desc ?? "",
    pkg: p.pkg ?? "com.example.app",
    bounds: p.bounds ?? [0, 0, 100, 100],
    clickable: p.clickable ?? false,
    longClickable: p.longClickable ?? false,
    scrollable: p.scrollable ?? false,
    editable: p.editable ?? false,
    checkable: p.checkable ?? false,
    checked: p.checked ?? false,
    selected: p.selected ?? false,
    enabled: p.enabled ?? true,
    visible: p.visible ?? true,
    focused: p.focused ?? false,
    children,
  };
}

function tree(root: UiNode, overrides: Partial<TreeInfo> = {}): TreeInfo {
  return {
    pkg: "com.example.app",
    activity: "com.example.app/.Main",
    screen: { width: 1000, height: 2000 },
    rotation: 0,
    density: 1,
    ts: 0,
    hash: "",
    root,
    ...overrides,
  };
}

function rootWith(children: UiNode[]): UiNode {
  return node({ key: "0", cls: "android.widget.FrameLayout", bounds: [0, 0, 1000, 2000] }, children);
}

describe("screenId", () => {
  test("hashes pkg, activity, and sorted top-level interactive gids", () => {
    const root = rootWith([
      node(
        { key: "0.0", gid: "c1", cls: "android.widget.Button", clickable: true, bounds: [100, 100, 400, 200] },
        [],
      ),
      node({ key: "0.1", gid: "b2", cls: "android.widget.ListView", scrollable: true, bounds: [0, 500, 1000, 800] }, [
        node(
          { key: "0.1.0", gid: "c3", cls: "android.widget.Button", clickable: true, bounds: [0, 600, 1000, 700] },
          [],
        ),
      ]),
    ]);
    expect(buildScreen(tree(root)).screenId).toBe("452bd51753d6");
  });

  test("stable across bounds and text mutation and child-gid change", () => {
    const first = rootWith([
      node({ key: "0.0", gid: "c1", cls: "android.widget.Button", clickable: true, text: "Login", bounds: [100, 100, 400, 200] }),
      node({ key: "0.1", gid: "b2", cls: "android.widget.ListView", scrollable: true, bounds: [0, 500, 1000, 800] }, [
        node({ key: "0.1.0", gid: "c3", cls: "android.widget.Button", clickable: true, bounds: [0, 600, 1000, 700] }),
      ]),
    ]);
    const before = buildScreen(tree(first)).screenId;

    const second = rootWith([
      node({ key: "0.0", gid: "c1", cls: "android.widget.Button", clickable: true, text: "Sign in", bounds: [1, 2, 3, 4] }),
      node({ key: "0.1", gid: "b2", cls: "android.widget.ListView", scrollable: true, bounds: [0, 400, 1000, 900] }, [
        node({ key: "0.1.0", gid: "cX", cls: "android.widget.Button", clickable: true, bounds: [0, 800, 1000, 850] }),
      ]),
    ]);
    expect(buildScreen(tree(second)).screenId).toBe(before);
  });

  test("changes on package, activity, and top-level gid change", () => {
    const base = rootWith([
      node({ key: "0.0", gid: "c1", cls: "android.widget.Button", clickable: true }),
      node({ key: "0.1", gid: "b2", cls: "android.widget.ListView", scrollable: true }),
    ]);
    const baseId = buildScreen(tree(base)).screenId;

    expect(buildScreen(tree(base, { pkg: "com.example.other" })).screenId).not.toBe(baseId);
    expect(buildScreen(tree(base, { activity: "com.example.app/.Other" })).screenId).not.toBe(baseId);

    const moved = rootWith([
      node({ key: "0.0", gid: "c9", cls: "android.widget.Button", clickable: true }),
      node({ key: "0.1", gid: "b2", cls: "android.widget.ListView", scrollable: true }),
    ]);
    expect(buildScreen(tree(moved)).screenId).not.toBe(baseId);
  });

  test("repeating list rows preserve screenId across scroll", () => {
    const rows = Array.from({ length: 4 }, (_, i) =>
      node({
        key: `0.1.${i}`,
        gid: "row",
        cls: "android.widget.LinearLayout",
        clickable: true,
        text: `Row ${i}`,
        bounds: [0, i * 100, 1000, i * 100 + 90],
      }),
    );
    const before = tree(rootWith([
      node({ key: "0.1", gid: "list", cls: "android.widget.ListView", scrollable: true, bounds: [0, 0, 1000, 2000] }, rows),
    ]));
    const after = tree(rootWith([
      node({ key: "0.1", gid: "list", cls: "android.widget.ListView", scrollable: true, bounds: [0, 0, 1000, 2000] }, rows.slice(1)),
    ]));
    expect(screenIdOf(after)).toBe(screenIdOf(before));
    expect(buildScreen(after).screenId).toBe(buildScreen(before).screenId);
  });
});

describe("truncation priority", () => {
  test("keeps visible nodes ahead of offscreen nodes", () => {
    const root = rootWith([
      node({ key: "0.0", cls: "android.widget.Button", clickable: true, bounds: [0, -400, 100, -300] }),
      node({ key: "0.1", cls: "android.widget.Button", clickable: true, bounds: [0, -200, 100, -100] }),
      node({ key: "0.2", cls: "android.widget.Button", clickable: true, bounds: [10, 10, 90, 90] }),
      node({ key: "0.3", cls: "android.widget.Button", clickable: true, bounds: [10, 110, 90, 190] }),
    ]);
    const screen = buildScreen(tree(root), { max: 2 });
    expect(screen.nodes.map((entry) => entry.key)).toEqual(["0.2", "0.3"]);
    expect(screen.nodes.every((entry) => entry.offscreen === false)).toBe(true);
    expect(screen.total).toBe(4);
    expect(screen.truncated).toBe(true);
  });
});

describe("offscreen marking", () => {
  test("marks preloaded children outside the scroll viewport without dropping them", () => {
    const root = rootWith([
      node({ key: "0.0", gid: "top", cls: "android.widget.Button", clickable: true, bounds: [100, 100, 400, 200] }),
      node({ key: "0.1", gid: "list", cls: "android.widget.ListView", scrollable: true, bounds: [0, 500, 1000, 800] }, [
        node({ key: "0.1.0", gid: "vis", cls: "android.widget.Button", clickable: true, bounds: [0, 600, 1000, 700] }),
        node({ key: "0.1.1", gid: "edge", cls: "android.widget.Button", clickable: true, bounds: [0, 780, 1000, 900] }),
        node({ key: "0.1.2", gid: "preload", cls: "android.widget.Button", clickable: true, bounds: [0, 850, 1000, 950] }),
        node({ key: "0.1.3", gid: "below", cls: "android.widget.Button", clickable: true, bounds: [0, 2100, 1000, 2200] }),
      ]),
    ]);
    const screen = buildScreen(tree(root));
    const byKey = new Map(screen.nodes.map((entry) => [entry.key, entry]));

    expect(screen.nodes.map((entry) => entry.key)).toEqual(["0.0", "0.1", "0.1.0", "0.1.1", "0.1.2", "0.1.3"]);
    expect(screen.total).toBe(6);
    expect(byKey.get("0.0")?.offscreen).toBe(false);
    expect(byKey.get("0.1")?.offscreen).toBe(false);
    expect(byKey.get("0.1.0")?.offscreen).toBe(false);
    expect(byKey.get("0.1.1")?.offscreen).toBe(false);
    expect(byKey.get("0.1.2")?.offscreen).toBe(true);
    expect(byKey.get("0.1.3")?.offscreen).toBe(true);

    const rendered = renderScreen(screen);
    expect(rendered.startsWith(`screenId=${screen.screenId}\n`)).toBe(true);
    expect(rendered.split("\n").find((line) => line.startsWith("0.1.2 "))).toContain("clickable,offscreen");
    expect(rendered.split("\n").find((line) => line.startsWith("0.1.0 "))).not.toContain("offscreen");
  });

  test("marks zero-area and inverted nodes offscreen, keeps negative overlapping nodes visible", () => {
    const root = rootWith([
      node({ key: "0.0", gid: "zero", cls: "android.widget.Button", clickable: true, bounds: [100, 100, 100, 100] }),
      node({ key: "0.1", gid: "invert", cls: "android.widget.Button", clickable: true, bounds: [100, 100, 50, 100] }),
      node({ key: "0.2", gid: "negative", cls: "android.widget.Button", clickable: true, bounds: [-50, -50, 100, 100] }),
      node({ key: "0.3", gid: "left", cls: "android.widget.Button", clickable: true, bounds: [-200, -50, -100, 100] }),
      node({ key: "0.4", gid: "below", cls: "android.widget.Button", clickable: true, bounds: [0, 2100, 1000, 2200] }),
    ]);
    const byKey = new Map(buildScreen(tree(root)).nodes.map((entry) => [entry.key, entry]));
    expect(byKey.get("0.0")?.offscreen).toBe(true);
    expect(byKey.get("0.1")?.offscreen).toBe(true);
    expect(byKey.get("0.2")?.offscreen).toBe(false);
    expect(byKey.get("0.3")?.offscreen).toBe(true);
    expect(byKey.get("0.4")?.offscreen).toBe(true);
  });

  test("clips through nested scrollables, not just the outermost one", () => {
    const root = rootWith([
      node({ key: "0.0", gid: "outer", cls: "android.widget.ListView", scrollable: true, bounds: [0, 0, 1000, 1000] }, [
        node({ key: "0.0.0", gid: "outerOnly", cls: "android.widget.Button", clickable: true, bounds: [0, 800, 1000, 850] }),
        node({ key: "0.0.1", gid: "inner", cls: "android.widget.ListView", scrollable: true, bounds: [0, 500, 1000, 700] }, [
          node({ key: "0.0.1.0", gid: "inside", cls: "android.widget.Button", clickable: true, bounds: [0, 650, 1000, 690] }),
          node({ key: "0.0.1.1", gid: "preloaded", cls: "android.widget.Button", clickable: true, bounds: [0, 750, 1000, 800] }),
        ]),
      ]),
    ]);
    const byKey = new Map(buildScreen(tree(root)).nodes.map((entry) => [entry.key, entry]));
    expect(byKey.get("0.0.0")?.offscreen).toBe(false);
    expect(byKey.get("0.0.1.0")?.offscreen).toBe(false);
    expect(byKey.get("0.0.1.1")?.offscreen).toBe(true);
  });

  test("cap and total semantics are unchanged and toBriefNode defaults to visible", () => {
    const root = rootWith([
      node({ key: "0.0", gid: "a", cls: "android.widget.Button", clickable: true, bounds: [0, 0, 10, 10] }),
      node({ key: "0.1", gid: "b", cls: "android.widget.Button", clickable: true, bounds: [0, 3000, 10, 3010] }),
    ]);
    const capped = buildScreen(tree(root), { max: 1 });
    expect(capped.nodes).toHaveLength(1);
    expect(capped.total).toBe(2);
    expect(capped.truncated).toBe(true);
    expect(toBriefNode(root.children[0]!).offscreen).toBe(false);
  });

  test("marks a child spanning disjoint scrollable ancestors offscreen", () => {
    const root = rootWith([
      node({ key: "0.0", gid: "outer", cls: "android.widget.ListView", scrollable: true, bounds: [0, 0, 500, 500] }, [
        node({ key: "0.0.0", gid: "inner", cls: "android.widget.ListView", scrollable: true, bounds: [600, 600, 900, 900] }, [
          node({ key: "0.0.0.0", gid: "spanning", cls: "android.widget.Button", clickable: true, bounds: [0, 0, 1000, 1000] }),
        ]),
      ]),
    ]);
    const byKey = new Map(buildScreen(tree(root)).nodes.map((entry) => [entry.key, entry]));
    expect(byKey.get("0.0.0.0")?.offscreen).toBe(true);
  });
});
