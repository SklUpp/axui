import { describe, expect, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { analyzeTree, renderAnalyze, resolveTarget, writeTempFlow } from "../src/analyze.ts";
import type { TreeInfo, UiNode } from "../src/types.ts";

function node(p: Partial<UiNode> & { cls: string; key: string }, children: UiNode[] = []): UiNode {
  return {
    idx: 0,
    depth: 0,
    sid: p.sid ?? "",
    gid: p.gid ?? "",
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
    ...p,
    key: p.key,
  } as UiNode;
}

function tree(root: UiNode): TreeInfo {
  return {
    pkg: "com.example.app",
    activity: "com.example.app/.Main",
    screen: { width: 1000, height: 2000 },
    rotation: 0,
    density: 1,
    ts: 0,
    hash: "abc",
    root,
  };
}

describe("analyzeTree branches", () => {
  test("summary mode renders counts, maps, and duplicates", () => {
    const root = node({ key: "0", cls: "android.widget.FrameLayout", bounds: [0, 0, 1000, 2000] }, [
      node({ key: "0.0", cls: "android.widget.Button", text: "Save; draft", clickable: true, bounds: [0, 0, 100, 100] }),
      node({ key: "0.1", cls: "android.widget.Button", text: "Save; draft", clickable: true, bounds: [0, 100, 100, 200] }),
      node({ key: "0.2", cls: "android.widget.EditText", editable: true, bounds: [0, 200, 100, 300] }),
    ]);
    const result = analyzeTree(tree(root), {});
    expect(result.mode).toBe("summary");
    expect(result.interactive).toBe(3);
    expect(result.editable).toBe(1);
    const text = renderAnalyze(result);
    expect(text).toContain("by class:");
    expect(text).toContain("by depth:");
    expect(text).toContain("interactive:");
    expect(text).toContain("editable:");
    expect(text).toContain("duplicate [Save; draft] x2");
  });

  test("scrollable nodes hint scroll and matches keep ancestor paths", () => {
    const root = node({ key: "0", cls: "android.widget.FrameLayout", bounds: [0, 0, 1000, 2000] }, [
      node({ key: "0.0", cls: "android.widget.ListView", text: "Feed", scrollable: true, bounds: [0, 0, 1000, 2000] }, [
        node({ key: "0.0.0", cls: "android.widget.TextView", text: "Row", bounds: [0, 0, 200, 100] }),
      ]),
    ]);
    const result = analyzeTree(tree(root), { query: "Feed" });
    const self = result.matches.find((m) => m.key === "0.0");
    expect(self?.actionHint).toBe("scroll");
    expect(result.matches.every((m) => m.key === "0.0" || m.ancestors.length > 0)).toBe(true);
  });

  test("ambiguous duplicate labels warn that the selector is not unique", () => {
    const root = node({ key: "0", cls: "android.widget.FrameLayout", bounds: [0, 0, 1000, 2000] }, [
      node({ key: "0.0", cls: "android.widget.Button", text: "Ghost", clickable: true, bounds: [0, 0, 100, 50] }),
      node({ key: "0.1", cls: "android.widget.Button", text: "Ghost", clickable: true, bounds: [0, 0, 100, 50] }),
    ]);
    const result = analyzeTree(tree(root), { query: "Ghost" });
    expect(result.matches).toHaveLength(2);
    expect(result.matches.every((m) => m.warnings.length > 0)).toBe(true);
    expect(renderAnalyze(result)).toContain("not unique");
  });

  test("resolveTarget warns when no editable or scrollable target exists", () => {
    const root = node({ key: "0", cls: "android.widget.FrameLayout", bounds: [0, 0, 1000, 2000] }, [
      node({ key: "0.0", cls: "android.widget.TextView", text: "Plain", bounds: [0, 0, 100, 100] }),
    ]);
    const info = tree(root);
    expect(resolveTarget(info, "0.0", "type")?.warnings).toContain("no editable node for type");
    expect(resolveTarget(info, "0.0", "scroll")?.warnings).toContain("no scrollable node for scroll");
    expect(resolveTarget(info, "missing", "click")).toBeNull();
  });

  test("resolveTarget long action warns on coordinate taps", () => {
    const root = node({ key: "0", cls: "android.widget.FrameLayout", bounds: [0, 0, 1000, 2000] }, [
      node({ key: "0.0", cls: "android.widget.TextView", text: "Plain", bounds: [0, 0, 100, 100] }),
    ]);
    const resolved = resolveTarget(tree(root), "0.0", "long");
    expect(resolved?.warnings).toContain("no clickable ancestor; using coordinate tap");
  });

  test("empty nodes fall back to a non-unique boundsInside selector", () => {
    const root = node({ key: "0", cls: "", bounds: [0, 0, 0, 0] }, [
      node({ key: "0.0", cls: "", text: "", bounds: [0, 0, 0, 0] }),
    ]);
    const resolved = resolveTarget(tree(root), "0.0", "click");
    expect(resolved?.kind).toBe("boundsInside");
    expect(resolved?.unique).toBe(false);
    expect(resolved?.selector).toEqual([{ boundsInside: [0, 0, 0, 0] }]);
    expect(resolved?.warnings.join(" ")).toContain("matches 2 nodes");
  });

  test("writeTempFlow persists the exact flow JSON", () => {
    const flow = { name: "probe", app: "com.example.app", steps: [{ log: "hi" }] };
    const temp = writeTempFlow(flow);
    expect(temp.path.endsWith("flow.json")).toBe(true);
    expect(JSON.parse(readFileSync(temp.path, "utf8"))).toEqual(flow);
    rmSync(temp.dir, { recursive: true, force: true });
  });
});
