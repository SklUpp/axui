import { describe, expect, test } from "bun:test";
import { ApiError, createApi } from "../src/api.ts";
import { BridgeClient } from "../src/client.ts";
import { runDo } from "../src/do.ts";
import { startFakeBridge } from "./fake-device.ts";
import { act, appsFromValue, clickMatch, launchApp, resolveAppPackage, scrollUntil, typeText } from "../src/ops.ts";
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

  test("appsFromValue keeps additive version metadata", () => {
    const apps = appsFromValue({
      apps: [
        { pkg: "com.one", label: "One", versionName: "1.2.3", versionCode: 42 },
        { pkg: "com.two", label: "Two", versionName: 7, versionCode: "9" },
      ],
    });
    expect(apps).toEqual([
      { pkg: "com.one", label: "One", versionName: "1.2.3", versionCode: 42 },
      { pkg: "com.two", label: "Two" },
    ]);
  });
});

describe("launch readiness", () => {
  const target = "com.example.app";
  const launchReply = (op: string): CommandResult | undefined =>
    op === "launch" ? { ok: true, value: { pkg: target }, ms: 1 } : undefined;

  function sequenceClient(replies: TreeInfo[]) {
    let index = 0;
    return stubClient(tree(node({ cls: "android.widget.FrameLayout" })), (op) => {
      if (op !== "tree") return launchReply(op);
      const value = replies[Math.min(index++, replies.length - 1)];
      return value === undefined ? undefined : { ok: true, value, ms: 1 };
    });
  }

  test("waits from an empty splash through content to a stable hash", async () => {
    const splash = tree(
      node({ cls: "android.widget.FrameLayout" }, [node({ cls: "android.widget.FrameLayout" })]),
    );
    splash.hash = "splash";
    const content = tree(
      node({ cls: "android.widget.FrameLayout" }, [node({ cls: "android.widget.TextView", text: "Ready" })]),
    );
    content.hash = "content";
    const { client, calls } = sequenceClient([splash, splash, content, content]);

    const result = await launchApp(client, target, { readyTimeoutMs: 2000, settleMs: 5 });

    expect(result.pkg).toBe(target);
    expect(result.tree?.hash).toBe("content");
    expect(result.tree?.root.children[0]?.text).toBe("Ready");
    expect(calls[0]?.op).toBe("launch");
    expect(calls.filter((call) => call.op === "tree").length).toBeGreaterThanOrEqual(3);
  });

  test("returns the last target tree when an empty app never shows content", async () => {
    const empty = tree(node({ cls: "android.widget.FrameLayout" }));
    empty.hash = "empty";
    const { client } = sequenceClient([empty]);

    const started = Date.now();
    const result = await launchApp(client, target, { readyTimeoutMs: 120 });

    expect(result.tree?.hash).toBe("empty");
    expect(Date.now() - started).toBeLessThan(1500);
  });

  test("does not return the stale target tree after the app switches away", async () => {
    const content = tree(
      node({ cls: "android.widget.FrameLayout" }, [node({ cls: "android.widget.TextView", text: "Ready" })]),
    );
    content.hash = "content";
    const foreign = tree(node({ cls: "android.widget.FrameLayout" }));
    foreign.pkg = "com.android.systemui";
    foreign.hash = "foreign";
    const { client } = sequenceClient([content, foreign, foreign, foreign]);

    const result = await launchApp(client, target, { readyTimeoutMs: 260, settleMs: 10 });

    expect(result.tree?.pkg).toBe("com.android.systemui");
    expect(result.tree?.hash).toBe("foreign");
  });

  test("bounds readiness by the remaining overall timeout", async () => {
    const content = tree(
      node({ cls: "android.widget.FrameLayout" }, [node({ cls: "android.widget.TextView", text: "Ready" })]),
    );
    content.hash = "content";
    let treeCalls = 0;
    const client = {
      async call(op: string) {
        if (op === "launch") {
          await Bun.sleep(150);
          return { ok: true, value: { pkg: target }, ms: 150 };
        }
        if (op === "tree") {
          treeCalls++;
          return { ok: true, value: content, ms: 1 };
        }
        return { ok: true, value: {}, ms: 1 };
      },
    } as unknown as BridgeClient;

    const started = Date.now();
    const result = await launchApp(client, target, { timeoutMs: 100, readyTimeoutMs: 4000 });

    expect(Date.now() - started).toBeLessThan(400);
    expect(treeCalls).toBe(0);
    expect(result.tree).toBeUndefined();
  });

  test("bounds each readiness tree poll to the remaining budget", async () => {
    const content = tree(
      node({ cls: "android.widget.FrameLayout" }, [node({ cls: "android.widget.TextView", text: "Ready" })]),
    );
    content.hash = "content";
    const pollTimeouts: number[] = [];
    const pollSignals: unknown[] = [];
    const client = {
      async call(op: string, _args?: unknown, timeoutMs?: number, opts?: { signal?: AbortSignal }) {
        if (op === "launch") return { ok: true, value: { pkg: target }, ms: 1 };
        if (op === "tree") {
          pollTimeouts.push(timeoutMs ?? 0);
          pollSignals.push(opts?.signal);
          return { ok: true, value: content, ms: 1 };
        }
        return { ok: true, value: {}, ms: 1 };
      },
    } as unknown as BridgeClient;

    const result = await launchApp(client, target, { timeoutMs: 500, readyTimeoutMs: 200, settleMs: 10 });

    expect(result.tree?.hash).toBe("content");
    expect(pollTimeouts.length).toBeGreaterThan(0);
    expect(pollTimeouts.every((ms) => ms > 0 && ms <= 200)).toBe(true);
    expect(pollSignals.every((signal) => signal instanceof AbortSignal)).toBe(true);
  });

  test("does not hang when a stalled poll ignores its abort signal", async () => {
    let pollSignal: AbortSignal | undefined;
    const client = {
      async call(op: string, _args?: unknown, _timeoutMs?: number, opts?: { signal?: AbortSignal }) {
        if (op === "launch") return { ok: true, value: { pkg: target }, ms: 1 };
        if (op === "tree") {
          pollSignal = opts?.signal;
          // A stalled body that never settles, even after the signal aborts.
          await new Promise<void>(() => {});
        }
        return { ok: true, value: {}, ms: 1 };
      },
    } as unknown as BridgeClient;

    const started = Date.now();
    const result = await launchApp(client, target, { timeoutMs: 500, readyTimeoutMs: 80 });

    expect(pollSignal).toBeInstanceOf(AbortSignal);
    expect(result.tree).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test("onWait sees each foreign window once and retries after it acts", async () => {
    const foreign = tree(node({ cls: "android.widget.FrameLayout" }));
    foreign.pkg = "com.android.permissioncontroller";
    foreign.hash = "permission";
    const content = tree(
      node({ cls: "android.widget.FrameLayout" }, [node({ cls: "android.widget.TextView", text: "Ready" })]),
    );
    content.hash = "content";
    const seen: string[] = [];
    const { client } = sequenceClient([foreign, foreign, content, content]);

    const result = await launchApp(client, target, {
      readyTimeoutMs: 2000,
      settleMs: 5,
      onWait: async (value) => {
        seen.push(value.pkg);
        return true;
      },
    });

    expect(seen).toEqual(["com.android.permissioncontroller"]);
    expect(result.tree?.hash).toBe("content");
  });

  test("clickMatch with expectedPkg binds expect.pkg and aborts if package changes", async () => {
    let calls = 0;
    let sentExpect: Record<string, unknown> | undefined;
    const client = {
      async call(op: string, args?: Record<string, unknown>) {
        if (op === "tree") {
          calls++;
          const pkg = calls === 1 ? "com.android.systemui" : "com.other.app";
          return {
            ok: true,
            value: {
              ...tree(
                node({ cls: "android.widget.FrameLayout", pkg }, [
                  node({ key: "0.0", cls: "android.widget.Button", text: "Close", pkg, clickable: true }),
                ]),
              ),
              pkg,
            },
          };
        }
        if (op === "click") {
          sentExpect = args?.expect as Record<string, unknown>;
          return { ok: false, code: "stale_key", error: "package changed", ms: 1 };
        }
        return { ok: false, code: "unsupported", error: `unexpected ${op}`, ms: 1 };
      },
    } as unknown as BridgeClient;

    await expect(
      clickMatch(client, [{ text: "Close" }], { expectedPkg: "com.android.systemui", timeoutMs: 500 }),
    ).rejects.toMatchObject({ code: "landed_other_pkg" });
    expect(sentExpect?.pkg).toBe("com.android.systemui");
  });
});

describe("protocol v3.4 additions", () => {
  const observed = { pkg: "com.example.app", activity: "com.example.app/.Main", hash: "hash-new" };
  const acted = {
    key: "0",
    sid: "sid-1",
    action: "click",
    text: "Go",
    bounds: [0, 0, 10, 10] as [number, number, number, number],
    byCoord: false,
  };
  const actReply = (extra: Record<string, unknown> = {}): CommandResult => ({
    ok: true,
    value: { acted, verified: true, observed, ms: 5, ...extra },
    ms: 5,
  });

  test("act preserves a settle window result", async () => {
    const settled = { stable: true, hash: "hash-old", waitedMs: 120 };
    const { client, calls } = stubClient(
      tree(node({ cls: "android.widget.FrameLayout" })),
      (op) => (op === "act" ? actReply({ settled }) : undefined),
    );

    const result = await act(client, {
      key: "0",
      action: "click",
      settle: { quietMs: 50, timeoutMs: 900 },
    });

    expect(result.settled).toEqual(settled);
    expect(result.observed).toEqual(observed);
    expect(calls[0]?.op).toBe("act");
    expect(calls[0]?.args.settle).toEqual({ quietMs: 50, timeoutMs: 900 });
  });

  test("act forwards goneGid and changedFromHash verify conditions", async () => {
    const verify = { goneGid: "gid-old", changedFromHash: "hash-old", timeoutMs: 100 };
    const { client, calls } = stubClient(
      tree(node({ cls: "android.widget.FrameLayout" })),
      (op) => (op === "act" ? actReply() : undefined),
    );

    const result = await act(client, { key: "0", action: "click", verify });

    expect(result.verified).toBe(true);
    expect(calls[0]?.args.verify).toEqual(verify);
  });

  test("scrollUntil returns the matched node", async () => {
    const match = {
      key: "0.1",
      sid: "sid-2",
      gid: "gid-2",
      cls: "android.widget.TextView",
      text: "Item 9",
      desc: "",
      bounds: [0, 0, 10, 10] as [number, number, number, number],
    };
    const { client, calls } = stubClient(
      tree(node({ cls: "android.widget.FrameLayout" })),
      (op) =>
        op === "scrollUntil"
          ? { ok: true, value: { found: true, scrolls: 3, node: match, observed }, ms: 7 }
          : undefined,
    );

    const result = await scrollUntil(client, { text: "Item 9", maxScrolls: 6 });

    expect(result).toEqual({ found: true, scrolls: 3, node: match, observed });
    expect(calls[0]?.op).toBe("scrollUntil");
    expect(calls[0]?.args).toEqual({ text: "Item 9", maxScrolls: 6 });
  });

  test("scrollUntil omits node when the budget runs out", async () => {
    const { client } = stubClient(
      tree(node({ cls: "android.widget.FrameLayout" })),
      (op) =>
        op === "scrollUntil"
          ? { ok: true, value: { found: false, scrolls: 5, observed }, ms: 7 }
          : undefined,
    );

    const result = await scrollUntil(client, { descContains: "Missing" });

    expect(result).toEqual({ found: false, scrolls: 5, observed });
    expect("node" in result).toBe(false);
  });

  test("scrollUntil maps an older bridge's unknown op to unsupported", async () => {
    const { client } = stubClient(
      tree(node({ cls: "android.widget.FrameLayout" })),
      (op) =>
        op === "scrollUntil"
          ? { ok: false, code: "bad_request", error: "unknown op scrollUntil", ms: 1 }
          : undefined,
    );

    await expect(scrollUntil(client, { text: "Item" })).rejects.toMatchObject({
      name: "OpError",
      code: "unsupported",
    });
  });

  test("act budgets the settle window into its HTTP timeout", async () => {
    const timeouts: number[] = [];
    const client = {
      async call(_op: string, _args?: unknown, timeoutMs?: number) {
        timeouts.push(timeoutMs ?? 0);
        return actReply();
      },
    } as unknown as BridgeClient;

    await act(client, {
      key: "0",
      action: "click",
      verify: { timeoutMs: 12000 },
      settle: { timeoutMs: 900 },
    });

    expect(timeouts[0]).toBeGreaterThanOrEqual(12000 + 900 + 5000);
  });

  test("act caps the HTTP timeout at the 60 s command ceiling", async () => {
    const timeouts: number[] = [];
    const client = {
      async call(_op: string, _args?: unknown, timeoutMs?: number) {
        timeouts.push(timeoutMs ?? 0);
        return actReply();
      },
    } as unknown as BridgeClient;

    await act(client, {
      key: "0",
      action: "click",
      verify: { timeoutMs: 50000 },
      settle: { timeoutMs: 5000 },
    });

    expect(timeouts[0]).toBe(60000);
  });

  test("act rejects verify plus settle budgets above 55 s", async () => {
    const client = {
      async call() {
        throw new Error("act must validate before calling the bridge");
      },
    } as unknown as BridgeClient;

    await expect(
      act(client, {
        key: "0",
        action: "click",
        verify: { timeoutMs: 50000 },
        settle: { timeoutMs: 10000 },
      }),
    ).rejects.toMatchObject({ name: "OpError", code: "bad_request" });
  });

  test("scrollUntil finds a row revealed by a fake-device scroll", async () => {
    const bridge = startFakeBridge();
    try {
      const client = new BridgeClient({ url: bridge.url, token: bridge.token });
      const result = await scrollUntil(client, { text: "Hidden action", maxScrolls: 2 });

      expect(result.found).toBe(true);
      expect(result.scrolls).toBe(1);
      expect(result.node?.text).toBe("Hidden action");
      expect(bridge.state.swipes).toBe(1);
    } finally {
      bridge.stop();
    }
  });

  test("scrollUntil reports not-found when the fake scroll budget runs out", async () => {
    const bridge = startFakeBridge();
    try {
      const client = new BridgeClient({ url: bridge.url, token: bridge.token });
      const result = await scrollUntil(client, { text: "Missing row", maxScrolls: 1 });

      expect(result.found).toBe(false);
      expect(result.scrolls).toBe(1);
      expect(result.node).toBeUndefined();
      expect(bridge.state.swipes).toBe(1);
    } finally {
      bridge.stop();
    }
  });

  test("scrollUntil rejects an unresolved explicit container", async () => {
    const bridge = startFakeBridge();
    try {
      const client = new BridgeClient({ url: bridge.url, token: bridge.token });
      await expect(
        scrollUntil(client, { key: "0.99", text: "Hidden action" }),
      ).rejects.toMatchObject({ code: "stale_key" });
    } finally {
      bridge.stop();
    }
  });
});
