import { describe, expect, test } from "bun:test";
import { assertFlags, flagValue, flagValues, intFlag, numberFlag, numberList, splitArgv, UsageError } from "../src/args.ts";
import { AxSelect, buildSelector, parseSelectorInput, shorthandSelector, treeContainsText, treeFromValue } from "../src/select.ts";
import type { Selector, TreeInfo, UiNode } from "../src/types.ts";

function node(p: Partial<UiNode> & { cls: string }, children: UiNode[] = []): UiNode {
  return {
    key: p.key ?? "",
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

test("textContains ignores repeated whitespace", () => {
  const root = node({ cls: "android.widget.FrameLayout", key: "0" }, [
    node({ cls: "android.widget.TextView", key: "0.0", text: "Videos  (2)", clickable: true }),
  ]);
  expect(AxSelect.find(root, [{ text: "Videos (2)" }])).toHaveLength(1);
  expect(AxSelect.find(root, [{ textContains: "Videos (2)" }])).toHaveLength(1);
  expect(AxSelect.find(root, [{ descContains: "Videos (2)" }])).toHaveLength(0);
});

function select(argv: string[]): Selector {
  const parsed = splitArgv(argv);
  return parseSelectorInput(parsed.positionals, parsed.flags).selector;
}

function tree(): TreeInfo {
  const root = node({ cls: "android.widget.FrameLayout", key: "0", bounds: [0, 0, 1080, 2400] }, [
    node({ cls: "android.widget.TextView", key: "0.0", text: "Sign in", bounds: [100, 200, 980, 320] }),
    node({
      cls: "android.widget.EditText",
      key: "0.1",
      id: "username",
      editable: true,
      bounds: [100, 400, 980, 520],
    }),
    node({ cls: "android.widget.Button", key: "0.2", text: "Login", clickable: true, bounds: [100, 760, 980, 880] }),
  ]);
  return { pkg: "com.example.app", activity: "com.example.app/.Main", screen: { width: 1080, height: 2400 }, rotation: 0, density: 1, ts: 0, hash: "", root };
}

describe("selector flags", () => {
  test("builds one AND-group from every selector flag", () => {
    const selector = select([
      "--text",
      "Login",
      "--text-contains",
      "og",
      "--text-regex",
      "^Lo",
      "--id",
      "username",
      "--id-contains",
      "user",
      "--desc",
      "avatar",
      "--desc-contains",
      "avat",
      "--cls",
      "android.widget.Button",
      "--role",
      "button",
      "--pkg",
      "com.example.app",
      "--clickable",
      "--scrollable",
      "--editable",
      "--checked",
      "--enabled",
      "--bounds",
      "0,0,1080,2400",
      "--inside",
      "0,0,1080,2400",
      "--area-min",
      "10",
      "--area-max",
      "1000",
      "--depth",
      "2",
    ]);
    expect(selector).toHaveLength(1);
    expect(selector[0]).toEqual({
      text: "Login",
      textContains: "og",
      textMatches: "^Lo",
      id: "username",
      idContains: "user",
      desc: "avatar",
      descContains: "avat",
      cls: "android.widget.Button",
      role: "button",
      pkg: "com.example.app",
      clickable: true,
      scrollable: true,
      editable: true,
      checked: true,
      enabled: true,
      boundsContains: [0, 0, 1080, 2400],
      boundsInside: [0, 0, 1080, 2400],
      areaMin: 10,
      areaMax: 1000,
      depth: 2,
    });
  });

  test("role parses like the shared matcher condition", () => {
    expect(select(["--role", "button"])).toEqual([{ role: "button" }]);
    const buttons = AxSelect.find(tree().root, [{ role: "button" }]);
    expect(buttons.map((entry) => entry.node.text)).toEqual(["Login"]);
    expect(() => select(["--role"])).toThrow(UsageError);
  });

  test("--or starts a new OR group", () => {
    expect(select(["--id", "a", "--or", "--text", "b", "--or", "--cls", "C"])).toEqual([
      { id: "a" },
      { text: "b" },
      { cls: "C" },
    ]);
  });

  test("repeated fields inside a group keep the last value", () => {
    expect(select(["--id", "a", "--id", "b"])).toEqual([{ id: "b" }]);
  });

  test("boolean flags accept =false", () => {
    expect(select(["--clickable=false", "--enabled=1"])).toEqual([{ clickable: false, enabled: true }]);
  });

  test("trailing --or is a usage error", () => {
    expect(() => buildSelector([{ name: "text", value: "a" }, { name: "or", value: true }])).toThrow(UsageError);
    expect(() => buildSelector([{ name: "or", value: true }])).toThrow(UsageError);
  });

  test("invalid bounds and regex are usage errors", () => {
    expect(() => select(["--bounds", "1,2,3"])).toThrow(UsageError);
    expect(() => select(["--inside", "9,9,0,0"])).toThrow(UsageError);
    expect(() => select(["--text-regex", "("])).toThrow(UsageError);
    expect(() => select(["--area-min", "-1"])).toThrow(UsageError);
  });

  test("unknown flags stay in rest and are rejected by assertFlags", () => {
    const parsed = splitArgv(["--bogus"]);
    const { rest } = buildSelector(parsed.flags);
    expect(rest).toEqual([{ name: "bogus", value: true }]);
    expect(() => assertFlags(rest, ["json"])).toThrow(UsageError);
  });

  test("short flags keep grouped order and consume -o values", () => {
    const parsed = splitArgv(["-h", "-o", "shot.png", "--", "-o"]);
    expect(parsed.flags).toEqual([
      { name: "h", value: true },
      { name: "o", value: "shot.png" },
    ]);
    expect(parsed.positionals).toEqual(["-o"]);
  });

  test("missing -o value is a usage error", () => {
    expect(() => splitArgv(["-o"])).toThrow(UsageError);
  });

  test("unknown short tokens stay positional for negative coordinates", () => {
    const parsed = splitArgv(["-5", "-x"]);
    expect(parsed.positionals).toEqual(["-5", "-x"]);
    expect(parsed.flags).toEqual([]);
  });

  test("--flag=value keeps values containing equals signs", () => {
    const parsed = splitArgv(["--text=a=b"]);
    expect(parsed.flags).toEqual([{ name: "text", value: "a=b" }]);
  });

  test("bare -- ends flag parsing for dash tokens", () => {
    const parsed = splitArgv(["--text", "x", "--", "--id"]);
    expect(parsed.flags.map((flag) => flag.name)).toEqual(["text"]);
    expect(parsed.positionals).toEqual(["--id"]);
  });

  test("missing value-flag value and boolean flag reads are usage errors", () => {
    expect(() => splitArgv(["--text"])).toThrow(UsageError);
    expect(() => flagValue([{ name: "text", value: true }], "text")).toThrow(UsageError);
    expect(() => flagValues([{ name: "text", value: true }], "text")).toThrow(UsageError);
    expect(flagValue([{ name: "o", value: "a" }], "missing")).toBeUndefined();
    expect(flagValue([{ name: "o", value: "a" }, { name: "o", value: "b" }], "o")).toBe("b");
    expect(flagValues([{ name: "o", value: "a" }, { name: "o", value: "b" }], "o")).toEqual(["a", "b"]);
  });

  test("number, int, and list helpers accept and reject consumer input", () => {
    expect(numberFlag([], "timeout", 7)).toBe(7);
    expect(numberFlag([{ name: "timeout", value: "3" }], "timeout")).toBe(3);
    expect(() => numberFlag([{ name: "timeout", value: "x" }], "timeout")).toThrow(UsageError);
    expect(intFlag([{ name: "count", value: "2" }], "count")).toBe(2);
    expect(() => intFlag([{ name: "count", value: "2.5" }], "count")).toThrow(UsageError);
    expect(() => intFlag([{ name: "count", value: "-1" }], "count")).toThrow(UsageError);
    expect(numberList("1,2", "xy")).toEqual([1, 2]);
    expect(numberList("1,2,3,4", "crop", 4)).toEqual([1, 2, 3, 4]);
    expect(() => numberList("1,2,3", "crop", 4)).toThrow(UsageError);
    expect(() => numberList("1,nope", "crop")).toThrow(UsageError);
  });
});

describe("positional shorthand", () => {
  test("maps each sigil", () => {
    expect(shorthandSelector(["#username"])).toEqual([{ id: "username" }]);
    expect(shorthandSelector(["~avatar"])).toEqual([{ desc: "avatar" }]);
    expect(shorthandSelector([".android.widget.Button"])).toEqual([{ cls: "android.widget.Button" }]);
    expect(shorthandSelector(["*Item"])).toEqual([{ textContains: "Item" }]);
    expect(shorthandSelector(["==Login"])).toEqual([{ text: "Login" }]);
    expect(shorthandSelector(["Login"])).toEqual([{ text: "Login" }]);
  });

  test("multiple positionals become OR groups", () => {
    expect(shorthandSelector(["#a", "Login"])).toEqual([{ id: "a" }, { text: "Login" }]);
  });

  test("empty sigil is a usage error", () => {
    expect(() => shorthandSelector(["#"])).toThrow(UsageError);
    expect(() => shorthandSelector(["*"])).toThrow(UsageError);
  });

  test("mixing positional shorthand with selector flags is rejected", () => {
    expect(() => parseSelectorInput(["Login"], [{ name: "id", value: "x" }])).toThrow(UsageError);
  });
});

describe("AxSelect matching", () => {
  test("empty selector matches every node", () => {
    const t = tree();
    expect(AxSelect.matches(t.root, [])).toBe(true);
    expect(AxSelect.find(t.root, [])).toHaveLength(4);
  });

  test("find returns document order and shorthand selectors match", () => {
    const t = tree();
    const entries = AxSelect.find(t.root, shorthandSelector(["*n"]));
    expect(entries.map((entry) => entry.node.key)).toEqual(["0.0", "0.2"]);
    expect(AxSelect.first(t.root, shorthandSelector(["#username"]))?.node.id).toBe("username");
  });

  test("clickTarget prefers a clickable self or ancestor", () => {
    const t = tree();
    const login = AxSelect.first(t.root, shorthandSelector(["Login"]));
    expect(login).not.toBeNull();
    const target = AxSelect.clickTarget(login!);
    expect(target?.byCoord).toBe(false);
    expect(target?.node.text).toBe("Login");

    const textOnly = AxSelect.first(t.root, shorthandSelector(["Sign in"]));
    const fallback = AxSelect.clickTarget(textOnly!);
    expect(fallback?.byCoord).toBe(true);
    expect(fallback?.point).toEqual([540, 260]);
  });

  test("editableTarget resolves the editable node", () => {
    const t = tree();
    const field = AxSelect.first(t.root, shorthandSelector(["#username"]));
    expect(AxSelect.editableTarget(field!)?.key).toBe("0.1");
  });
});

describe("tree normalization", () => {
  test("treeFromValue fills v3 fields missing from a v2 bridge", () => {
    const v2 = {
      pkg: "com.example.app",
      activity: "com.example.app/.Main",
      screen: { width: 1, height: 1 },
      rotation: 0,
      ts: 0,
      root: {
        key: "0",
        idx: 0,
        depth: 0,
        cls: "android.widget.FrameLayout",
        id: "",
        text: "",
        desc: "",
        pkg: "com.example.app",
        bounds: [0, 0, 0, 0],
        clickable: false,
        longClickable: false,
        scrollable: false,
        editable: false,
        checkable: false,
        checked: false,
        selected: false,
        enabled: true,
        visible: true,
        children: [],
      },
    } as unknown as TreeInfo;
    const tree = treeFromValue(v2);
    expect(tree.hash).toBe("");
    expect(tree.root.sid).toBe("");
    expect(tree.root.gid).toBe("");
    expect(tree.root.focused).toBe(false);
  });
});

describe("treeContainsText", () => {
  const root = node({ cls: "android.widget.FrameLayout", key: "0" }, [
    node({ cls: "android.widget.TextView", key: "0.0", text: "Save", desc: "As draft" }),
    node({ cls: "android.widget.TextView", key: "0.1", text: "Cancel" }),
  ]);

  test("matches text and desc on any node", () => {
    expect(treeContainsText(root, "Save")).toBe(true);
    expect(treeContainsText(root, "draft")).toBe(true);
    expect(treeContainsText(root, "Cancel")).toBe(true);
    expect(treeContainsText(root, "Missing")).toBe(false);
  });

  test("matches a needle spanning text and desc across the newline join", () => {
    expect(treeContainsText(root, "Save\nAs")).toBe(true);
  });
});
