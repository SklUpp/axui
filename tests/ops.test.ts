import { describe, expect, test } from "bun:test";
import { ApiError, createApi } from "../src/api.ts";
import type { BridgeClient } from "../src/client.ts";
import { runDo } from "../src/do.ts";
import { launchApp, resolveAppPackage, typeText } from "../src/ops.ts";
import type { CommandResult, TreeInfo, UiNode } from "../src/types.ts";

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

function tree(root: UiNode): TreeInfo {
  return {
    pkg: "com.example.app",
    activity: "com.example.app/.Main",
    screen: { width: 1080, height: 2400 },
    rotation: 0,
    density: 1,
    ts: 0,
    hash: "",
    root,
  };
}

interface StubCall {
  op: string;
  args: Record<string, unknown>;
}

function stubClient(
  info: TreeInfo,
  reply?: (op: string, args: Record<string, unknown>) => CommandResult | undefined,
): { client: BridgeClient; calls: StubCall[] } {
  const calls: StubCall[] = [];
  const client = {
    calls,
    async call(op: string, args: Record<string, unknown> = {}): Promise<CommandResult> {
      calls.push({ op, args });
      const custom = reply?.(op, args);
      if (custom) return custom;
      if (op === "tree") return { ok: true, value: info, ms: 1 };
      if (op === "setText") return { ok: true, value: { key: args.key ?? null, text: args.text }, ms: 1 };
      if (op === "click") {
        return {
          ok: true,
          value: { clicked: { key: args.key ?? "0.0", text: "Name", bounds: [0, 0, 100, 100], byCoord: false } },
          ms: 1,
        };
      }
      return { ok: true, value: {}, ms: 1 };
    },
  };
  return { client: client as unknown as BridgeClient, calls };
}

describe("typeText selector path", () => {
  test("a label inside an editable ancestor types into that ancestor", async () => {
    const root = node({ cls: "android.widget.FrameLayout", key: "0", bounds: [0, 0, 1080, 2400] }, [
      node({ cls: "android.widget.LinearLayout", key: "0.0", editable: true, bounds: [0, 0, 1080, 600] }, [
        node({ cls: "android.widget.TextView", key: "0.0.0", text: "Name", bounds: [0, 0, 1080, 100] }),
      ]),
    ]);
    const { client, calls } = stubClient(tree(root));
    const result = await typeText(client, { selector: [{ text: "Name" }], text: "bob" });
    expect(result).toMatchObject({ key: "0.0", target: "selector" });
    expect(calls.map((call) => call.op)).toEqual(["tree", "setText"]);
    expect(calls[1]?.args.key).toBe("0.0");
    expect(calls[1]?.args.text).toBe("bob");
    expect(calls[1]?.args.expect).toEqual({
      text: "",
      id: "",
      cls: "android.widget.LinearLayout",
      bounds: [0, 0, 1080, 600],
    });
  });

  test("a stale key re-dumps the tree and retries the selector", async () => {
    const root = node({ cls: "android.widget.FrameLayout", key: "0", bounds: [0, 0, 1080, 2400] }, [
      node({ cls: "android.widget.EditText", key: "0.1", id: "username", editable: true, bounds: [0, 0, 100, 100] }),
    ]);
    let failures = 1;
    const { client, calls } = stubClient(tree(root), (op) => {
      if (op !== "setText" || failures === 0) return undefined;
      failures -= 1;
      return { ok: false, code: "stale_key", error: "node changed", ms: 1 };
    });
    const result = await typeText(client, { selector: [{ id: "username" }], text: "bob" });
    expect(result.target).toBe("selector");
    expect(calls.map((call) => call.op)).toEqual(["tree", "setText", "tree", "setText"]);
  });

  test("a non-editable label without an editable ancestor clicks then types into focus", async () => {
    const root = node({ cls: "android.widget.FrameLayout", key: "0", bounds: [0, 0, 1080, 2400] }, [
      node({ cls: "android.widget.LinearLayout", key: "0.0", clickable: true, bounds: [0, 0, 1080, 600] }, [
        node({ cls: "android.widget.TextView", key: "0.0.0", text: "Name", bounds: [0, 0, 1080, 100] }),
      ]),
    ]);
    const { client, calls } = stubClient(tree(root));
    const result = await typeText(client, { selector: [{ text: "Name" }], text: "bob" });
    expect(result.target).toBe("focused");
    expect(calls.map((call) => call.op)).toEqual(["tree", "click", "setText"]);
    expect(calls[1]?.args.key).toBe("0.0");
    expect(calls[2]?.args.key).toBeUndefined();
  });
});

describe("app resolver", () => {
  const appsReply = (apps: { pkg: string; label: string }[]): CommandResult => ({
    ok: true,
    value: { apps },
    ms: 1,
  });

  test("duplicate labels are ambiguous in the resolver, api, launchApp, and do", async () => {
    const apps = [
      { pkg: "com.one.example", label: "Example" },
      { pkg: "com.two.example", label: "Example" },
    ];
    const { client } = stubClient(tree(node({ cls: "android.widget.FrameLayout" })), (op) =>
      op === "apps" ? appsReply(apps) : undefined,
    );

    expect(await resolveAppPackage(client, "EXAMPLE")).toEqual({
      ok: false,
      code: "ambiguous",
      candidates: apps,
    });

    const api = createApi(client);
    await expect(api.launch("Example")).rejects.toMatchObject({
      code: "ambiguous",
      name: "ApiError",
    });
    await expect(api.launch("Example")).rejects.toBeInstanceOf(ApiError);

    await expect(launchApp(client, "Example")).rejects.toMatchObject({
      code: "ambiguous",
      name: "OpError",
    });

    await expect(runDo(client, { app: "Example", steps: [] })).rejects.toMatchObject({
      name: "UsageError",
    });
  });

  test("an exact label wins, a substring resolves alone, and a miss suggests labels", async () => {
    const apps = [
      { pkg: "com.settings", label: "Settings" },
      { pkg: "com.maps", label: "Maps" },
    ];
    const { client } = stubClient(tree(node({ cls: "android.widget.FrameLayout" })), (op) =>
      op === "apps" ? appsReply(apps) : undefined,
    );

    expect(await resolveAppPackage(client, "settings")).toEqual({ ok: true, pkg: "com.settings" });
    expect(await resolveAppPackage(client, "sett")).toEqual({ ok: true, pkg: "com.settings" });
    expect(await resolveAppPackage(client, "settngs")).toEqual({
      ok: false,
      code: "not_found",
      suggestions: ["Settings", "Maps"],
    });
  });
});
