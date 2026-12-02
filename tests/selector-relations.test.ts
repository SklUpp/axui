import { describe, expect, test } from "bun:test";
// @ts-ignore shared/selector.js ships without TypeScript declarations.
import AxSelectRaw from "../shared/selector.js";
import { analyzeTree } from "../src/analyze.ts";
import { buildScreen } from "../src/screen.ts";
import type { Condition, Role, Selector, TreeInfo, UiNode } from "../src/types.ts";

interface RoleApi {
  matches(node: UiNode, selector: Selector | Condition, depth?: number): boolean;
  find(root: UiNode, selector: Selector | Condition, opts?: { limit?: number }): { node: UiNode }[];
  roleOf(node: UiNode): Role;
}

const AxSelect = AxSelectRaw as unknown as RoleApi;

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

function keys(root: UiNode, selector: Selector | Condition): string[] {
  return AxSelect.find(root, selector).map((entry) => entry.node.key);
}

function makeTree(root: UiNode): TreeInfo {
  return {
    pkg: "com.example.app",
    activity: "com.example.app/.Main",
    screen: { width: 1000, height: 2000 },
    rotation: 0,
    density: 1,
    ts: 0,
    hash: "",
    root,
  };
}

function layout(): UiNode {
  return node({ key: "0", cls: "android.widget.FrameLayout", bounds: [0, 0, 1000, 2000] }, [
    node({ key: "0.0", cls: "android.widget.TextView", text: "Email", bounds: [100, 100, 400, 160] }),
    node({ key: "0.1", cls: "android.widget.EditText", id: "password", editable: true, bounds: [100, 200, 900, 280] }),
    node({ key: "0.2", cls: "android.widget.Button", text: "Submit", clickable: true, bounds: [100, 400, 500, 480] }),
    node({ key: "0.3", cls: "android.widget.Button", text: "Cancel", clickable: true, bounds: [600, 400, 900, 480] }),
    node({ key: "0.4", cls: "android.widget.Button", text: "OffAxis", bounds: [600, 500, 900, 560] }),
    node({ key: "0.5", cls: "android.widget.LinearLayout", id: "card", bounds: [100, 600, 900, 1000] }, [
      node({ key: "0.5.0", cls: "android.widget.TextView", text: "42", bounds: [150, 700, 300, 760] }),
    ]),
    node({ key: "0.6", cls: "android.widget.TextView", text: "Outside", bounds: [150, 1200, 300, 1260] }),
    node({ key: "0.7", cls: "android.widget.Button", text: "Lonely", bounds: [100, 1400, 300, 1460] }),
  ]);
}

describe("role mapping", () => {
  const role = (cls: string, id = "", desc = ""): Role => AxSelect.roleOf(node({ cls, key: "r", id, desc }));

  test("maps deterministic platform and AndroidX classes", () => {
    expect(role("android.widget.Button")).toBe("button");
    expect(role("androidx.appcompat.widget.AppCompatButton")).toBe("button");
    expect(role("android.widget.EditText")).toBe("edit");
    expect(role("android.widget.AutoCompleteTextView")).toBe("edit");
    expect(role("android.widget.MultiAutoCompleteTextView")).toBe("edit");
    expect(role("android.widget.CheckBox")).toBe("check");
    expect(role("android.widget.RadioButton")).toBe("radio");
    expect(role("android.widget.Switch")).toBe("switch");
    expect(role("android.widget.TextView")).toBe("text");
    expect(role("android.widget.ImageView")).toBe("image");
    expect(role("android.app.Dialog")).toBe("dialog");
    expect(role("android.widget.Toolbar")).toBe("toolbar");
    expect(role("android.webkit.WebView")).toBe("webview");
    expect(role("com.google.android.material.tabs.TabLayout")).toBe("tab");
    expect(role("androidx.recyclerview.widget.RecyclerView")).toBe("list");
    expect(role("android.widget.ListView")).toBe("list");
    expect(role("com.example.SettingsListItem")).toBe("listitem");
  });

  test("Compose View stays unknown unless id/desc names the role", () => {
    expect(role("android.view.View")).toBe("unknown");
    expect(role("android.view.View", "com.example:id/signin_button")).toBe("button");
    expect(role("android.view.View", "", "switch")).toBe("switch");
  });

  test("container ids never invent a role", () => {
    expect(role("android.widget.LinearLayout", "com.example:id/button_group")).toBe("unknown");
    expect(role("android.widget.FrameLayout", "", "list")).toBe("unknown");
  });

  test("prototype keys are not role tokens", () => {
    expect(role("constructor")).toBe("unknown");
    expect(role("android.view.View", "constructor")).toBe("unknown");
    expect(role("android.view.View", "", "toString")).toBe("unknown");
  });

  test("role is a matcher field", () => {
    const root = layout();
    expect(keys(root, { role: "button" })).toEqual(["0.2", "0.3", "0.4", "0.7"]);
    expect(AxSelect.matches(root.children[0]!, { role: "text" })).toBe(true);
    expect(AxSelect.matches(root.children[0]!, { role: "button" })).toBe(false);
  });
});

describe("geometry relations", () => {
  test("rightOf/leftOf/above/below use centres plus perpendicular overlap", () => {
    const root = layout();
    expect(keys(root, { rightOf: { text: "Submit" } })).toEqual(["0", "0.3"]);
    expect(keys(root, { leftOf: { text: "Cancel" } })).toEqual(["0", "0.2"]);
    expect(keys(root, { below: { text: "Email" } })).toEqual([
      "0",
      "0.1",
      "0.2",
      "0.5",
      "0.5.0",
      "0.6",
      "0.7",
    ]);
    expect(keys(root, { above: { text: "Submit" } })).toEqual(["0.0", "0.1"]);
    expect(keys(root, { leftOf: { text: "Cancel" } })).toEqual(["0", "0.2"]);
    expect(keys(root, { role: "button", rightOf: { text: "Lonely" } })).toEqual([]);
  });

  test("margin widens the perpendicular axis, not the side test", () => {
    const root = layout();
    // OffAxis starts 20 px below Submit's bottom edge; centres still qualify as rightOf.
    expect(keys(root, { rightOf: { text: "Submit" } })).not.toContain("0.4");
    expect(keys(root, { rightOf: { text: "Submit", margin: 20 } })).toContain("0.4");
    expect(keys(root, { rightOf: { anchor: { text: "Submit" }, margin: 20 } })).toContain("0.4");
  });

  test("anchor objects AND their sibling conditions with the candidate", () => {
    const root = layout();
    expect(keys(root, { rightOf: { anchor: { text: "Submit" }, text: "Cancel" } })).toEqual(["0.3"]);
    expect(keys(root, { rightOf: { anchor: { text: "Email" }, margin: 8, text: "NOPE" } })).toEqual([]);
  });

  test("any matching anchor qualifies", () => {
    const root = layout();
    const above = keys(root, { above: [{ text: "Email" }, { text: "Lonely" }] });
    expect(above).toContain("0.1");
    expect(above).toContain("0.5");
  });

  test("within matches any ancestor and does not leak outside the subtree", () => {
    const root = layout();
    expect(keys(root, { text: "42", within: { id: "card" } })).toEqual(["0.5.0"]);
    expect(keys(root, { text: "Outside", within: { id: "card" } })).toEqual([]);
    expect(keys(root, { role: "text", within: { role: "list" } })).toEqual([]);
    expect(keys(root, { text: "42", within: [{ id: "nope" }, { id: "card" }] })).toEqual(["0.5.0"]);
  });

  test("relations compose with existing fields and leave old selectors unchanged", () => {
    const root = layout();
    expect(keys(root, { role: "button", rightOf: { text: "Submit" } })).toEqual(["0.3"]);
    expect(keys(root, { text: "Cancel", not: { role: "text" } })).toEqual(["0.3"]);
    expect(keys(root, { text: "Submit" })).toEqual(["0.2"]);
    expect(keys(root, { boundsInside: [0, 0, 1000, 2000] })).toHaveLength(10);
  });
});

describe("screen and analyzer roles", () => {
  test("screen map emits a role per node", () => {
    const screen = buildScreen(makeTree(layout()), { all: true });
    expect(screen.nodes.find((entry) => entry.key === "0.2")?.role).toBe("button");
    expect(screen.nodes.find((entry) => entry.key === "0.0")?.role).toBe("text");
    expect(screen.nodes.find((entry) => entry.key === "0")?.role).toBe("unknown");
  });

  test("analyzer hints at role plus a relative anchor when the target has no id/desc", () => {
    const root = node({ key: "0", cls: "android.widget.FrameLayout", bounds: [0, 0, 1000, 1000] }, [
      node({ key: "0.0", cls: "android.widget.TextView", text: "Welcome", bounds: [100, 100, 400, 160] }),
      node({ key: "0.1", cls: "android.widget.Button", text: "Launch", clickable: true, bounds: [100, 400, 300, 480] }),
    ]);
    const result = analyzeTree(makeTree(root), { query: "Launch" });
    const match = result.matches[0];
    expect(match?.role).toBe("button");
    expect(match?.relativeHints.length).toBeGreaterThan(0);
    const hint = match?.relativeHints[0];
    expect(hint?.[0]?.role).toBe("button");
    expect(hint?.[0]?.below).toEqual({ text: "Welcome" });
  });

  test("analyzer keeps hints empty when the target has an id", () => {
    const root = node({ key: "0", cls: "android.widget.FrameLayout", bounds: [0, 0, 1000, 1000] }, [
      node({ key: "0.0", cls: "android.widget.Button", text: "Launch", id: "launch", bounds: [100, 400, 300, 480] }),
    ]);
    const result = analyzeTree(makeTree(root), { query: "Launch" });
    expect(result.matches[0]?.relativeHints).toEqual([]);
  });

  test("analyzer skips hint computation when the caller opts out", () => {
    const root = node({ key: "0", cls: "android.widget.FrameLayout", bounds: [0, 0, 1000, 1000] }, [
      node({ key: "0.0", cls: "android.widget.TextView", text: "Welcome", bounds: [100, 100, 400, 160] }),
      node({ key: "0.1", cls: "android.widget.Button", text: "Launch", clickable: true, bounds: [100, 400, 300, 480] }),
    ]);
    const result = analyzeTree(makeTree(root), { query: "Launch", hints: false });
    expect(result.matches[0]?.relativeHints).toEqual([]);
  });
});
