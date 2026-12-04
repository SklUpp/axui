import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { writeApkIndex } from "../src/apk.ts";
import { BridgeClient } from "../src/client.ts";
import { runDo } from "../src/do.ts";
import { listGraphs } from "../src/graph.ts";
import { findByKey } from "../src/recover.ts";
import type { Bounds, CommandResult, GraphFile, OpArgs, OpName, TreeInfo, UiNode } from "../src/types.ts";
import { PKG, startFakeBridge, type FakeBridge } from "./fake-device.ts";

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
    AX_CONFIG_DIR: mkdtempSync(join(tmpdir(), "axui-do-")),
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
  const proc = Bun.spawn([process.execPath, CLI, ...args], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

const bridges: FakeBridge[] = [];

async function bridge(opts: { emptyHash?: boolean; uiDelayMs?: number } = {}): Promise<FakeBridge> {
  const fake = startFakeBridge(opts);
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
    // Real loopback socket readiness cannot be driven by fake timers.
    await Bun.sleep(10);
  }
}

afterEach(() => {
  for (const fake of bridges.splice(0)) fake.stop();
});

interface StubDevice {
  tree: TreeInfo;
  clicks: string[];
  scrolls: { key: string; direction: string }[];
  swipes: number;
  keys: string[];
  /** Count of `tree` dumps requested by the engine. */
  treeDumps?: number;
  /** Count of `idle` settle requests. */
  idleCalls?: number;
  /** Interleaved action names, e.g. `scroll:forward`, `swipe`, `idle`. */
  events?: string[];
  /** Next N clicks acknowledge without tapping anything. */
  clickFailures?: number;
  /** Next N clicks fail with a device error. */
  clickErrors?: number;
  /** Runs before each injected click error, to simulate a changed screen. */
  onClickError?: (key: string) => void;
  /** Called after each tree dump, e.g. to advance a stubbed screen. */
  onTree?: () => void;
  onClick?: (key: string) => void;
  onSwipe?: () => void;
  /** Returns whether the scroll changed the screen; mutate `tree` when true. */
  onScroll?: (key: string, direction: string) => boolean;
  /** Makes every node scroll fail so locate falls back to gesture swipes. */
  scrollUnsupported?: boolean;
}

function uiNode(spec: Partial<UiNode> & { cls: string; bounds: Bounds }, children: UiNode[] = []): UiNode {
  return {
    key: "",
    idx: 0,
    depth: 0,
    sid: "",
    gid: "",
    id: "",
    text: "",
    desc: "",
    pkg: PKG,
    clickable: false,
    longClickable: false,
    scrollable: false,
    editable: false,
    checkable: false,
    checked: false,
    selected: false,
    enabled: true,
    visible: true,
    focused: false,
    ...spec,
    children,
  };
}

function indexKeys(root: UiNode, prefix = "0"): void {
  root.key = prefix;
  root.children.forEach((child, index) => {
    child.idx = index;
    child.depth = root.depth + 1;
    indexKeys(child, `${prefix}.${index}`);
  });
}

function stubTree(root: UiNode, hash = "h1"): TreeInfo {
  indexKeys(root);
  return {
    pkg: PKG,
    activity: ".Main",
    screen: { width: 1080, height: 2400 },
    rotation: 0,
    density: 1,
    ts: 1,
    hash,
    root,
  };
}

function flowScreen(children: UiNode[], hash: string): TreeInfo {
  return stubTree(uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, children), hash);
}

/** Minimal BridgeClient stand-in so trees, viewports, and scroll clips are controllable. */
function stubClient(device: StubDevice): BridgeClient {
  return {
    call: async (op: string, args: Record<string, unknown> = {}) => {
      const key = typeof args.key === "string" ? args.key : "";
      const node = key === "" ? null : findByKey(device.tree.root, key);
      switch (op) {
        case "tree": {
          device.treeDumps = (device.treeDumps ?? 0) + 1;
          device.onTree?.();
          return { ok: true, value: structuredClone(device.tree) };
        }
        case "setText": {
          if (node === null) return { ok: false, code: "stale_key", error: `no node ${key}` };
          node.text = String(args.text ?? "");
          return { ok: true, value: { key, text: node.text } };
        }
        case "click": {
          device.clicks.push(key);
          if (node === null) return { ok: false, code: "stale_key", error: `no node ${key}` };
          if ((device.clickErrors ?? 0) > 0) {
            device.clickErrors!--;
            device.onClickError?.(key);
            return { ok: false, code: "device_error", error: "click failed" };
          }
          if ((device.clickFailures ?? 0) > 0) {
            device.clickFailures!--;
            return { ok: true, value: { clicked: { key, text: node.text, bounds: node.bounds } } };
          }
          device.onClick?.(key);
          return { ok: true, value: { clicked: { key, text: node.text, bounds: node.bounds } } };
        }
        case "act": {
          if (device.scrollUnsupported === true) {
            return { ok: false, code: "bad_request", error: "scroll is not supported" };
          }
          const direction = typeof args.direction === "string" ? args.direction : "forward";
          device.scrolls.push({ key, direction });
          device.events?.push(`scroll:${direction}`);
          const changed = device.onScroll?.(key, direction) === true;
          return {
            ok: true,
            value: {
              verified: changed,
              ms: 1,
              acted: {
                key,
                sid: node?.sid ?? "",
                action: "scroll",
                text: node?.text ?? "",
                byCoord: false,
                bounds: node?.bounds ?? [0, 0, 1, 1],
              },
              observed: { pkg: device.tree.pkg, activity: device.tree.activity, hash: device.tree.hash },
            },
          };
        }
        case "swipe":
          device.swipes++;
          device.events?.push("swipe");
          device.onSwipe?.();
          return { ok: true, value: {} };
        case "idle":
          device.idleCalls = (device.idleCalls ?? 0) + 1;
          device.events?.push("idle");
          return { ok: true, value: { stable: true, hash: device.tree.hash, waitedMs: 0 }, ms: 1 };
        case "key":
          device.keys.push(String(args.name ?? ""));
          return { ok: true, value: { name: args.name } };
        case "apps":
          return { ok: true, value: { apps: [{ pkg: PKG, label: "Example" }] }, ms: 1 };
        case "launch":
          return { ok: true, value: { pkg: PKG }, ms: 1 };
        default:
          return { ok: false, code: "bad_request", error: `unknown op ${op}` };
      }
    },
  } as unknown as BridgeClient;
}

function permissionDialogTree(): TreeInfo {
  const allow = uiNode({
    cls: "android.widget.Button",
    text: "Allow",
    clickable: true,
    bounds: [100, 400, 520, 520],
  });
  const deny = uiNode({
    cls: "android.widget.Button",
    text: "Don't allow",
    clickable: true,
    bounds: [560, 400, 980, 520],
  });
  const tree = stubTree(
    uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [allow, deny]),
    "permission",
  );
  tree.pkg = "com.android.permissioncontroller";
  return tree;
}

function systemDialogTree(): TreeInfo {
  const notNow = uiNode({
    cls: "android.widget.Button",
    text: "Not now",
    clickable: true,
    bounds: [100, 400, 520, 520],
  });
  const tree = stubTree(
    uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [notNow]),
    "system-dialog",
  );
  tree.pkg = "com.android.systemui";
  return tree;
}

describe("ax auto", () => {
  test("open, type, and click a goal string with Russian aliases", async () => {
    const fake = await bridge();
    const result = await runCli(
      ["auto", "open com.example.app; введи bob в username; нажми Login", "--json"],
      envFor(fake),
    );
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const doc = obj(JSON.parse(result.stdout));
    expect(doc.ok).toBe(true);
    expect(list(doc.steps)).toHaveLength(3);
    for (const step of list(doc.steps).map(obj)) expect(step.verified).toBe(true);
    expect<string>(fake.state.screen).toBe("welcome");
    expect(fake.state.fields.username).toBe("bob");
  });

  test("--explore opens one hidden drawer", async () => {
    const fake = await bridge();
    fake.state.screen = "drawer";
    const result = await runCli(["auto", "нажми Wi-Fi", "--explore", "--json"], envFor(fake));
    expect(result.code).toBe(0);
    expect<string>(fake.state.screen).toBe("welcome");
    const doc = obj(JSON.parse(result.stdout));
    expect(obj(list(doc.steps)[0]).warnings).toContain(
      'opened hidden container "More options" to find "Wi-Fi"',
    );
  });

  test("runDo explores a hidden drawer by default and explore:false disables it", async () => {
    const fake = await bridge();
    const client = new BridgeClient({ url: fake.url, token: fake.token });
    fake.state.screen = "drawer";
    const byDefault = await runDo(client, { goal: "нажми Wi-Fi" });
    expect(byDefault.ok).toBe(true);
    expect<string>(fake.state.screen).toBe("welcome");
    expect(byDefault.steps[0]?.warnings).toContain('opened hidden container "More options" to find "Wi-Fi"');
    expect(byDefault.warnings.join(" ")).not.toContain("opened hidden container");

    fake.state.screen = "drawer";
    fake.state.toast = null;
    fake.state.lastAction = null;
    const disabled = await runDo(client, { goal: "нажми Wi-Fi", explore: false, maxScroll: 0, maxRecover: 0 });
    expect(disabled.ok).toBe(false);
    expect<string>(fake.state.screen).toBe("drawer");
    expect(disabled.warnings.join(" ")).not.toContain("opened hidden container");
  });

  test("resolves app labels and rejects ambiguous labels", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const opened = await runCli(["auto", "open Settings", "--json"], env);
    expect(opened.code).toBe(0);
    expect(fake.state.pkg).toBe("com.android.settings");

    const ambiguous = await runCli(["auto", "open e", "--json"], env);
    expect(ambiguous.code).toBe(2);
    expect(`${ambiguous.stdout}${ambiguous.stderr}`).toContain("ambiguous");
  });

  test("scrolls to find a target that is initially absent", async () => {
    const fake = await bridge();
    const result = await runCli(["auto", "click Hidden action", "--json", "--max-scroll", "3"], envFor(fake));
    expect(result.code).toBe(0);
    const doc = obj(JSON.parse(result.stdout));
    const steps = list(doc.steps).map(obj);
    expect(steps[0]?.verified).toBe(true);
    expect(list(steps[0]?.warnings).join(" ")).toContain("scrolled");
    expect<string>(fake.state.screen).toBe("welcome");
  });

  test("dry-run plans without mutating and reports the flow", async () => {
    const fake = await bridge();
    const result = await runCli(
      ["auto", "open com.example.app; click Login", "--dry-run", "--json"],
      envFor(fake),
    );
    expect(result.code).toBe(0);
    const doc = obj(JSON.parse(result.stdout));
    expect(doc.ok).toBe(true);
    const steps = list(doc.steps).map(obj);
    expect(steps).toHaveLength(2);
    expect(steps[0]?.verified).toBe(false);
    expect(list(steps[0]?.warnings).join(" ")).toContain("launch not executed");
    expect(fake.state.screen).toBe("login");
    expect(fake.state.lastAction).toBeNull();
    const flow = obj(doc.flow);
    expect(list(flow.steps).length).toBeGreaterThan(0);
  });

  test("keeps the audit flow only with --keep", async () => {
    const fake = await bridge();
    const result = await runCli(
      ["auto", "open com.example.app", "--dry-run", "--keep", "--json"],
      envFor(fake),
    );
    expect(result.code).toBe(0);
    const doc = obj(JSON.parse(result.stdout));
    const kept = String(doc.flowPath ?? "");
    expect(kept).not.toBe("");
    expect(existsSync(kept)).toBe(true);
    rmSync(dirname(kept), { recursive: true, force: true });
  });

  test("max-actions and max-scroll limits fail with a clear message", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const limited = await runCli(["auto", "open com.example.app; click Login", "--max-actions", "1", "--json"], env);
    expect(limited.code).toBe(1);
    expect(limited.stdout).toContain("max-actions");

    const notFound = await runCli(
      ["auto", "click definitely-absent", "--max-scroll", "0", "--json"],
      env,
    );
    expect(notFound.code).toBe(1);
    expect(notFound.stdout).toContain("not found");
  });

  test("--shot-on-fail writes a temp PNG only when the run fails", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const failed = await runCli(
      ["auto", "click definitely-absent", "--max-scroll", "0", "--shot-on-fail", "--json"],
      env,
    );
    expect(failed.code).toBe(1);
    const doc = obj(JSON.parse(failed.stdout));
    const shotPath = String(doc.shotPath ?? "");
    expect(shotPath).not.toBe("");
    expect(existsSync(shotPath)).toBe(true);
    rmSync(dirname(shotPath), { recursive: true, force: true });

    const ok = await runCli(["auto", "open com.example.app", "--shot-on-fail", "--json"], env);
    expect(ok.code).toBe(0);
    expect(obj(JSON.parse(ok.stdout)).shotPath).toBeUndefined();
  });

  test("wait <ms> is a pause, not a text target", async () => {
    const fake = await bridge();
    const result = await runCli(["auto", "wait 100", "--json"], envFor(fake));
    expect(result.code).toBe(0);
    expect(list(JSON.parse(result.stdout).steps).map((step) => obj(step).action)).toEqual(["sleep"]);
  });

  test("wait polls for the timeout without scrolling", async () => {
    const fake = await bridge();
    const started = Date.now();
    const result = await runCli(
      ["auto", "wait Hidden action", "--timeout", "500", "--json"],
      envFor(fake),
    );
    const elapsed = Date.now() - started;
    expect(result.code).toBe(4);
    expect(result.stdout).toContain("timeout");
    expect(elapsed).toBeGreaterThanOrEqual(450);
    expect(fake.state.swipes).toBe(0);
  });

  test("retries a unique alternate selector after a no-op click", async () => {
    const fake = await bridge();
    fake.state.clickFailures = 1;
    const result = await runCli(
      ["auto", "open com.example.app; введи bob в username; click Login", "--json"],
      envFor(fake),
    );
    expect(result.code).toBe(0);
    const doc = obj(JSON.parse(result.stdout));
    const steps = list(doc.steps).map(obj);
    const click = steps[steps.length - 1];
    expect(click?.selector).toEqual([{ cls: "android.widget.Button", text: "Login" }]);
    expect(String(list(click?.warnings).join(" "))).toContain("attempt 1 did not change");
  });

  test("identical duplicate targets are ambiguous by default", async () => {
    const fake = await bridge();
    fake.state.screen = "dupes";
    fake.state.clickFailures = 1;
    const result = await runCli(["auto", "click Ghost", "--json"], envFor(fake));
    expect(result.code).toBe(1);
    const doc = obj(JSON.parse(result.stdout));
    expect(doc.code).toBe("ambiguous");
    expect(list(doc.candidates)).toHaveLength(2);
    const clickSteps = list(obj(doc.flow).steps).map(obj).filter((step) => step.click !== undefined);
    expect(clickSteps).toHaveLength(0);
  });

  test("empty hash snapshots detect text and checked mutations", async () => {
    const fake = await bridge({ emptyHash: true });
    fake.state.screen = "row";
    const result = await runCli(["auto", "click Rename; click Feature", "--json"], envFor(fake));
    expect(result.code).toBe(0);
    const doc = obj(JSON.parse(result.stdout));
    for (const step of list(doc.steps).map(obj)) expect(step.verified).toBe(true);
    expect(fake.state.renamed).toBe(true);
    expect(fake.state.featureOn).toBe(true);
  });

  test("type without text is a usage error", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    for (const goal of ["type into username", "type hello", "type hello into", "введи привет"]) {
      const result = await runCli(["auto", goal], env);
      expect(result.code).toBe(2);
      expect(`${result.stdout}${result.stderr}`).toContain("type needs");
    }
  });

  test("waits for a delayed fragment transition after a click", async () => {
    const fake = await bridge({ uiDelayMs: 300 });
    const result = await runCli(
      ["auto", "open com.example.app; type bob into username; click Login", "--json"],
      envFor(fake),
    );
    expect(result.code).toBe(0);
    const doc = obj(JSON.parse(result.stdout));
    const steps = list(doc.steps).map(obj);
    const click = steps[steps.length - 1];
    expect(click?.verified).toBe(true);
    const clickSteps = list(obj(doc.flow).steps).map(obj).filter((step) => step.click !== undefined);
    expect(clickSteps).toHaveLength(1);
  });

  test("prefers the larger clickable row over a header with the same label", async () => {
    const fake = await bridge();
    fake.state.screen = "headerrow";
    const result = await runCli(["auto", "click Wi-Fi", "--json"], envFor(fake));
    expect(result.code).toBe(0);
    const doc = obj(JSON.parse(result.stdout));
    const steps = list(doc.steps).map(obj);
    expect(steps).toHaveLength(1);
    expect(steps[0]?.selector).toEqual([{ id: "wifi-row" }]);
    const clickSteps = list(obj(doc.flow).steps).map(obj).filter((step) => step.click !== undefined);
    expect(clickSteps).toHaveLength(1);
    const warnings = String(list(steps[0]?.warnings).join(" "));
    expect(warnings).toContain("bounds=");
    expect(warnings).toContain("sid=");
    expect(warnings).toContain("wifi-header");
  });

  test("quoted targets keep semicolons and quoted text keeps 'into'", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    fake.state.screen = "dupes";
    const clicked = await runCli(["auto", 'click "Save; draft"', "--json"], env);
    expect(clicked.code).toBe(0);
    expect<string>(fake.state.screen).toBe("welcome");

    fake.state.screen = "login";
    const typed = await runCli(
      ["auto", 'open com.example.app; type "a into b" into username; click Login', "--json"],
      env,
    );
    expect(typed.code).toBe(0);
    expect(fake.state.fields.username).toBe("a into b");
  });

  test("falls back to sid and target-presence checks when the tree hash is empty", async () => {
    const fake = await bridge({ emptyHash: true });
    const result = await runCli(["auto", "click Hidden action", "--json"], envFor(fake));
    expect(result.code).toBe(0);
    expect<string>(fake.state.screen).toBe("welcome");
  });

  test("unsupported goal segments are usage errors", async () => {
    const fake = await bridge();
    const result = await runCli(["auto", "teleport home"], envFor(fake));
    expect(result.code).toBe(2);
    expect(`${result.stdout}${result.stderr}`).toContain("unsupported goal segment");
  });

  test("--lock unlocks after a successful run", async () => {
    const fake = await bridge();
    const result = await runCli(
      ["auto", "open com.example.app; type bob into username", "--lock", "--json"],
      envFor(fake),
    );
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("lock: input locked");
    expect(result.stderr).toContain("lock: input unlocked");
    expect(fake.state.lock).toBeNull();
    expect(fake.state.fields.username).toBe("bob");
  });

  test("--lock unlocks after a forced failure", async () => {
    const fake = await bridge();
    const result = await runCli(["auto", "click Missing", "--lock", "--json"], envFor(fake));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("lock: input locked");
    expect(result.stderr).toContain("lock: input unlocked");
    expect(fake.state.lock).toBeNull();
  });

  test("--lock scrolls to find through the node and unlocks", async () => {
    const fake = await bridge();
    const result = await runCli(["auto", "click Hidden action", "--lock", "--json"], envFor(fake));
    expect(result.code).toBe(0);
    const doc = obj(JSON.parse(result.stdout));
    expect(doc.ok).toBe(true);
    expect<string>(fake.state.screen).toBe("welcome");
    expect(fake.state.swipes).toBeGreaterThan(0);
    expect(fake.state.lock).toBeNull();
    const warnings = [
      ...list(doc.warnings ?? []),
      ...list(doc.steps).map((step) => String(list(obj(step).warnings ?? []).join(" "))),
    ].join(" ");
    expect(warnings).toContain("node-scrolled");
  });

  test("explicit swipe fails fast while locked", async () => {
    const fake = await bridge();
    const result = await runCli(["auto", "swipe up", "--lock", "--json"], envFor(fake));
    expect(result.code).toBe(1);
    const doc = obj(JSON.parse(result.stdout));
    expect(list(doc.errors ?? []).join(" ")).toContain("gestures are unavailable while input is locked");
    expect(fake.state.swipes).toBe(0);
    expect(fake.state.lock).toBeNull();
  });

  test("scroll goal uses the node while locked", async () => {
    const fake = await bridge();
    const result = await runCli(["auto", "scroll down", "--lock", "--json"], envFor(fake));
    expect(result.code).toBe(0);
    expect(fake.state.swipes).toBeGreaterThan(0);
    expect(fake.state.lock).toBeNull();
  });

  test("--dry-run never locks", async () => {
    const fake = await bridge();
    const result = await runCli(["auto", "click Login", "--dry-run", "--lock", "--json"], envFor(fake));
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("lock: skipped during --dry-run");
    expect(fake.state.lock).toBeNull();
  });
});

describe("runDo task mode and viewport behavior", () => {
  test("explore rolls back an opened drawer with BACK when the target is missing", async () => {
    const fake = await bridge();
    fake.state.screen = "drawer";
    const client = new BridgeClient({ url: fake.url, token: fake.token });
    const result = await runDo(client, { goal: "click Missing", maxScroll: 0, maxRecover: 0 });
    expect(result.ok).toBe(false);
    expect(result.warnings.join(" ")).toContain('pressed back to close hidden container "More options"');
    expect(fake.state.lastAction).toBe("key:back");
  });

  test("falls back to a cached APK uiMatch alias", async () => {
    const cache = mkdtempSync(join(tmpdir(), "axui-apk-"));
    const previous = process.env.XDG_CACHE_HOME;
    process.env.XDG_CACHE_HOME = cache;
    try {
      writeApkIndex({
        schema: 1,
        pkg: PKG,
        versionCode: 1,
        versionName: "1",
        apkPath: join(cache, "base.apk"),
        apkSize: 0,
        apkMtimeMs: 0,
        builtAt: 0,
        resources: [{ id: "0x7f010001", name: "login", values: { "": "Login", de: "ZzzQ" } }],
      });
      const fake = await bridge();
      fake.state.screen = "login";
      const client = new BridgeClient({ url: fake.url, token: fake.token });
      const result = await runDo(client, { goal: "type bob into username; click ZzzQ", maxScroll: 0 });
      expect(result.ok).toBe(true);
      expect<string>(fake.state.screen).toBe("welcome");
      expect(result.steps.at(-1)?.warnings).toContain('apk alias "ZzzQ" -> "Login"');
    } finally {
      if (previous === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = previous;
      rmSync(cache, { recursive: true, force: true });
    }
  });

  test("until exits early, pre-satisfied runs do nothing, and unmet goals fail", async () => {
    const fake = await bridge();
    const client = new BridgeClient({ url: fake.url, token: fake.token });
    fake.state.screen = "welcome";
    const early = await runDo(client, { goal: "click Logout", until: { text: "Login" } });
    expect(early.ok).toBe(true);
    expect(early.done).toBe(true);
    expect<string>(fake.state.screen).toBe("login");

    fake.state.screen = "welcome";
    const pre = await runDo(client, { goal: "wait 10", until: { text: "Logout" } });
    expect(pre.ok).toBe(true);
    expect(pre.done).toBe(true);
    expect(pre.steps).toHaveLength(0);
    expect<string>(fake.state.screen).toBe("welcome");

    const unmet = await runDo(client, { goal: "wait 10", until: { text: "Never" }, maxAttempts: 1 });
    expect(unmet.ok).toBe(false);
    expect(unmet.exitCode).toBe(1);
    expect(unmet.done).toBe(false);
    expect(unmet.code).toBe("until_not_met");
  });

  test("maxAttempts stops on a repeated screen with loop_detected", async () => {
    const fake = await bridge();
    const client = new BridgeClient({ url: fake.url, token: fake.token });
    fake.state.screen = "welcome";
    const result = await runDo(client, { goal: "wait 10", until: { text: "Never" }, maxAttempts: 2 });
    expect(result.ok).toBe(false);
    expect(result.code).toBe("loop_detected");
    expect(result.done).toBe(false);
    expect(result.errors?.join(" ")).toContain("repeated screen state");
  });

  test("guards act once before a segment", async () => {
    const fake = await bridge();
    const client = new BridgeClient({ url: fake.url, token: fake.token });
    fake.state.screen = "welcome";
    const result = await runDo(client, {
      goal: "wait 10",
      guards: [{ sel: [{ text: "Logout" }], action: "click" }],
    });
    expect(result.ok).toBe(true);
    expect<string>(fake.state.screen).toBe("login");
    expect(result.warnings).toContain('guard: click "Logout"');
  });

  test("beforeAct observes the live act and its failure propagates", async () => {
    const fake = await bridge();
    const client = new BridgeClient({ url: fake.url, token: fake.token });
    fake.state.screen = "welcome";
    const seen: { action: string; target?: string; node?: string; selector?: unknown }[] = [];
    const hooked = await runDo(client, {
      goal: "click Logout",
      beforeAct: (info) =>
        seen.push({ action: info.action, target: info.target, node: info.node?.text, selector: info.selector }),
    });
    expect(hooked.ok).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.action).toBe("click");
    expect(seen[0]?.target).toBe("Logout");
    expect(seen[0]?.node).toBe("Logout");
    expect(Array.isArray(seen[0]?.selector)).toBe(true);

    fake.state.screen = "welcome";
    const veto = new Error("veto");
    await expect(
      runDo(client, {
        goal: "click Logout",
        beforeAct: () => {
          throw veto;
        },
      }),
    ).rejects.toThrow("veto");
    expect<string>(fake.state.screen).toBe("welcome");
  });

  test("pollForChange ignores clock and progress-bar churn but sees real text changes", async () => {
    const clock = uiNode({ cls: "android.widget.TextView", id: "clock", text: "12:00", bounds: [0, 0, 300, 100] });
    const progress = uiNode({ cls: "android.widget.ProgressBar", id: "progress", text: "0%", bounds: [0, 100, 300, 120] });
    const noop = uiNode({ cls: "android.widget.Button", text: "Noop", clickable: true, bounds: [0, 200, 300, 280] });
    const noisy: StubDevice = {
      tree: stubTree(uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [clock, progress, noop])),
      clicks: [],
      scrolls: [],
      swipes: 0,
      keys: [],
    };
    noisy.onClick = () => {
      clock.text = "12:01";
      progress.text = "37%";
      noisy.tree.hash = "h2";
    };
    const ignored = await runDo(stubClient(noisy), {
      goal: "click Noop",
      maxScroll: 0,
      maxRecover: 0,
      timeoutMs: 1700,
    });
    expect(ignored.ok).toBe(false);
    expect(noisy.clicks.length).toBeGreaterThan(0);
    expect(clock.text).toBe("12:01");

    const status = uiNode({ cls: "android.widget.TextView", text: "Idle", bounds: [100, 0, 900, 100] });
    const save = uiNode({ cls: "android.widget.Button", text: "Save", clickable: true, bounds: [100, 200, 900, 280] });
    const real: StubDevice = {
      tree: stubTree(uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [status, save])),
      clicks: [],
      scrolls: [],
      swipes: 0,
      keys: [],
    };
    real.onClick = () => {
      status.text = "Done";
      real.tree.hash = "h2";
    };
    const verified = await runDo(stubClient(real), { goal: "click Save", maxScroll: 0 });
    expect(verified.ok).toBe(true);
    expect(verified.steps[0]?.verified).toBe(true);
  }, 15000);

  test("locate reuses the within scope dump instead of dumping the tree again", async () => {
    const status = uiNode({ cls: "android.widget.TextView", text: "Idle", bounds: [100, 0, 900, 100] });
    const save = uiNode({ cls: "android.widget.Button", text: "Save", clickable: true, bounds: [100, 200, 900, 280] });
    const panel = uiNode({ cls: "android.widget.FrameLayout", id: "panel", bounds: [0, 150, 1080, 400] }, [save]);
    const device: StubDevice = {
      tree: stubTree(uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [status, panel])),
      clicks: [],
      scrolls: [],
      swipes: 0,
      keys: [],
    };
    let dumpsAtClick = -1;
    device.onClick = () => {
      dumpsAtClick = device.treeDumps!;
      status.text = "Done";
      device.tree.hash = "h2";
    };
    const result = await runDo(stubClient(device), { goal: "click Save", within: [{ id: "panel" }], maxScroll: 0 });
    expect(result.ok).toBe(true);
    // recovery pre-attempt tree, scope dump, action snapshot: locate adds none.
    expect(dumpsAtClick).toBe(3);
    // Only the post-click verification dump follows.
    expect(device.treeDumps).toBe(dumpsAtClick + 1);
  }, 15000);

  test("type with within reuses the scope dump for its locate pass", async () => {
    const field = uiNode({ cls: "android.widget.EditText", id: "username", editable: true, bounds: [100, 200, 900, 280] });
    const panel = uiNode({ cls: "android.widget.FrameLayout", id: "panel", bounds: [0, 150, 1080, 400] }, [field]);
    const device: StubDevice = {
      tree: stubTree(uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [panel])),
      clicks: [],
      scrolls: [],
      swipes: 0,
      keys: [],
    };
    const result = await runDo(stubClient(device), {
      goal: "type bob into username",
      within: [{ id: "panel" }],
      maxScroll: 0,
    });
    expect(result.ok).toBe(true);
    expect(field.text).toBe("bob");
    // recovery pre-attempt tree, scope dump, pre-type snapshot, post-type verify.
    expect(device.treeDumps).toBe(4);
  }, 15000);

  test("swipe with within reuses the scope dump instead of dumping the tree again", async () => {
    const status = uiNode({ cls: "android.widget.TextView", text: "Idle", bounds: [100, 0, 900, 100] });
    const panel = uiNode({ cls: "android.widget.FrameLayout", id: "panel", bounds: [0, 150, 1080, 900] });
    const device: StubDevice = {
      tree: stubTree(uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [status, panel])),
      clicks: [],
      scrolls: [],
      swipes: 0,
      keys: [],
    };
    let dumpsAtSwipe = -1;
    device.onSwipe = () => {
      dumpsAtSwipe = device.treeDumps!;
      status.text = "Done";
      device.tree.hash = "h2";
    };
    const result = await runDo(stubClient(device), { goal: "swipe up", within: [{ id: "panel" }], maxScroll: 0 });
    expect(result.ok).toBe(true);
    expect(device.swipes).toBe(1);
    // recovery pre-attempt tree, scope dump; the gesture branch adds none.
    expect(dumpsAtSwipe).toBe(2);
  }, 15000);

  test("scrolls an offscreen match into view before clicking", async () => {
    const status = uiNode({ cls: "android.widget.TextView", text: "Idle", bounds: [100, 0, 900, 100] });
    const target = uiNode({ cls: "android.widget.Button", text: "Target", clickable: true, bounds: [0, 1000, 1000, 1100] });
    const list = uiNode({ cls: "android.widget.ListView", scrollable: true, bounds: [0, 300, 1000, 900] }, [target]);
    const device: StubDevice = {
      tree: stubTree(uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [status, list])),
      clicks: [],
      scrolls: [],
      swipes: 0,
      keys: [],
    };
    device.onScroll = (_key, direction) => {
      if (direction !== "forward") return false;
      target.bounds = [0, 400, 1000, 500];
      device.tree.hash = "h2";
      return true;
    };
    device.onClick = () => {
      status.text = "Done";
      device.tree.hash = "h3";
    };
    const result = await runDo(stubClient(device), { goal: "click Target", maxScroll: 2 });
    expect(result.ok).toBe(true);
    expect(device.scrolls[0]).toEqual({ key: list.key, direction: "forward" });
    expect(device.clicks).toHaveLength(1);
    expect(device.clicks[0]).toBe(target.key);
  }, 15000);

  test("flips forward to backward when a container does not move", async () => {
    const status = uiNode({ cls: "android.widget.TextView", text: "Idle", bounds: [100, 0, 900, 100] });
    const list = uiNode({ cls: "android.widget.ListView", scrollable: true, bounds: [0, 300, 1000, 900] });
    const target = uiNode({ cls: "android.widget.Button", text: "Target", clickable: true, bounds: [0, 400, 1000, 500] });
    const device: StubDevice = {
      tree: stubTree(uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [status, list])),
      clicks: [],
      scrolls: [],
      swipes: 0,
      keys: [],
    };
    device.onScroll = (_key, direction) => {
      if (direction !== "backward") return false;
      list.children.push(target);
      indexKeys(device.tree.root);
      device.tree.hash = "h2";
      return true;
    };
    device.onClick = () => {
      status.text = "Done";
      device.tree.hash = "h3";
    };
    const result = await runDo(stubClient(device), { goal: "click Target", maxScroll: 4 });
    expect(result.ok).toBe(true);
    expect(device.scrolls.map((entry) => entry.direction)).toEqual(["forward", "backward"]);
    expect(device.clicks).toHaveLength(1);
  }, 15000);

  test("advances to the next scrollable container after both directions fail", async () => {
    const status = uiNode({ cls: "android.widget.TextView", text: "Idle", bounds: [100, 0, 900, 100] });
    const first = uiNode({ cls: "android.widget.ListView", scrollable: true, bounds: [0, 300, 1000, 700] });
    const second = uiNode({ cls: "android.widget.ListView", scrollable: true, bounds: [0, 800, 1000, 1200] });
    const target = uiNode({ cls: "android.widget.Button", text: "Target", clickable: true, bounds: [0, 900, 1000, 1000] });
    const device: StubDevice = {
      tree: stubTree(
        uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [status, first, second]),
      ),
      clicks: [],
      scrolls: [],
      swipes: 0,
      keys: [],
    };
    device.onScroll = (key, direction) => {
      if (key !== second.key || direction !== "forward") return false;
      second.children.push(target);
      indexKeys(device.tree.root);
      device.tree.hash = "h2";
      return true;
    };
    device.onClick = () => {
      status.text = "Done";
      device.tree.hash = "h3";
    };
    const result = await runDo(stubClient(device), { goal: "click Target", maxScroll: 6 });
    expect(result.ok).toBe(true);
    expect(device.scrolls.map((entry) => entry.key)).toEqual([first.key, first.key, second.key]);
    expect(device.scrolls.map((entry) => entry.direction)).toEqual(["forward", "backward", "forward"]);
    expect(device.clicks).toHaveLength(1);
  }, 20000);

  test("rejects unknown selector condition keys for until and guards", async () => {
    const device: StubDevice = {
      tree: stubTree(uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] })),
      clicks: [],
      scrolls: [],
      swipes: 0,
      keys: [],
    };
    const client = stubClient(device);
    await expect(
      runDo(client, { goal: "wait 10", until: { sel: [{ txet: "x" } as never] } }),
    ).rejects.toThrow(/unknown key/);
    await expect(
      runDo(client, { goal: "wait 10", guards: [{ sel: [{ bogus: true } as never], action: "click" }] }),
    ).rejects.toThrow(/unknown key/);
  });

  test("treats an interactive runtime_enabled switch as stable state", async () => {
    const toggle = uiNode({
      cls: "android.widget.Switch",
      id: "runtime_enabled",
      text: "Runtime",
      checkable: true,
      checked: false,
      clickable: true,
      bounds: [100, 200, 900, 300],
    });
    const device: StubDevice = {
      tree: stubTree(uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [toggle])),
      clicks: [],
      scrolls: [],
      swipes: 0,
      keys: [],
    };
    device.onClick = () => {
      toggle.checked = true;
      device.tree.hash = "h2";
    };
    const result = await runDo(stubClient(device), { goal: "click runtime_enabled", maxScroll: 0 });
    expect(result.ok).toBe(true);
    expect(result.steps[0]?.verified).toBe(true);
    expect(toggle.checked).toBe(true);
  });

  test("detects a desc change even while a clock node ticks", async () => {
    const clock = uiNode({ cls: "android.widget.TextView", id: "clock", text: "12:00", bounds: [0, 0, 300, 100] });
    const status = uiNode({ cls: "android.widget.ImageView", desc: "Idle", bounds: [100, 120, 300, 220] });
    const refresh = uiNode({ cls: "android.widget.Button", text: "Refresh", clickable: true, bounds: [100, 300, 900, 400] });
    const device: StubDevice = {
      tree: stubTree(uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [clock, status, refresh])),
      clicks: [],
      scrolls: [],
      swipes: 0,
      keys: [],
    };
    device.onClick = () => {
      clock.text = "12:01";
      status.desc = "Busy";
      device.tree.hash = "h2";
    };
    const result = await runDo(stubClient(device), { goal: "click Refresh", maxScroll: 0 });
    expect(result.ok).toBe(true);
    expect(result.steps[0]?.verified).toBe(true);
    expect(status.desc).toBe("Busy");
  }, 10000);

  test("checks until before launching options.app", async () => {
    const fake = await bridge();
    fake.state.screen = "welcome";
    const client = new BridgeClient({ url: fake.url, token: fake.token });
    const result = await runDo(client, { goal: "wait 10", app: "Settings", until: { pkg: PKG } });
    expect(result.ok).toBe(true);
    expect(result.done).toBe(true);
    expect(result.steps).toHaveLength(0);
    expect<string>(fake.state.pkg).toBe(PKG);
    expect<string>(fake.state.screen).toBe("welcome");
  });

  test("launch waits through a permission dialog and reuses the readiness tree", async () => {
    const allow = uiNode({
      cls: "android.widget.Button",
      text: "Allow",
      clickable: true,
      bounds: [100, 400, 520, 520],
    });
    const deny = uiNode({
      cls: "android.widget.Button",
      text: "Don't allow",
      clickable: true,
      bounds: [560, 400, 980, 520],
    });
    const permission = stubTree(
      uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [allow, deny]),
      "permission",
    );
    permission.pkg = "com.android.permissioncontroller";
    const save = uiNode({
      cls: "android.widget.Button",
      text: "Save",
      clickable: true,
      bounds: [100, 600, 980, 720],
    });
    const app = stubTree(
      uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [save]),
      "app",
    );
    const device: StubDevice = { tree: permission, clicks: [], scrolls: [], swipes: 0, keys: [] };
    device.onClick = () => {
      if (device.tree === permission) device.tree = app;
      else {
        app.hash = "app-saved";
        save.text = "Saved";
      }
    };

    const result = await runDo(stubClient(device), {
      app: "Example",
      goal: "click Save",
      maxScroll: 0,
      allowPermissions: true,
    });

    expect(result.ok).toBe(true);
    expect(result.steps.map((step) => step.action)).toEqual(["open", "click"]);
    expect(result.steps[0]?.verified).toBe(true);
    expect(device.clicks).toEqual([allow.key, save.key]);
    expect(result.warnings.join(" ")).toContain(
      'permission: granted com.android.permissioncontroller "Allow"',
    );
  });

  test("launch permission grant obeys maxActions", async () => {
    const device: StubDevice = { tree: permissionDialogTree(), clicks: [], scrolls: [], swipes: 0, keys: [] };

    const result = await runDo(stubClient(device), {
      app: "Example",
      allowPermissions: true,
      maxActions: 1,
      goal: "wait 10",
    });

    expect(result.ok).toBe(false);
    expect(result.code).toBe("budget");
    expect(result.errors?.join(" ")).toContain("max-actions 1");
    expect(device.clicks).toHaveLength(0);
  });

  test("launch dismissals stop at maxRecover", async () => {
    const device: StubDevice = { tree: systemDialogTree(), clicks: [], scrolls: [], swipes: 0, keys: [] };

    const result = await runDo(stubClient(device), {
      app: "Example",
      timeoutMs: 250,
      maxRecover: 0,
      goal: "wait 10",
    });

    expect(device.clicks).toHaveLength(0);
    expect(result.ok).toBe(false);
    expect(result.code).toBe("landed_other_pkg");
    expect(result.errors?.join(" ")).toContain("landed on com.android.systemui");
  });

  test("explore:false skips non-permission dialogs during launch", async () => {
    const device: StubDevice = { tree: systemDialogTree(), clicks: [], scrolls: [], swipes: 0, keys: [] };

    const result = await runDo(stubClient(device), {
      app: "Example",
      allowPermissions: true,
      explore: false,
      timeoutMs: 250,
      goal: "wait 10",
    });

    expect(device.clicks).toHaveLength(0);
    expect(result.ok).toBe(false);
  });

  test("non-dismissible foreign windows spend no launch budget", async () => {
    const home = uiNode({
      cls: "android.widget.TextView",
      text: "Home",
      bounds: [100, 100, 980, 220],
    });
    const foreign = stubTree(
      uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [home]),
      "launcher",
    );
    foreign.pkg = "com.android.launcher3";
    const ready = uiNode({
      cls: "android.widget.Button",
      text: "Ready",
      clickable: true,
      bounds: [100, 600, 980, 720],
    });
    const app = stubTree(
      uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [ready]),
      "app",
    );
    const device: StubDevice = { tree: foreign, clicks: [], scrolls: [], swipes: 0, keys: [] };
    device.onTree = () => {
      if ((device.treeDumps ?? 0) >= 2) device.tree = app;
    };
    device.onClick = () => {
      app.hash = "app-ready";
      ready.text = "Done";
    };

    const result = await runDo(stubClient(device), {
      app: "Example",
      goal: "click Ready",
      maxActions: 2,
      maxRecover: 1,
      maxScroll: 0,
    });

    expect(result.ok).toBe(true);
    expect(result.steps.map((step) => step.action)).toEqual(["open", "click"]);
    expect(device.clicks).toHaveLength(1);
  });

  test("rechecks until after a guard acts", async () => {
    const fake = await bridge();
    fake.state.screen = "welcome";
    const client = new BridgeClient({ url: fake.url, token: fake.token });
    const result = await runDo(client, {
      goal: "click definitely-absent",
      until: { text: "Login" },
      guards: [{ sel: [{ text: "Logout" }], action: "click" }],
    });
    expect(result.ok).toBe(true);
    expect(result.done).toBe(true);
    expect(result.steps).toHaveLength(0);
    expect<string>(fake.state.screen).toBe("login");
  });

  test("preserves the final step failure instead of until_not_met", async () => {
    const fake = await bridge();
    const client = new BridgeClient({ url: fake.url, token: fake.token });
    fake.state.screen = "welcome";
    const result = await runDo(client, {
      goal: "click definitely-absent",
      until: { text: "Never" },
      maxAttempts: 1,
      maxScroll: 0,
      maxRecover: 0,
    });
    expect(result.ok).toBe(false);
    expect(result.done).toBe(false);
    expect(result.code).not.toBe("until_not_met");
    expect(result.code).toBe("exhausted");
    expect(result.errors?.join(" ")).toContain("not found");
  });

  test("APK alias retry shares the maxScroll budget", async () => {
    const cache = mkdtempSync(join(tmpdir(), "axui-apk-"));
    const previous = process.env.XDG_CACHE_HOME;
    process.env.XDG_CACHE_HOME = cache;
    try {
      writeApkIndex({
        schema: 1,
        pkg: PKG,
        versionCode: 1,
        versionName: "1",
        apkPath: join(cache, "base.apk"),
        apkSize: 0,
        apkMtimeMs: 0,
        builtAt: 0,
        resources: [{ id: "0x7f010001", name: "login", values: { "": "Login", de: "ZzzQ" } }],
      });
      const loginLabel = uiNode({ cls: "android.widget.TextView", text: "Login", bounds: [100, 300, 900, 400] });
      const list = uiNode({ cls: "android.widget.ListView", scrollable: true, bounds: [0, 600, 1000, 1000] });
      const device: StubDevice = {
        tree: stubTree(
          uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [loginLabel, list]),
        ),
        clicks: [],
        scrolls: [],
        swipes: 0,
        keys: [],
      };
      device.onScroll = () => false;
      const result = await runDo(stubClient(device), {
        goal: "click ZzzQ",
        maxScroll: 1,
        maxRecover: 0,
      });
      expect(result.ok).toBe(false);
      expect(device.scrolls).toHaveLength(1);
    } finally {
      if (previous === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = previous;
      rmSync(cache, { recursive: true, force: true });
    }
  }, 10000);


  test("maxActions stops before a fallback swipe after a no-op node scroll", async () => {
    const status = uiNode({ cls: "android.widget.TextView", text: "Idle", bounds: [100, 0, 900, 100] });
    const list = uiNode({ cls: "android.widget.ListView", scrollable: true, bounds: [0, 300, 1000, 900] });
    const device: StubDevice = {
      tree: stubTree(uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [status, list])),
      clicks: [],
      scrolls: [],
      swipes: 0,
      keys: [],
    };
    device.onScroll = () => false;
    const result = await runDo(stubClient(device), {
      goal: "click Target",
      maxScroll: 5,
      maxActions: 1,
      maxRecover: 0,
    });
    expect(result.ok).toBe(false);
    expect(device.scrolls).toHaveLength(1);
    expect(device.swipes).toBe(0);
    expect(result.errors?.join(" ")).toContain("max-actions 1");
  }, 10000);

  test("rejects unknown keys inside relation selectors", async () => {
    const device: StubDevice = {
      tree: stubTree(uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] })),
      clicks: [],
      scrolls: [],
      swipes: 0,
      keys: [],
    };
    await expect(
      runDo(stubClient(device), {
        goal: "wait 10",
        until: { sel: [{ rightOf: { bogus: true } as never }] },
      }),
    ).rejects.toThrow(/unknown key/);
  });

  test("stops after the first guard once until is met", async () => {
    const fake = await bridge();
    fake.state.screen = "welcome";
    const client = new BridgeClient({ url: fake.url, token: fake.token });
    const result = await runDo(client, {
      goal: "wait 10",
      until: { text: "Login" },
      guards: [
        { sel: [{ text: "Logout" }], action: "click" },
        { sel: [{ text: "Login" }], action: "click" },
      ],
    });
    expect(result.ok).toBe(true);
    expect(result.done).toBe(true);
    expect<string>(fake.state.screen).toBe("login");
    expect(fake.state.toast).toBeNull();
    expect(result.warnings.filter((warning) => warning.startsWith("guard: "))).toHaveLength(1);
  });

  test("guard passes dump the tree once, then again only after a guard fires", async () => {
    const tray = (): { device: StubDevice; logout: UiNode } => {
      const logout = uiNode({
        cls: "android.widget.Button",
        text: "Logout",
        clickable: true,
        bounds: [100, 200, 500, 300],
      });
      return {
        logout,
        device: {
          tree: stubTree(uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [logout])),
          clicks: [],
          scrolls: [],
          swipes: 0,
          keys: [],
        },
      };
    };
    const quiet = tray();
    const quietRun = await runDo(stubClient(quiet.device), {
      goal: "wait 10",
      guards: [
        { sel: [{ text: "Nope" }], action: "click" },
        { sel: [{ text: "Missing" }], action: "click" },
      ],
    });
    expect(quietRun.ok).toBe(true);
    // One guard pass dump plus the recovery pre-attempt dump.
    expect(quiet.device.treeDumps).toBe(2);

    const fired = tray();
    const firedRun = await runDo(stubClient(fired.device), {
      goal: "wait 10",
      guards: [
        { sel: [{ text: "Logout" }], action: "click" },
        { sel: [{ text: "Missing" }], action: "click" },
      ],
    });
    expect(firedRun.ok).toBe(true);
    // Matching guard fired: the next guard must look at a fresh tree.
    expect(fired.device.treeDumps).toBe(3);
    expect(fired.device.clicks).toEqual([fired.logout.key]);
  });

  test("a non-clickable label with no clickable ancestor taps its coordinates", async () => {
    const label = uiNode({ cls: "android.widget.TextView", text: "Action", bounds: [100, 300, 500, 400] });
    const device: StubDevice = {
      tree: stubTree(uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [label])),
      clicks: [],
      scrolls: [],
      swipes: 0,
      keys: [],
    };
    device.onClick = () => {
      device.tree.hash = "h2";
    };
    const result = await runDo(stubClient(device), { goal: "click Action", maxScroll: 0, maxRecover: 0 });
    expect(result.ok).toBe(true);
    expect(device.clicks).toEqual([label.key]);
  }, 10000);

  test("long press promotes a long-clickable-only node", async () => {
    const item = uiNode({
      cls: "android.widget.TextView",
      text: "Action",
      longClickable: true,
      clickable: false,
      bounds: [100, 300, 500, 400],
    });
    const device: StubDevice = {
      tree: stubTree(uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [item])),
      clicks: [],
      scrolls: [],
      swipes: 0,
      keys: [],
    };
    device.onClick = () => {
      device.tree.hash = "h2";
    };
    const result = await runDo(stubClient(device), { goal: "long Action", maxScroll: 0, maxRecover: 0 });
    expect(result.ok).toBe(true);
    expect(device.clicks).toEqual([item.key]);
  }, 10000);

  test("a same-node fallback keeps the GID guard after a screen change", async () => {
    const row = (gid: string): UiNode =>
      uiNode(
        {
          cls: "android.widget.LinearLayout",
          id: `row-${gid}`,
          gid,
          clickable: true,
          bounds: [0, 300, 1080, 700],
        },
        [uiNode({ cls: "android.widget.TextView", text: "Action", bounds: [40, 340, 500, 500] })],
      );
    const first = row("g1");
    const device: StubDevice = {
      tree: stubTree(uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [first])),
      clicks: [],
      scrolls: [],
      swipes: 0,
      keys: [],
    };
    const replacement = row("g2");
    device.clickErrors = 1;
    device.onClickError = () => {
      device.tree.root.children = [replacement];
      indexKeys(device.tree.root);
      device.tree.hash = "h2";
    };
    const result = await runDo(stubClient(device), { goal: "click Action", maxScroll: 0, maxRecover: 0 });
    expect(result.ok).toBe(false);
    expect(device.clicks).toEqual([first.key]);
    expect((result.steps[0]?.warnings ?? []).join(" ")).toContain("screen moved to a different node");
  }, 10000);

  test("a changed screen promotes a fallback label to its clickable row", async () => {
    const label = uiNode({ cls: "android.widget.TextView", text: "Action", bounds: [40, 340, 500, 500] });
    const row = uiNode(
      { cls: "android.widget.LinearLayout", id: "row", clickable: true, bounds: [0, 300, 1080, 700] },
      [label],
    );
    const device: StubDevice = {
      tree: stubTree(uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [row])),
      clicks: [],
      scrolls: [],
      swipes: 0,
      keys: [],
    };
    device.clickErrors = 1;
    device.onClickError = () => {
      device.tree.hash = "h2";
    };
    device.onClick = () => {
      device.tree.hash = "h3";
    };
    const result = await runDo(stubClient(device), { goal: "click Action", maxScroll: 0, maxRecover: 0 });
    expect(result.ok).toBe(true);
    expect(device.clicks).toEqual([row.key, row.key]);
  }, 10000);

  test("scoped revalidation skips earlier out-of-scope matches", async () => {
    const button = uiNode({
      cls: "android.widget.Button",
      text: "Action",
      clickable: true,
      bounds: [100, 400, 500, 500],
    });
    const panel = uiNode(
      { cls: "android.widget.FrameLayout", id: "panel", bounds: [0, 300, 1000, 900] },
      [button],
    );
    const device: StubDevice = {
      tree: stubTree(uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [panel])),
      clicks: [],
      scrolls: [],
      swipes: 0,
      keys: [],
    };
    device.clickErrors = 1;
    device.onClickError = () => {
      const outside = (): UiNode =>
        uiNode({
          cls: "android.widget.Button",
          text: "Action",
          clickable: true,
          bounds: [100, 400, 500, 500],
        });
      device.tree.root.children.unshift(outside(), outside());
      indexKeys(device.tree.root);
      device.tree.hash = "h2";
    };
    device.onClick = () => {
      device.tree.hash = "h3";
    };
    const result = await runDo(stubClient(device), {
      goal: "click Action",
      within: [{ id: "panel" }],
      maxScroll: 0,
      maxRecover: 0,
    });
    expect(result.ok).toBe(true);
    expect(device.clicks.at(-1)).toBe(button.key);
  }, 10000);

  test("a later segment's guard pass sees a dialog the first pass missed", async () => {
    const open = uiNode({
      cls: "android.widget.Button",
      text: "Open dialog",
      clickable: true,
      bounds: [100, 200, 500, 300],
    });
    const allow = uiNode({
      cls: "android.widget.Button",
      text: "Allow",
      clickable: true,
      bounds: [100, 400, 500, 500],
    });
    let dialogOpen = false;
    const device: StubDevice = {
      tree: stubTree(uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [open])),
      clicks: [],
      scrolls: [],
      swipes: 0,
      keys: [],
    };
    device.onClick = (key) => {
      if (key !== open.key || dialogOpen) return;
      dialogOpen = true;
      device.tree.root.children.push(allow);
      indexKeys(device.tree.root);
      device.tree.hash = "h2";
    };
    const result = await runDo(stubClient(device), {
      goal: "click Open dialog; wait 10",
      guards: [{ sel: [{ text: "Allow" }], action: "click" }],
      maxScroll: 0,
    });
    expect(result.ok).toBe(true);
    expect(device.clicks).toEqual([open.key, allow.key]);
    expect(result.warnings).toContain('guard: click "Allow"');
  });

  test("scroll fallback prefers a vertical container over a horizontal strip", async () => {
    const horizontal = uiNode({
      cls: "android.widget.HorizontalScrollView",
      scrollable: true,
      bounds: [0, 100, 1080, 400],
    });
    const vertical = uiNode({
      cls: "android.widget.ListView",
      scrollable: true,
      bounds: [0, 500, 400, 1000],
    });
    const device: StubDevice = {
      tree: stubTree(
        uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [horizontal, vertical]),
      ),
      clicks: [],
      scrolls: [],
      swipes: 0,
      keys: [],
    };
    device.onScroll = (key) => {
      if (key !== vertical.key) return false;
      vertical.children.push(
        uiNode({ cls: "android.widget.Button", text: "Target", clickable: true, bounds: [0, 600, 400, 700] }),
      );
      indexKeys(device.tree.root);
      device.tree.hash = "h2";
      return true;
    };
    device.onClick = () => {
      device.tree.hash = "h3";
    };
    const result = await runDo(stubClient(device), { goal: "click Target", maxScroll: 1, timeoutMs: 3000 });
    expect(result.ok).toBe(true);
    expect(device.scrolls[0]?.key).toBe(vertical.key);
    expect(device.swipes).toBe(0);
  }, 10000);

  test("settles once with idle before flipping an empty scroll", async () => {
    const list = uiNode({
      cls: "android.widget.ListView",
      scrollable: true,
      bounds: [0, 300, 500, 1500],
    });
    const device: StubDevice = {
      tree: stubTree(uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [list])),
      clicks: [],
      scrolls: [],
      swipes: 0,
      keys: [],
      events: [],
    };
    device.onScroll = () => false;
    const result = await runDo(stubClient(device), {
      goal: "click Missing",
      maxScroll: 3,
      maxRecover: 0,
      timeoutMs: 8000,
    });
    expect(result.ok).toBe(false);
    const events = device.events ?? [];
    const idleAt = events.indexOf("idle");
    const backAt = events.indexOf("scroll:backward");
    expect(device.idleCalls).toBeGreaterThanOrEqual(1);
    expect(idleAt).toBeGreaterThanOrEqual(0);
    expect(backAt).toBeGreaterThan(idleAt);
  }, 10000);

  const headerRowDevice = (): { device: StubDevice; row: UiNode; header: UiNode } => {
    const row = uiNode(
      { cls: "android.widget.LinearLayout", id: "wifi-row", clickable: true, bounds: [0, 300, 1080, 700] },
      [uiNode({ cls: "android.widget.TextView", text: "Wi-Fi", bounds: [40, 340, 500, 500] })],
    );
    const header = uiNode(
      { cls: "android.widget.LinearLayout", id: "wifi-header", clickable: true, bounds: [0, 100, 1080, 220] },
      [uiNode({ cls: "android.widget.TextView", text: "Wi-Fi", bounds: [40, 120, 400, 200] })],
    );
    return {
      row,
      header,
      device: {
        tree: stubTree(uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [header, row])),
        clicks: [],
        scrolls: [],
        swipes: 0,
        keys: [],
      },
    };
  };

  test("a no-op primary click never falls through to another match", async () => {
    const { device, row } = headerRowDevice();
    device.clickFailures = 1;
    const result = await runDo(stubClient(device), { goal: "click Wi-Fi", maxScroll: 0, maxRecover: 0 });
    expect(result.ok).toBe(false);
    expect(result.code).toBe("exhausted");
    expect(device.clicks.length).toBeGreaterThan(0);
    expect(device.clicks.every((key) => key === row.key)).toBe(true);
  }, 10000);

  test("--first may fall through to another matched node", async () => {
    const { device, header, row } = headerRowDevice();
    device.clickFailures = 1;
    device.onClick = (key) => {
      if (key === header.key) device.tree.hash = "h2";
    };
    const result = await runDo(stubClient(device), {
      goal: "click Wi-Fi",
      first: true,
      maxScroll: 0,
      maxRecover: 0,
    });
    expect(result.ok).toBe(true);
    expect(device.clicks[0]).toBe(row.key);
    expect(device.clicks).toContain(header.key);
  }, 10000);

  test("explicit --sid outside --within aborts instead of falling back to query matches", async () => {
    const inside = uiNode({
      key: "0.0",
      sid: "sid-in",
      cls: "android.widget.Button",
      text: "Save",
      clickable: true,
      bounds: [50, 100, 300, 180],
    });
    const outside = uiNode({
      key: "0.1",
      sid: "sid-out",
      cls: "android.widget.Button",
      text: "Save",
      clickable: true,
      bounds: [50, 300, 300, 380],
    });
    const scope = uiNode(
      { key: "0.2", id: "scope", cls: "android.widget.LinearLayout", bounds: [0, 0, 1080, 200] },
      [inside],
    );
    const device: StubDevice = {
      tree: stubTree(uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [scope, outside])),
      clicks: [],
      scrolls: [],
      swipes: 0,
      keys: [],
    };
    const result = await runDo(stubClient(device), {
      goal: "click Save",
      sid: "sid-out",
      within: [{ id: "scope" }],
      maxScroll: 0,
      maxRecover: 0,
    });
    expect(result.ok).toBe(false);
    expect(result.code).toBe("scope_not_found");
    expect(device.clicks).toEqual([]);
  }, 10000);
});

describe("runDo structural graph recording", () => {
  function transitionDevice(): StubDevice {
    const save = uiNode({ cls: "android.widget.Button", text: "Save", clickable: true, bounds: [100, 400, 980, 520] });
    const root = uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [save]);
    const device: StubDevice = {
      tree: stubTree(root, "h1"),
      clicks: [],
      scrolls: [],
      swipes: 0,
      keys: [],
    };
    device.onClick = () => {
      root.children = [uiNode({ cls: "android.widget.TextView", text: "Saved", bounds: [100, 400, 980, 520] })];
      indexKeys(root);
      device.tree.hash = "h2";
    };
    return device;
  }

  test("records screens and a verified click edge by default", async () => {
    const dir = mkdtempSync(join(tmpdir(), "axui-graph-do-"));
    try {
      const result = await runDo(stubClient(transitionDevice()), { goal: "click Save", graphDir: dir });
      expect(result.ok).toBe(true);
      const entries = listGraphs(dir);
      expect(entries).toHaveLength(1);
      const graph = JSON.parse(readFileSync(entries[0]!.path, "utf8")) as GraphFile;
      expect(graph.pkg).toBe(PKG);
      expect(graph.screens.length).toBeGreaterThanOrEqual(2);
      expect(graph.edges.some((edge) => edge.action.kind === "click")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);

  test("graph:false and AX_GRAPH=0 skip recording", async () => {
    const offDir = mkdtempSync(join(tmpdir(), "axui-graph-do-off-"));
    const envDir = mkdtempSync(join(tmpdir(), "axui-graph-do-env-"));
    const saved = process.env.AX_GRAPH;
    try {
      const disabled = await runDo(stubClient(transitionDevice()), {
        goal: "click Save",
        graphDir: offDir,
        graph: false,
      });
      expect(disabled.ok).toBe(true);
      expect(listGraphs(offDir)).toEqual([]);

      process.env.AX_GRAPH = "0";
      const envDisabled = await runDo(stubClient(transitionDevice()), { goal: "click Save", graphDir: envDir });
      expect(envDisabled.ok).toBe(true);
      expect(listGraphs(envDir)).toEqual([]);
    } finally {
      if (saved === undefined) delete process.env.AX_GRAPH;
      else process.env.AX_GRAPH = saved;
      rmSync(offDir, { recursive: true, force: true });
      rmSync(envDir, { recursive: true, force: true });
    }
  }, 15000);

  test("an unwritable graphDir never fails the run", async () => {
    const dir = mkdtempSync(join(tmpdir(), "axui-graph-do-bad-"));
    try {
      const blocker = join(dir, "not-a-dir");
      writeFileSync(blocker, "blocked");
      const result = await runDo(stubClient(transitionDevice()), { goal: "click Save", graphDir: blocker });
      expect(result.ok).toBe(true);
      expect(result.code).toBeUndefined();
      expect(listGraphs(blocker)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);
});

describe("focused typing graph privacy", () => {
  test("records the focused editable gid without typed text or a value hash", async () => {
    const dir = mkdtempSync(join(tmpdir(), "axui-graph-do-type-"));
    const field = uiNode({
      cls: "android.widget.EditText",
      id: "secret-field",
      gid: "gid-secret-field",
      editable: true,
      focused: true,
      bounds: [100, 400, 980, 520],
    });
    const root = stubTree(uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [field]), "h1");
    const secret = "hunter2-do-secret";
    class FocusedTypeClient extends BridgeClient {
      override async call<O extends OpName>(op: O, args?: OpArgs[O]): Promise<CommandResult> {
        if (op === "tree") return { ok: true, value: structuredClone(root), ms: 1 };
        if (op === "setText") {
          field.text = String((args as Record<string, unknown> | undefined)?.text ?? "");
          root.hash = "h2";
          return { ok: true, value: { key: "0.0", text: field.text }, ms: 1 };
        }
        return { ok: false, code: "unsupported", error: `unexpected op ${op}`, ms: 0 };
      }
    }
    try {
      const result = await runDo(new FocusedTypeClient({ url: "http://127.0.0.1:1", token: "0123456789abcdef" }), {
        steps: [{ action: "type", text: secret }],
        graphDir: dir,
      });
      expect(result.ok).toBe(true);
      const entries = listGraphs(dir);
      expect(entries).toHaveLength(1);
      const raw = readFileSync(entries[0]!.path, "utf8");
      const graph = JSON.parse(raw) as GraphFile;
      const typeEdge = graph.edges.find((edge) => edge.action.kind === "type");
      expect(typeEdge?.action).toEqual({ kind: "type", gid: "gid-secret-field" });
      expect(raw).not.toContain(secret);
      expect(raw).not.toContain("valueHash");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);
});
describe("transition settle and vertical scroll bounds", () => {
  test("waits for an animating transition to settle before capturing the post-click screen", async () => {
    const dir = mkdtempSync(join(tmpdir(), "axui-graph-settle-"));
    const tabBtn = uiNode({ cls: "android.widget.Button", text: "Finance", clickable: true, bounds: [500, 100, 900, 200] });
    const startLabel = uiNode({ cls: "android.widget.Button", text: "Calc", clickable: true, bounds: [100, 400, 500, 500] });
    const animLabel = uiNode({ cls: "android.widget.Button", text: "Sliding...", clickable: true, bounds: [100, 400, 500, 500] });
    const settledLabel = uiNode({ cls: "android.widget.Button", text: "Loan", clickable: true, bounds: [100, 400, 500, 500] });
    const initial = stubTree(uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [tabBtn, startLabel]), "h-start");
    const midSlide = stubTree(uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [tabBtn, animLabel]), "h-anim");
    const settled = stubTree(uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [tabBtn, settledLabel]), "h-settled");
    const device: StubDevice = {
      tree: initial,
      clicks: [],
      scrolls: [],
      swipes: 0,
      keys: [],
    };
    device.onClick = (key) => {
      if (key === tabBtn.key) device.tree = midSlide;
      else device.tree = stubTree(uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [tabBtn]), "h-done");
    };
    class SettlingClient extends BridgeClient {
      override async call<O extends OpName>(op: O, args?: OpArgs[O]): Promise<CommandResult> {
        if (op === "idle") {
          device.idleCalls = (device.idleCalls ?? 0) + 1;
          if (device.tree.hash === midSlide.hash) device.tree = settled;
          return { ok: true, value: { stable: true, hash: device.tree.hash, waitedMs: 120 }, ms: 1 };
        }
        return stubClient(device).call(op, args);
      }
    }
    try {
      const result = await runDo(new SettlingClient({ url: "http://127.0.0.1:1", token: "0123456789abcdef" }), {
        goal: "click Finance; click Loan",
        graphDir: dir,
        persistLabels: true,
        maxScroll: 0,
        maxRecover: 0,
      });
      expect(result.ok).toBe(true);
      expect(device.idleCalls).toBeGreaterThanOrEqual(2);
      const entries = listGraphs(dir);
      expect(entries).toHaveLength(1);
      const graph = JSON.parse(readFileSync(entries[0]!.path, "utf8")) as GraphFile;
      const labels = Object.values(graph.screens).flatMap((screen) => screen.labels);
      expect(labels).not.toContain("Sliding...");
      expect(labels).toContain("Loan");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);

  test("rejects a transient flicker that settles back to the pre-click screen", async () => {
    const btn = uiNode({ cls: "android.widget.Button", text: "Noop", clickable: true, bounds: [100, 200, 400, 300] });
    const beforeTree = stubTree(uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [btn]), "h1");
    const rippleTree = stubTree(
      uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [
        btn,
        uiNode({ cls: "android.widget.TextView", text: "Ripple", bounds: [100, 400, 300, 450] }),
      ]),
      "h-ripple",
    );
    const device: StubDevice = { tree: beforeTree, clicks: [], scrolls: [], swipes: 0, keys: [] };
    device.onClick = () => {
      device.tree = rippleTree;
    };
    class BounceClient extends BridgeClient {
      override async call<O extends OpName>(op: O, args?: OpArgs[O]): Promise<CommandResult> {
        if (op === "idle") {
          device.tree = beforeTree;
          return { ok: true, value: { stable: true, hash: beforeTree.hash, waitedMs: 80 }, ms: 1 };
        }
        return stubClient(device).call(op, args);
      }
    }
    const result = await runDo(new BounceClient({ url: "http://127.0.0.1:1", token: "0123456789abcdef" }), {
      goal: "click Noop",
      timeoutMs: 6000,
      maxScroll: 0,
      maxRecover: 0,
    });
    expect(result.ok).toBe(false);
    expect(result.code).toBe("exhausted");
    expect(result.errors?.join(" ")).toContain("unverified");
  }, 15000);

  test("scroll down swipes inside the vertical scrollable instead of an earlier horizontal ViewPager", async () => {
    const pager = uiNode({
      cls: "androidx.viewpager.widget.ViewPager",
      scrollable: true,
      bounds: [0, 100, 1080, 240],
    });
    const list = uiNode({
      cls: "android.widget.ScrollView",
      scrollable: true,
      bounds: [0, 300, 1080, 2200],
    });
    const device: StubDevice = {
      tree: stubTree(uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [pager, list]), "h1"),
      clicks: [],
      scrolls: [],
      swipes: 0,
      keys: [],
    };
    const swipes: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
    class SwipeCaptureClient extends BridgeClient {
      override async call<O extends OpName>(op: O, args?: OpArgs[O]): Promise<CommandResult> {
        if (op === "swipe") {
          const raw = (args ?? {}) as Record<string, unknown>;
          swipes.push({ x1: Number(raw.x1), y1: Number(raw.y1), x2: Number(raw.x2), y2: Number(raw.y2) });
          device.tree = stubTree(uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [pager, list]), "h2");
          return { ok: true, value: {}, ms: 1 };
        }
        return stubClient(device).call(op, args);
      }
    }
    const result = await runDo(new SwipeCaptureClient({ url: "http://127.0.0.1:1", token: "0123456789abcdef" }), {
      goal: "scroll down",
      maxRecover: 0,
    });
    expect(result.ok).toBe(true);
    expect(swipes).toHaveLength(1);
    expect(swipes[0]!.y1).toBeGreaterThan(300);
    expect(swipes[0]!.y2).toBeGreaterThan(300);
  }, 15000);
  test("scroll fallback prefers nested RecyclerView over a taller parent ViewPager", async () => {
    const list = uiNode({
      cls: "androidx.recyclerview.widget.RecyclerView",
      scrollable: true,
      bounds: [0, 320, 1080, 2100],
    });
    const pager = uiNode(
      {
        cls: "androidx.viewpager.widget.OriginalViewPager",
        scrollable: true,
        bounds: [0, 200, 1080, 2200],
      },
      [list],
    );
    const device: StubDevice = {
      tree: stubTree(uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [pager]), "h1"),
      clicks: [],
      scrolls: [],
      swipes: 0,
      keys: [],
    };
    device.onScroll = (key) => {
      if (key !== list.key) return false;
      list.children.push(
        uiNode({ cls: "android.widget.Button", text: "Target", clickable: true, bounds: [0, 600, 400, 700] }),
      );
      indexKeys(device.tree.root);
      device.tree.hash = "h2";
      return true;
    };
    device.onClick = () => {
      device.tree.hash = "h3";
    };
    const result = await runDo(stubClient(device), {
      goal: "click Target",
      maxScroll: 1,
      maxRecover: 0,
      timeoutMs: 3000,
    });
    expect(result.ok).toBe(true);
    expect(device.scrolls[0]?.key).toBe(list.key);
    expect(device.swipes).toBe(0);
  }, 10000);
});
describe("visual diff and graph detour navigation", () => {
  test("--visual verifies a Canvas-style click when cropped PNG changes with no tree change", async () => {
    const custom = uiNode({ cls: "android.view.View", desc: "Custom checkbox control", clickable: true, bounds: [100, 300, 200, 400] });
    const tree = stubTree(uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [custom]), "h-static");
    const device: StubDevice = { tree, clicks: [], scrolls: [], swipes: 0, keys: [] };
    let shotSeq = 0;
    class VisualClient extends BridgeClient {
      override async call<O extends OpName>(op: O, args?: OpArgs[O]): Promise<CommandResult> {
        if (op === "screenshot") {
          shotSeq += 1;
          const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, device.clicks.length]).toString("base64");
          const raw = (args ?? {}) as Record<string, unknown>;
          return { ok: true, value: { png, width: 100, height: 100, scale: 1, bytes: 9, seq: shotSeq, crop: raw.crop }, ms: 1 };
        }
        return stubClient(device).call(op, args);
      }
    }
    const result = await runDo(new VisualClient({ url: "http://127.0.0.1:1", token: "0123456789abcdef" }), {
      goal: "click Custom checkbox control",
      visual: true,
      timeoutMs: 4000,
      maxScroll: 0,
      maxRecover: 0,
    });
    expect(result.ok).toBe(true);
    expect(result.steps[0]?.verified).toBe(true);
    expect(result.steps[0]?.warnings?.some((w) => w.includes("visual bounds diff"))).toBe(true);
  }, 15000);

  test("auto-verifies a custom checkbox click when --visual is not set", async () => {
    const custom = uiNode({
      cls: "android.view.View",
      desc: "Custom checkbox control",
      clickable: true,
      bounds: [100, 300, 200, 400],
    });
    const tree = stubTree(uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [custom]), "h-static");
    const device: StubDevice = { tree, clicks: [], scrolls: [], swipes: 0, keys: [] };
    let shots = 0;
    class AutoVisualClient extends BridgeClient {
      override async call<O extends OpName>(op: O, args?: OpArgs[O]): Promise<CommandResult> {
        if (op === "screenshot") {
          shots += 1;
          const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, device.clicks.length]).toString(
            "base64",
          );
          const raw = (args ?? {}) as Record<string, unknown>;
          return { ok: true, value: { png, width: 100, height: 100, scale: 1, bytes: 9, seq: shots, crop: raw.crop }, ms: 1 };
        }
        return stubClient(device).call(op, args);
      }
    }
    const result = await runDo(new AutoVisualClient({ url: "http://127.0.0.1:1", token: "0123456789abcdef" }), {
      goal: "click Custom checkbox control",
      timeoutMs: 4000,
      maxScroll: 0,
      maxRecover: 0,
    });
    expect(result.ok).toBe(true);
    expect(result.steps[0]?.verified).toBe(true);
    expect(result.steps[0]?.warnings?.some((w) => w.includes("auto fallback"))).toBe(true);
    expect(shots).toBe(2);
  }, 15000);

  test("auto-visual leaves ordinary labeled buttons on the strict tree path", async () => {
    const btn = uiNode({ cls: "android.widget.Button", text: "Continue", clickable: true, bounds: [100, 200, 400, 300] });
    const tree = stubTree(uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [btn]), "h-static");
    const device: StubDevice = { tree, clicks: [], scrolls: [], swipes: 0, keys: [] };
    let shots = 0;
    class NoShotClient extends BridgeClient {
      override async call<O extends OpName>(op: O, args?: OpArgs[O]): Promise<CommandResult> {
        if (op === "screenshot") {
          shots += 1;
          const png = Buffer.alloc(9).toString("base64");
          return { ok: true, value: { png, width: 100, height: 100, scale: 1, bytes: 9, seq: shots }, ms: 1 };
        }
        return stubClient(device).call(op, args);
      }
    }
    const result = await runDo(new NoShotClient({ url: "http://127.0.0.1:1", token: "0123456789abcdef" }), {
      goal: "click Continue",
      timeoutMs: 6000,
      maxScroll: 0,
      maxRecover: 0,
    });
    expect(result.ok).toBe(false);
    expect(result.errors?.join(" ")).toContain("unverified");
    expect(shots).toBe(0);
  }, 15000);

  test("--no-visual never captures even for a custom control", async () => {
    const custom = uiNode({
      cls: "android.view.View",
      desc: "Custom checkbox control",
      clickable: true,
      bounds: [100, 300, 200, 400],
    });
    const tree = stubTree(uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [custom]), "h-static");
    const device: StubDevice = { tree, clicks: [], scrolls: [], swipes: 0, keys: [] };
    let shots = 0;
    class NoShotClient extends BridgeClient {
      override async call<O extends OpName>(op: O, args?: OpArgs[O]): Promise<CommandResult> {
        if (op === "screenshot") {
          shots += 1;
          const png = Buffer.alloc(9).toString("base64");
          return { ok: true, value: { png, width: 100, height: 100, scale: 1, bytes: 9, seq: shots }, ms: 1 };
        }
        return stubClient(device).call(op, args);
      }
    }
    const result = await runDo(new NoShotClient({ url: "http://127.0.0.1:1", token: "0123456789abcdef" }), {
      goal: "click Custom checkbox control",
      visual: false,
      timeoutMs: 4000,
      maxScroll: 0,
      maxRecover: 0,
    });
    expect(result.ok).toBe(false);
    expect(shots).toBe(0);
  }, 15000);

  test("ordinary empty-onClick button still fails when --visual PNG does not change", async () => {
    const btn = uiNode({ cls: "android.widget.Button", text: "Continue", clickable: true, bounds: [100, 200, 400, 300] });
    const tree = stubTree(uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [btn]), "h-static");
    const device: StubDevice = { tree, clicks: [], scrolls: [], swipes: 0, keys: [] };
    let shots = 0;
    class SamePngClient extends BridgeClient {
      override async call<O extends OpName>(op: O, args?: OpArgs[O]): Promise<CommandResult> {
        if (op === "screenshot") {
          shots += 1;
          const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");
          const raw = (args ?? {}) as Record<string, unknown>;
          return { ok: true, value: { png, width: 100, height: 100, scale: 1, bytes: 9, seq: shots, crop: raw.crop }, ms: 1 };
        }
        return stubClient(device).call(op, args);
      }
    }
    const result = await runDo(new SamePngClient({ url: "http://127.0.0.1:1", token: "0123456789abcdef" }), {
      goal: "click Continue",
      visual: true,
      timeoutMs: 6000,
      maxScroll: 0,
      maxRecover: 0,
    });
    expect(result.ok).toBe(false);
    expect(result.errors?.join(" ")).toContain("unverified");
    expect(shots).toBeGreaterThanOrEqual(2);
  }, 15000);

  test("--explore switches to an unselected tab when the target lives there", async () => {
    const homeTab = uiNode({
      cls: "android.widget.Button",
      text: "Home",
      clickable: true,
      selected: true,
      bounds: [0, 100, 540, 180],
    });
    const settingsTab = uiNode({
      cls: "android.widget.Button",
      text: "Settings",
      clickable: true,
      selected: false,
      bounds: [540, 100, 1080, 180],
    });
    const homeBody = uiNode({ cls: "android.widget.TextView", text: "Welcome", bounds: [100, 400, 500, 460] });
    const exportBtn = uiNode({ cls: "android.widget.Button", text: "Export", clickable: true, bounds: [100, 500, 500, 600] });
    const homeTree = stubTree(
      uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [homeTab, settingsTab, homeBody]),
      "h-home",
    );
    const settingsTree = stubTree(
      uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [homeTab, settingsTab, exportBtn]),
      "h-settings",
    );
    const exportedTree = stubTree(
      uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [
        homeTab,
        settingsTab,
        uiNode({ cls: "android.widget.TextView", text: "Exported", bounds: [100, 500, 500, 600] }),
      ]),
      "h-exported",
    );
    const device: StubDevice = { tree: homeTree, clicks: [], scrolls: [], swipes: 0, keys: [] };
    const exportKey = exportBtn.key;
    device.onClick = (key) => {
      if (device.tree.hash === "h-home" && key === settingsTab.key) device.tree = settingsTree;
      else if (device.tree.hash === "h-settings" && key === exportKey) device.tree = exportedTree;
    };
    const result = await runDo(stubClient(device), {
      goal: "click Export",
      timeoutMs: 4000,
      maxScroll: 0,
      maxRecover: 0,
    });
    expect(result.ok).toBe(true);
    expect(device.clicks).toContain(settingsTab.key);
    expect(result.steps[0]?.warnings?.some((w) => w.includes('explore: switched tab "Settings"'))).toBe(true);
  }, 15000);

  test("--explore never taps crawler-unsafe tabs", async () => {
    const homeTab = uiNode({
      cls: "android.widget.Button",
      text: "Home",
      clickable: true,
      selected: true,
      bounds: [0, 100, 540, 180],
    });
    const logoutTab = uiNode({
      cls: "android.widget.Button",
      text: "Log out",
      clickable: true,
      selected: false,
      bounds: [540, 100, 1080, 180],
    });
    const deleteTab = uiNode({
      cls: "android.widget.Button",
      text: "Delete",
      clickable: true,
      selected: false,
      bounds: [270, 100, 540, 180],
    });
    const tree = stubTree(
      uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [homeTab, logoutTab, deleteTab]),
      "h-home",
    );
    const device: StubDevice = { tree, clicks: [], scrolls: [], swipes: 0, keys: [] };
    const result = await runDo(stubClient(device), {
      goal: "click Export",
      timeoutMs: 4000,
      maxScroll: 0,
      maxRecover: 0,
    });
    expect(result.ok).toBe(false);
    expect(device.clicks).toHaveLength(0);
  }, 15000);

  test("--explore presses back when a tab leaves the package", async () => {
    const homeTab = uiNode({
      cls: "android.widget.Button",
      text: "Home",
      clickable: true,
      selected: true,
      bounds: [0, 100, 540, 180],
    });
    const settingsTab = uiNode({
      cls: "android.widget.Button",
      text: "Settings",
      clickable: true,
      selected: false,
      bounds: [540, 100, 1080, 180],
    });
    const homeTree = stubTree(
      uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [homeTab, settingsTab]),
      "h-home",
    );
    const foreignTree = stubTree(
      uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [homeTab, settingsTab]),
      "h-foreign",
    );
    foreignTree.pkg = "com.other.app";
    const device: StubDevice = { tree: homeTree, clicks: [], scrolls: [], swipes: 0, keys: [] };
    device.onClick = (key) => {
      if (key === settingsTab.key) device.tree = foreignTree;
    };
    const result = await runDo(stubClient(device), {
      goal: "click Export",
      timeoutMs: 6000,
      maxScroll: 0,
      maxRecover: 0,
    });
    expect(result.ok).toBe(false);
    expect(device.keys).toContain("back");
  }, 15000);
  test("--explore follows a tab into another non-blocked package when target lives there", async () => {
    const homeTab = uiNode({
      cls: "android.widget.Button",
      text: "Home",
      clickable: true,
      selected: true,
      bounds: [0, 100, 540, 180],
    });
    const batteryTab = uiNode({
      cls: "android.widget.Button",
      text: "Battery",
      clickable: true,
      selected: false,
      bounds: [540, 100, 1080, 180],
    });
    const saveBtn = uiNode({
      cls: "android.widget.Button",
      text: "Power saver",
      clickable: true,
      bounds: [100, 400, 600, 500],
      pkg: "com.miui.securitycenter",
    });
    const homeTree = stubTree(
      uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [homeTab, batteryTab]),
      "h-home",
    );
    const securityTree = stubTree(
      uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400], pkg: "com.miui.securitycenter" }, [saveBtn]),
      "h-security",
    );
    securityTree.pkg = "com.miui.securitycenter";
    const device: StubDevice = { tree: homeTree, clicks: [], scrolls: [], swipes: 0, keys: [] };
    device.onClick = (key) => {
      if (key === batteryTab.key) device.tree = securityTree;
      else if (key === saveBtn.key) device.tree = { ...securityTree, hash: "h-saved" };
    };
    const result = await runDo(stubClient(device), {
      goal: "click Power saver",
      timeoutMs: 6000,
      maxScroll: 0,
      maxRecover: 0,
    });
    expect(result.ok).toBe(true);
    expect(device.clicks).toEqual([batteryTab.key, saveBtn.key]);
  }, 15000);

  test("--explore restores the original tab after a fruitless switch", async () => {
    const homeTab = uiNode({
      cls: "android.widget.Button",
      text: "Home",
      clickable: true,
      selected: true,
      bounds: [0, 100, 540, 180],
    });
    const settingsTab = uiNode({
      cls: "android.widget.Button",
      text: "Settings",
      clickable: true,
      selected: false,
      bounds: [540, 100, 1080, 180],
    });
    const homeTree = stubTree(
      uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [
        homeTab,
        settingsTab,
        uiNode({ cls: "android.widget.TextView", text: "Welcome", bounds: [100, 400, 500, 460] }),
      ]),
      "h-home",
    );
    const settingsTree = stubTree(
      uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [
        homeTab,
        settingsTab,
        uiNode({ cls: "android.widget.TextView", text: "Preferences", bounds: [100, 400, 500, 460] }),
      ]),
      "h-settings",
    );
    const device: StubDevice = { tree: homeTree, clicks: [], scrolls: [], swipes: 0, keys: [] };
    device.onClick = (key) => {
      if (key === settingsTab.key) device.tree = settingsTree;
      else if (key === homeTab.key) device.tree = homeTree;
    };
    const result = await runDo(stubClient(device), {
      goal: "click Export",
      timeoutMs: 4000,
      maxScroll: 0,
      maxRecover: 0,
    });
    expect(result.ok).toBe(false);
    expect(device.clicks).toEqual([settingsTab.key, homeTab.key]);
    expect(device.tree.hash).toBe("h-home");
  }, 15000);

  test("--explore picks a unique selector when a safe and an unsafe tab share an id", async () => {
    const homeTab = uiNode({
      cls: "android.widget.Button",
      text: "Home",
      id: "com.example.app:id/tab",
      clickable: true,
      selected: true,
      bounds: [0, 100, 360, 180],
    });
    const settingsTab = uiNode({
      cls: "android.widget.Button",
      text: "Settings",
      id: "com.example.app:id/tab",
      clickable: true,
      selected: false,
      bounds: [360, 100, 720, 180],
    });
    const logoutTab = uiNode({
      cls: "android.widget.Button",
      text: "Log out",
      id: "com.example.app:id/tab",
      clickable: true,
      selected: false,
      bounds: [720, 100, 1080, 180],
    });
    const exportBtn = uiNode({ cls: "android.widget.Button", text: "Export", clickable: true, bounds: [100, 500, 500, 600] });
    const homeTree = stubTree(
      uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [homeTab, settingsTab, logoutTab]),
      "h-home",
    );
    const settingsTree = stubTree(
      uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [homeTab, settingsTab, logoutTab, exportBtn]),
      "h-settings",
    );
    const exportedTree = stubTree(
      uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [homeTab, settingsTab, logoutTab]),
      "h-exported",
    );
    const device: StubDevice = { tree: homeTree, clicks: [], scrolls: [], swipes: 0, keys: [] };
    const exportKey = exportBtn.key;
    device.onClick = (key) => {
      if (device.tree.hash === "h-home" && key === settingsTab.key) device.tree = settingsTree;
      else if (device.tree.hash === "h-settings" && key === exportKey) device.tree = exportedTree;
    };
    const result = await runDo(stubClient(device), {
      goal: "click Export",
      timeoutMs: 4000,
      maxScroll: 0,
      maxRecover: 0,
    });
    expect(result.ok).toBe(true);
    expect(device.clicks[0]).toBe(settingsTab.key);
    expect(device.clicks).not.toContain(logoutTab.key);
  }, 15000);

  test("beforeAct veto stops an exploratory tab click", async () => {
    const homeTab = uiNode({
      cls: "android.widget.Button",
      text: "Home",
      clickable: true,
      selected: true,
      bounds: [0, 100, 540, 180],
    });
    const settingsTab = uiNode({
      cls: "android.widget.Button",
      text: "Settings",
      clickable: true,
      selected: false,
      bounds: [540, 100, 1080, 180],
    });
    const tree = stubTree(
      uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [homeTab, settingsTab]),
      "h-home",
    );
    const device: StubDevice = { tree, clicks: [], scrolls: [], swipes: 0, keys: [] };
    const veto = new Error("veto tab");
    await expect(
      runDo(stubClient(device), {
        goal: "click Export",
        timeoutMs: 4000,
        maxScroll: 0,
        maxRecover: 0,
        beforeAct: () => {
          throw veto;
        },
      }),
    ).rejects.toThrow("veto tab");
    expect(device.clicks).toHaveLength(0);
  }, 15000);

  test("restore skips a crawler-unsafe original tab and presses back", async () => {
    const deleteTab = uiNode({
      cls: "android.widget.Button",
      text: "Delete",
      clickable: true,
      selected: true,
      bounds: [0, 100, 540, 180],
    });
    const settingsTab = uiNode({
      cls: "android.widget.Button",
      text: "Settings",
      clickable: true,
      selected: false,
      bounds: [540, 100, 1080, 180],
    });
    const homeTree = stubTree(
      uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [deleteTab, settingsTab]),
      "h-home",
    );
    const settingsTree = stubTree(
      uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [deleteTab, settingsTab]),
      "h-settings",
    );
    const device: StubDevice = { tree: homeTree, clicks: [], scrolls: [], swipes: 0, keys: [] };
    device.onClick = (key) => {
      if (key === settingsTab.key) device.tree = settingsTree;
    };
    const result = await runDo(stubClient(device), {
      goal: "click Export",
      timeoutMs: 4000,
      maxScroll: 0,
      maxRecover: 0,
    });
    expect(result.ok).toBe(false);
    expect(device.clicks).toEqual([settingsTab.key]);
    expect(device.keys).toContain("back");
  }, 15000);

  test("maxActions budget blocks an uncounted restore click", async () => {
    const homeTab = uiNode({
      cls: "android.widget.Button",
      text: "Home",
      clickable: true,
      selected: true,
      bounds: [0, 100, 540, 180],
    });
    const settingsTab = uiNode({
      cls: "android.widget.Button",
      text: "Settings",
      clickable: true,
      selected: false,
      bounds: [540, 100, 1080, 180],
    });
    const homeTree = stubTree(
      uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [homeTab, settingsTab]),
      "h-home",
    );
    const settingsTree = stubTree(
      uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [homeTab, settingsTab]),
      "h-settings",
    );
    const device: StubDevice = { tree: homeTree, clicks: [], scrolls: [], swipes: 0, keys: [] };
    device.onClick = (key) => {
      if (key === settingsTab.key) device.tree = settingsTree;
      else if (key === homeTab.key) device.tree = homeTree;
    };
    const result = await runDo(stubClient(device), {
      goal: "click Export",
      timeoutMs: 4000,
      maxScroll: 0,
      maxRecover: 0,
      maxActions: 1,
    });
    expect(result.ok).toBe(false);
    expect(result.code).toBe("budget");
    expect(device.clicks).toEqual([settingsTab.key]);
  }, 15000);

  test("foreground package drift blocks the exploratory tab click", async () => {
    const homeTab = uiNode({
      cls: "android.widget.Button",
      text: "Home",
      clickable: true,
      selected: true,
      bounds: [0, 100, 540, 180],
    });
    const settingsTab = uiNode({
      cls: "android.widget.Button",
      text: "Settings",
      clickable: true,
      selected: false,
      bounds: [540, 100, 1080, 180],
    });
    const tree = stubTree(
      uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [homeTab, settingsTab]),
      "h-home",
    );
    const device: StubDevice = { tree, clicks: [], scrolls: [], swipes: 0, keys: [] };
    class DriftClient extends BridgeClient {
      private dumps = 0;
      override async call<O extends OpName>(op: O, args?: OpArgs[O]): Promise<CommandResult> {
        const res = await stubClient(device).call(op, args);
        if (op === "tree") {
          this.dumps += 1;
          if (this.dumps >= 4 && res.ok && res.value !== undefined) {
            const value = structuredClone(res.value) as TreeInfo;
            value.pkg = "com.other.app";
            return { ...res, value };
          }
        }
        return res;
      }
    }
    const result = await runDo(new DriftClient({ url: "http://127.0.0.1:1", token: "0123456789abcdef" }), {
      goal: "click Export",
      timeoutMs: 4000,
      maxScroll: 0,
      maxRecover: 0,
    });
    expect(result.ok).toBe(false);
    expect(device.clicks).not.toContain(settingsTab.key);
  }, 15000);

  test("flow replay contains the explored tab click", async () => {
    const homeTab = uiNode({
      cls: "android.widget.Button",
      text: "Home",
      clickable: true,
      selected: true,
      bounds: [0, 100, 540, 180],
    });
    const settingsTab = uiNode({
      cls: "android.widget.Button",
      text: "Settings",
      clickable: true,
      selected: false,
      bounds: [540, 100, 1080, 180],
    });
    const exportBtn = uiNode({ cls: "android.widget.Button", text: "Export", clickable: true, bounds: [100, 500, 500, 600] });
    const homeTree = stubTree(
      uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [homeTab, settingsTab]),
      "h-home",
    );
    const settingsTree = stubTree(
      uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [homeTab, settingsTab, exportBtn]),
      "h-settings",
    );
    const exportedTree = stubTree(
      uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [homeTab, settingsTab]),
      "h-exported",
    );
    const device: StubDevice = { tree: homeTree, clicks: [], scrolls: [], swipes: 0, keys: [] };
    const exportKey = exportBtn.key;
    device.onClick = (key) => {
      if (device.tree.hash === "h-home" && key === settingsTab.key) device.tree = settingsTree;
      else if (device.tree.hash === "h-settings" && key === exportKey) device.tree = exportedTree;
    };
    const result = await runDo(stubClient(device), {
      goal: "click Export",
      timeoutMs: 4000,
      maxScroll: 0,
      maxRecover: 0,
    });
    expect(result.ok).toBe(true);
    expect(result.flow.steps[0]).toEqual({ click: { sel: [{ text: "Settings" }] } });
    expect(JSON.stringify(result.flow.steps[1])).toContain("Export");
  }, 15000);

  test("--explore skips tabs whose selectors cannot be made unique", async () => {
    const homeTab = uiNode({
      cls: "android.widget.Button",
      text: "Home",
      clickable: true,
      selected: true,
      bounds: [0, 100, 360, 180],
    });
    const twinA = uiNode({
      cls: "android.widget.Button",
      text: "Tab",
      clickable: true,
      selected: false,
      bounds: [360, 100, 540, 180],
    });
    const twinB = uiNode({
      cls: "android.widget.Button",
      text: "Tab",
      clickable: true,
      selected: false,
      bounds: [360, 100, 540, 180],
    });
    const tree = stubTree(
      uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [homeTab, twinA, twinB]),
      "h-home",
    );
    const device: StubDevice = { tree, clicks: [], scrolls: [], swipes: 0, keys: [] };
    const result = await runDo(stubClient(device), {
      goal: "click Export",
      timeoutMs: 4000,
      maxScroll: 0,
      maxRecover: 0,
    });
    expect(result.ok).toBe(false);
    expect(device.clicks).toHaveLength(0);
  }, 15000);

  test("--explore rejects foreground drift before the tab snapshot", async () => {
    const homeTab = uiNode({
      cls: "android.widget.Button",
      text: "Home",
      clickable: true,
      selected: true,
      bounds: [0, 100, 540, 180],
    });
    const settingsTab = uiNode({
      cls: "android.widget.Button",
      text: "Settings",
      clickable: true,
      selected: false,
      bounds: [540, 100, 1080, 180],
    });
    const tree = stubTree(
      uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [homeTab, settingsTab]),
      "h-home",
    );
    const device: StubDevice = { tree, clicks: [], scrolls: [], swipes: 0, keys: [] };
    class EarlyDriftClient extends BridgeClient {
      private dumps = 0;
      override async call<O extends OpName>(op: O, args?: OpArgs[O]): Promise<CommandResult> {
        const res = await stubClient(device).call(op, args);
        if (op === "tree") {
          this.dumps += 1;
          if (this.dumps >= 3 && res.ok && res.value !== undefined) {
            const value = structuredClone(res.value) as TreeInfo;
            value.pkg = "com.other.app";
            return { ...res, value };
          }
        }
        return res;
      }
    }
    const result = await runDo(new EarlyDriftClient({ url: "http://127.0.0.1:1", token: "0123456789abcdef" }), {
      goal: "click Export",
      timeoutMs: 4000,
      maxScroll: 0,
      maxRecover: 0,
    });
    expect(result.ok).toBe(false);
    expect(device.clicks).toHaveLength(0);
    expect(device.keys).not.toContain("back");
  }, 15000);

  test("--explore skips a second tab that becomes ambiguous after the first switch", async () => {
    const homeTab = uiNode({
      cls: "android.widget.Button",
      text: "Home",
      clickable: true,
      selected: true,
      bounds: [0, 100, 360, 180],
    });
    const settingsTab = uiNode({
      cls: "android.widget.Button",
      text: "Settings",
      clickable: true,
      selected: false,
      bounds: [360, 100, 720, 180],
    });
    const reportsTab = uiNode({
      cls: "android.widget.Button",
      text: "Reports",
      clickable: true,
      selected: false,
      bounds: [720, 100, 1080, 180],
    });
    const homeTree = stubTree(
      uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [homeTab, settingsTab, reportsTab]),
      "h-home",
    );
    const duplicate = uiNode({
      cls: "android.widget.Button",
      text: "Reports",
      id: "com.example.app:id/logout",
      clickable: true,
      bounds: [100, 800, 500, 900],
    });
    const settingsTree = stubTree(
      uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [
        homeTab,
        settingsTab,
        reportsTab,
        duplicate,
      ]),
      "h-settings",
    );
    const device: StubDevice = { tree: homeTree, clicks: [], scrolls: [], swipes: 0, keys: [] };
    device.onClick = (key) => {
      if (device.tree.hash === "h-home" && key === settingsTab.key) device.tree = settingsTree;
      else if (device.tree.hash === "h-settings" && key === homeTab.key) device.tree = homeTree;
    };
    const result = await runDo(stubClient(device), {
      goal: "click Export",
      timeoutMs: 4000,
      maxScroll: 0,
      maxRecover: 0,
    });
    expect(result.ok).toBe(false);
    expect(device.clicks).toContain(settingsTab.key);
    expect(device.clicks).not.toContain(reportsTab.key);
    expect(device.clicks).not.toContain(duplicate.key);
  }, 15000);

  test("--explore skips a sid-less candidate whose live bounds shift", async () => {
    const homeTab = uiNode({
      cls: "android.widget.Button",
      text: "Home",
      clickable: true,
      selected: true,
      bounds: [0, 100, 360, 180],
    });
    const settingsTab = uiNode({
      cls: "android.widget.Button",
      text: "Settings",
      clickable: true,
      selected: false,
      bounds: [360, 100, 720, 180],
    });
    const tree = stubTree(
      uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [homeTab, settingsTab]),
      "h-home",
    );
    const device: StubDevice = { tree, clicks: [], scrolls: [], swipes: 0, keys: [] };
    const shift = (node: UiNode): void => {
      if (node.text === "Settings") node.bounds = [720, 100, 1080, 180];
      for (const child of node.children) shift(child);
    };
    class ShiftedClient extends BridgeClient {
      private dumps = 0;
      override async call<O extends OpName>(op: O, args?: OpArgs[O]): Promise<CommandResult> {
        const res = await stubClient(device).call(op, args);
        if (op === "tree") {
          this.dumps += 1;
          if (this.dumps >= 4 && res.ok && res.value !== undefined) {
            const value = structuredClone(res.value) as TreeInfo;
            shift(value.root);
            return { ...res, value };
          }
        }
        return res;
      }
    }
    const result = await runDo(new ShiftedClient({ url: "http://127.0.0.1:1", token: "0123456789abcdef" }), {
      goal: "click Export",
      timeoutMs: 4000,
      maxScroll: 0,
      maxRecover: 0,
    });
    expect(result.ok).toBe(false);
    expect(device.clicks).not.toContain(settingsTab.key);
  }, 15000);

  test("follows a recorded graph click edge when target is absent on the current screen", async () => {
    const dir = mkdtempSync(join(tmpdir(), "axui-graph-detour-"));
    const tabBtn = uiNode({
      cls: "android.widget.Button",
      id: "com.example.app:id/tab_settings",
      gid: "gid-tab-settings",
      text: "SettingsTab",
      clickable: true,
      bounds: [500, 100, 900, 200],
    });
    const exportBtn = uiNode({
      cls: "android.widget.Button",
      id: "com.example.app:id/btn_export",
      gid: "gid-btn-export",
      text: "ExportData",
      clickable: true,
      bounds: [100, 500, 500, 620],
    });
    const homeTree = stubTree(uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [tabBtn]), "h-home");
    const settingsTree = stubTree(uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [exportBtn]), "h-settings");
    const exportedTree = stubTree(uiNode({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, []), "h-exported");
    const device: StubDevice = { tree: homeTree, clicks: [], scrolls: [], swipes: 0, keys: [] };
    device.onClick = (key) => {
      if (device.tree.hash === "h-home" && key === tabBtn.key) device.tree = settingsTree;
      else if (device.tree.hash === "h-settings" && key === exportBtn.key) device.tree = exportedTree;
    };
    const client = stubClient(device);
    try {
      const seed = await runDo(client, {
        goal: "click SettingsTab",
        graphDir: dir,
        persistLabels: true,
        maxScroll: 0,
        maxRecover: 0,
      });
      expect(seed.ok).toBe(true);
      device.tree = homeTree;
      device.clicks.length = 0;

      const detour = await runDo(client, {
        goal: "click ExportData",
        graphDir: dir,
        persistLabels: true,
        maxScroll: 0,
        maxRecover: 0,
      });
      expect(detour.ok).toBe(true);
      expect(detour.warnings?.some((w) => w.includes("graph detour"))).toBe(true);
      expect(device.clicks).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);
});

describe("do flow replay after scrolling", () => {
  test("records a scrollUntil step when node scrolling reveals the target", async () => {
    const initial = flowScreen(
      [
        uiNode({ cls: "android.widget.ListView", scrollable: true, bounds: [0, 300, 1080, 1200] }, [
          uiNode({ cls: "android.widget.TextView", text: "Item 1", bounds: [0, 300, 1080, 400] }),
        ]),
      ],
      "h-node-scroll-start",
    );
    const target = uiNode({
      cls: "android.widget.Button",
      text: "Hidden action",
      clickable: true,
      bounds: [0, 1000, 1080, 1100],
    });
    const revealed = flowScreen(
      [
        uiNode({ cls: "android.widget.ListView", scrollable: true, bounds: [0, 300, 1080, 1200] }, [
          uiNode({ cls: "android.widget.TextView", text: "Item 1", bounds: [0, 300, 1080, 400] }),
        ]),
        target,
      ],
      "h-node-scroll-revealed",
    );
    const device: StubDevice = { tree: initial, clicks: [], scrolls: [], swipes: 0, keys: [] };
    device.onScroll = () => {
      if (device.tree.hash !== "h-node-scroll-start") return false;
      device.tree = revealed;
      return true;
    };
    device.onClick = () => {
      device.tree = flowScreen([], "h-node-scroll-done");
    };
    const result = await runDo(stubClient(device), {
      goal: "click Hidden action",
      maxScroll: 3,
      maxRecover: 0,
      timeoutMs: 4000,
    });
    expect(result.ok).toBe(true);
    expect(result.flow.steps[0]).toEqual({
      scrollUntil: { direction: "forward", maxScrolls: 5, text: "Hidden action" },
    });
    expect(result.flow.steps[1]).toMatchObject({ click: { sel: expect.any(Array) } });
  }, 15000);

  test("replays gesture swipes when node scrolling is unsupported", async () => {
    const initial = flowScreen(
      [
        uiNode({ cls: "android.widget.ListView", scrollable: true, bounds: [0, 300, 1080, 1200] }, [
          uiNode({ cls: "android.widget.TextView", text: "Item 1", bounds: [0, 300, 1080, 400] }),
        ]),
      ],
      "h-swipe-start",
    );
    const revealed = flowScreen(
      [
        uiNode({ cls: "android.widget.ListView", scrollable: true, bounds: [0, 300, 1080, 1200] }, [
          uiNode({ cls: "android.widget.TextView", text: "Item 1", bounds: [0, 300, 1080, 400] }),
        ]),
        uiNode({
          cls: "android.widget.Button",
          text: "Hidden action",
          clickable: true,
          bounds: [0, 1000, 1080, 1100],
        }),
      ],
      "h-swipe-revealed",
    );
    const device: StubDevice = {
      tree: initial,
      clicks: [],
      scrolls: [],
      swipes: 0,
      keys: [],
      scrollUnsupported: true,
    };
    device.onSwipe = () => {
      if (device.tree.hash === "h-swipe-start") device.tree = revealed;
    };
    device.onClick = () => {
      device.tree = flowScreen([], "h-swipe-done");
    };
    const result = await runDo(stubClient(device), {
      goal: "click Hidden action",
      maxScroll: 3,
      maxRecover: 0,
      timeoutMs: 4000,
    });
    expect(result.ok).toBe(true);
    expect(result.flow.steps[0]).toMatchObject({ swipe: { ms: 300 } });
    expect(result.flow.steps[0]).not.toHaveProperty("scrollUntil");
    expect(JSON.stringify(result.flow.steps)).not.toContain("scrollUntil");
  }, 15000);

  test("avoids a replay predicate that already exists on the initial tree", async () => {
    const decoy = (): UiNode =>
      uiNode({ cls: "android.widget.TextView", text: "Hidden target", bounds: [0, 500, 1080, 600] });
    const initial = flowScreen(
      [
        uiNode({ cls: "android.widget.ListView", scrollable: true, bounds: [0, 300, 1080, 1200] }, [
          decoy(),
          uiNode({ cls: "android.widget.TextView", text: "Item 1", bounds: [0, 300, 1080, 400] }),
        ]),
      ],
      "h-collision-start",
    );
    const revealed = flowScreen(
      [
        uiNode({ cls: "android.widget.ListView", scrollable: true, bounds: [0, 300, 1080, 1200] }, [
          decoy(),
          uiNode({
            cls: "android.widget.Button",
            text: "Hidden target",
            desc: "target-desc",
            clickable: true,
            bounds: [0, 1000, 1080, 1100],
          }),
        ]),
      ],
      "h-collision-revealed",
    );
    const device: StubDevice = { tree: initial, clicks: [], scrolls: [], swipes: 0, keys: [] };
    device.onScroll = () => {
      if (device.tree.hash !== "h-collision-start") return false;
      device.tree = revealed;
      return true;
    };
    device.onClick = () => {
      device.tree = flowScreen([], "h-collision-done");
    };
    const result = await runDo(stubClient(device), {
      goal: "click target-desc",
      maxScroll: 3,
      maxRecover: 0,
      timeoutMs: 4000,
    });
    expect(result.ok).toBe(true);
    const scrollStep = result.flow.steps[0] as { scrollUntil: Record<string, unknown> };
    expect(scrollStep.scrollUntil.text).toBeUndefined();
    expect(scrollStep.scrollUntil.desc).toBe("target-desc");
  }, 15000);

  test("an aborted graph detour does not leak partially recorded clicks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "axui-graph-abort-"));
    const tabBtn = uiNode({
      cls: "android.widget.Button",
      id: "com.example.app:id/tab_settings",
      gid: "gid-tab-settings",
      text: "SettingsTab",
      clickable: true,
      bounds: [500, 100, 900, 200],
    });
    const exportBtn = uiNode({
      cls: "android.widget.Button",
      id: "com.example.app:id/btn_export",
      gid: "gid-btn-export",
      text: "ExportData",
      clickable: true,
      bounds: [100, 500, 500, 620],
    });
    const reportBtn = uiNode({
      cls: "android.widget.Button",
      id: "com.example.app:id/btn_report",
      gid: "gid-btn-report",
      text: "ReportData",
      clickable: true,
      bounds: [100, 700, 500, 820],
    });
    const homeTree = flowScreen([tabBtn], "h-abort-home");
    const settingsTree = flowScreen([exportBtn], "h-abort-settings");
    const exportedTree = flowScreen([reportBtn], "h-abort-exported");
    const device: StubDevice = { tree: homeTree, clicks: [], scrolls: [], swipes: 0, keys: [] };
    let detour = false;
    device.onClick = (key) => {
      if (!detour) {
        if (device.tree.hash === "h-abort-home" && key === tabBtn.key) device.tree = settingsTree;
        else if (device.tree.hash === "h-abort-settings" && key === exportBtn.key) device.tree = exportedTree;
        return;
      }
      // Detour: the first hop works, the second changes nothing and aborts it.
      if (device.tree.hash === "h-abort-home" && key === tabBtn.key) device.tree = settingsTree;
    };
    const client = stubClient(device);
    try {
      const seedHome = await runDo(client, {
        goal: "click SettingsTab",
        graphDir: dir,
        persistLabels: true,
        maxScroll: 0,
        maxRecover: 0,
      });
      expect(seedHome.ok).toBe(true);
      const seedSettings = await runDo(client, {
        goal: "click ExportData",
        graphDir: dir,
        persistLabels: true,
        maxScroll: 0,
        maxRecover: 0,
      });
      expect(seedSettings.ok).toBe(true);

      detour = true;
      device.tree = homeTree;
      device.clicks.length = 0;
      const result = await runDo(client, {
        goal: "click ReportData",
        graphDir: dir,
        persistLabels: true,
        maxScroll: 0,
        maxRecover: 0,
        timeoutMs: 4000,
      });
      expect(result.ok).toBe(false);
      expect(device.clicks).toContain(tabBtn.key);
      expect(JSON.stringify(result.flow.steps)).not.toContain("SettingsTab");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);

  test("replays ordered swipes when the scroll direction flips", async () => {
    const initial = flowScreen(
      [
        uiNode({ cls: "android.widget.ListView", scrollable: true, bounds: [0, 300, 1080, 1200] }, [
          uiNode({ cls: "android.widget.TextView", text: "Item 1", bounds: [0, 300, 1080, 400] }),
        ]),
      ],
      "h-flip-start",
    );
    const mid = flowScreen(
      [
        uiNode({ cls: "android.widget.ListView", scrollable: true, bounds: [0, 300, 1080, 1200] }, [
          uiNode({ cls: "android.widget.TextView", text: "Item 1", bounds: [0, 300, 1080, 400] }),
          uiNode({ cls: "android.widget.TextView", text: "Item 2", bounds: [0, 500, 1080, 600] }),
        ]),
      ],
      "h-flip-mid",
    );
    const revealed = flowScreen(
      [
        uiNode({ cls: "android.widget.ListView", scrollable: true, bounds: [0, 300, 1080, 1200] }, [
          uiNode({ cls: "android.widget.TextView", text: "Item 1", bounds: [0, 300, 1080, 400] }),
          uiNode({ cls: "android.widget.TextView", text: "Item 2", bounds: [0, 500, 1080, 600] }),
        ]),
        uiNode({
          cls: "android.widget.Button",
          text: "Hidden action",
          clickable: true,
          bounds: [0, 1000, 1080, 1100],
        }),
      ],
      "h-flip-revealed",
    );
    const device: StubDevice = { tree: initial, clicks: [], scrolls: [], swipes: 0, keys: [] };
    device.onScroll = (_key, scrollDirection) => {
      if (scrollDirection === "forward" && device.tree.hash === "h-flip-start") {
        device.tree = mid;
        return true;
      }
      if (scrollDirection === "backward" && device.tree.hash === "h-flip-mid") {
        device.tree = revealed;
        return true;
      }
      return false;
    };
    device.onClick = () => {
      device.tree = flowScreen([], "h-flip-done");
    };
    const result = await runDo(stubClient(device), {
      goal: "click Hidden action",
      maxScroll: 5,
      maxRecover: 0,
      timeoutMs: 4000,
    });
    expect(result.ok).toBe(true);
    expect(result.flow.steps[0]).toMatchObject({ swipe: { ms: 300 } });
    expect(result.flow.steps[1]).toMatchObject({ swipe: { ms: 300 } });
    expect(JSON.stringify(result.flow.steps)).not.toContain("scrollUntil");
  }, 15000);

  test("retry and explore paths prepend concrete swipes, never scrollUntil", async () => {
    const tabs = (): UiNode[] => [
      uiNode({
        cls: "android.widget.Button",
        text: "Home",
        clickable: true,
        selected: true,
        bounds: [0, 100, 540, 180],
      }),
      uiNode({
        cls: "android.widget.Button",
        text: "Settings",
        clickable: true,
        selected: false,
        bounds: [540, 100, 1080, 180],
      }),
    ];
    const list = (): UiNode =>
      uiNode({ cls: "android.widget.ListView", scrollable: true, bounds: [0, 300, 1080, 1000] }, [
        uiNode({ cls: "android.widget.TextView", text: "Item 1", bounds: [0, 300, 1080, 400] }),
      ]);
    const initial = flowScreen([...tabs(), list()], "h-explore-retry-start");
    const second = flowScreen([...tabs(), list()], "h-explore-retry-second");
    const exported = flowScreen(
      [
        ...tabs(),
        uiNode({
          cls: "android.widget.Button",
          text: "Export",
          clickable: true,
          bounds: [100, 500, 500, 600],
        }),
      ],
      "h-explore-retry-exported",
    );
    const device: StubDevice = { tree: initial, clicks: [], scrolls: [], swipes: 0, keys: [] };
    device.onScroll = () => {
      if (device.tree.hash !== "h-explore-retry-start") return false;
      device.tree = second;
      return true;
    };
    device.onClick = (key) => {
      const label = findByKey(device.tree.root, key)?.text;
      if (device.tree.hash === "h-explore-retry-second" && label === "Settings") device.tree = exported;
      else if (device.tree.hash === "h-explore-retry-exported" && label === "Export") {
        device.tree = flowScreen([], "h-explore-retry-done");
      }
    };
    const result = await runDo(stubClient(device), {
      goal: "click Export",
      maxScroll: 1,
      maxRecover: 0,
      timeoutMs: 4000,
    });
    expect(result.ok).toBe(true);
    expect(result.flow.steps[0]).toMatchObject({ swipe: { ms: 300 } });
    expect(JSON.stringify(result.flow.steps)).not.toContain("scrollUntil");
    expect(JSON.stringify(result.flow.steps)).toContain("Settings");
  }, 15000);

  test("within a non-scrollable wrapper resolves container to the inner scrollable", async () => {
    const initial = flowScreen(
      [
        uiNode({ cls: "android.widget.LinearLayout", id: "panel", bounds: [0, 300, 1080, 1200] }, [
          uiNode({ cls: "android.widget.ListView", id: "inner-list", scrollable: true, bounds: [0, 300, 1080, 1200] }, [
            uiNode({ cls: "android.widget.TextView", text: "Item 1", bounds: [0, 300, 1080, 400] }),
          ]),
        ]),
      ],
      "h-wrap-start",
    );
    const revealed = flowScreen(
      [
        uiNode({ cls: "android.widget.LinearLayout", id: "panel", bounds: [0, 300, 1080, 1200] }, [
          uiNode({ cls: "android.widget.ListView", id: "inner-list", scrollable: true, bounds: [0, 300, 1080, 1200] }, [
            uiNode({ cls: "android.widget.TextView", text: "Item 1", bounds: [0, 300, 1080, 400] }),
            uiNode({
              cls: "android.widget.Button",
              text: "Hidden action",
              clickable: true,
              bounds: [0, 1100, 1080, 1180],
            }),
          ]),
        ]),
      ],
      "h-wrap-revealed",
    );
    const device: StubDevice = { tree: initial, clicks: [], scrolls: [], swipes: 0, keys: [] };
    device.onScroll = (key) => {
      if (findByKey(device.tree.root, key)?.id === "inner-list" && device.tree.hash === "h-wrap-start") {
        device.tree = revealed;
        return true;
      }
      return false;
    };
    device.onClick = () => {
      device.tree = flowScreen([], "h-wrap-done");
    };
    const result = await runDo(stubClient(device), {
      goal: "click Hidden action",
      within: [{ id: "panel" }],
      maxScroll: 3,
      maxRecover: 0,
      timeoutMs: 4000,
    });
    expect(result.ok).toBe(true);
    const scrollStep = result.flow.steps[0] as { scrollUntil?: Record<string, unknown> };
    expect(scrollStep.scrollUntil?.container).toEqual([{ id: "inner-list" }]);
  }, 15000);

  test("opening a drawer with two scrollables attaches the scrolled list container", async () => {
    const opener = uiNode({
      cls: "android.widget.Button",
      desc: "More options",
      clickable: true,
      bounds: [900, 50, 1050, 150],
    });
    const initial = flowScreen([opener], "h-drawer-list-start");
    const drawer = flowScreen(
      [
        uiNode({ cls: "android.widget.ListView", id: "drawer-list-a", scrollable: true, bounds: [0, 300, 1080, 900] }, [
          uiNode({ cls: "android.widget.TextView", text: "Menu item", bounds: [0, 300, 1080, 400] }),
        ]),
        uiNode({ cls: "android.widget.ListView", id: "drawer-list-b", scrollable: true, bounds: [0, 900, 1080, 2100] }, [
          uiNode({ cls: "android.widget.TextView", text: "Drawer item", bounds: [0, 900, 1080, 1000] }),
        ]),
      ],
      "h-drawer-list-open",
    );
    const revealed = flowScreen(
      [
        uiNode({ cls: "android.widget.ListView", id: "drawer-list-a", scrollable: true, bounds: [0, 300, 1080, 900] }, [
          uiNode({ cls: "android.widget.TextView", text: "Menu item", bounds: [0, 300, 1080, 400] }),
        ]),
        uiNode({ cls: "android.widget.ListView", id: "drawer-list-b", scrollable: true, bounds: [0, 900, 1080, 2100] }, [
          uiNode({ cls: "android.widget.TextView", text: "Drawer item", bounds: [0, 900, 1080, 1000] }),
          uiNode({
            cls: "android.widget.Button",
            text: "Hidden action",
            clickable: true,
            bounds: [0, 1900, 1080, 2000],
          }),
        ]),
      ],
      "h-drawer-list-revealed",
    );
    const device: StubDevice = { tree: initial, clicks: [], scrolls: [], swipes: 0, keys: [] };
    device.onClick = (key) => {
      const node = findByKey(device.tree.root, key);
      if (node?.desc === "More options" && device.tree.hash === "h-drawer-list-start") {
        device.tree = drawer;
      } else if (node?.text === "Hidden action" && device.tree.hash === "h-drawer-list-revealed") {
        device.tree = flowScreen([], "h-drawer-list-done");
      }
    };
    device.onScroll = (key) => {
      if (findByKey(device.tree.root, key)?.id === "drawer-list-b" && device.tree.hash === "h-drawer-list-open") {
        device.tree = revealed;
        return true;
      }
      return false;
    };
    const result = await runDo(stubClient(device), {
      goal: "click Hidden action",
      maxScroll: 3,
      maxRecover: 0,
      timeoutMs: 4000,
    });
    expect(result.ok).toBe(true);
    expect(result.flow.steps[0]).toMatchObject({ click: { sel: [{ desc: "More options" }] } });
    const scrollStep = result.flow.steps[1] as { scrollUntil?: Record<string, unknown> };
    expect(scrollStep.scrollUntil?.container).toEqual([{ id: "drawer-list-b" }]);
  }, 15000);

  test("attaches container for the first preferred but non-first pre-order scrollable", async () => {
    const initial = flowScreen(
      [
        uiNode({ cls: "android.widget.ListView", id: "list-a", scrollable: true, bounds: [0, 0, 1080, 300] }, [
          uiNode({ cls: "android.widget.TextView", text: "A item", bounds: [0, 0, 1080, 100] }),
        ]),
        uiNode({ cls: "android.widget.ListView", id: "list-b", scrollable: true, bounds: [0, 400, 1080, 1800] }, [
          uiNode({ cls: "android.widget.TextView", text: "B item", bounds: [0, 400, 1080, 500] }),
        ]),
      ],
      "h-second-start",
    );
    const revealed = flowScreen(
      [
        uiNode({ cls: "android.widget.ListView", id: "list-a", scrollable: true, bounds: [0, 0, 1080, 300] }, [
          uiNode({ cls: "android.widget.TextView", text: "A item", bounds: [0, 0, 1080, 100] }),
        ]),
        uiNode({ cls: "android.widget.ListView", id: "list-b", scrollable: true, bounds: [0, 400, 1080, 1800] }, [
          uiNode({ cls: "android.widget.TextView", text: "B item", bounds: [0, 400, 1080, 500] }),
          uiNode({
            cls: "android.widget.Button",
            text: "Hidden action",
            clickable: true,
            bounds: [0, 1600, 1080, 1700],
          }),
        ]),
      ],
      "h-second-revealed",
    );
    const device: StubDevice = { tree: initial, clicks: [], scrolls: [], swipes: 0, keys: [] };
    device.onScroll = (key) => {
      if (findByKey(device.tree.root, key)?.id === "list-b" && device.tree.hash === "h-second-start") {
        device.tree = revealed;
        return true;
      }
      return false;
    };
    device.onClick = () => {
      device.tree = flowScreen([], "h-second-done");
    };
    const result = await runDo(stubClient(device), {
      goal: "click Hidden action",
      maxScroll: 3,
      maxRecover: 0,
      timeoutMs: 4000,
    });
    expect(result.ok).toBe(true);
    const scrollStep = result.flow.steps[0] as { scrollUntil?: Record<string, unknown> };
    expect(scrollStep.scrollUntil?.container).toEqual([{ id: "list-b" }]);
  }, 15000);

  test("more than 25 node scrolls fall back to concrete swipes", async () => {
    let scrollCount = 0;
    const treeAt = (count: number): TreeInfo => {
      const target =
        count >= 26
          ? [
              uiNode({
                cls: "android.widget.Button",
                text: "Hidden action",
                clickable: true,
                bounds: [0, 1000, 1080, 1100],
              }),
            ]
          : [];
      return flowScreen(
        [
          uiNode({ cls: "android.widget.ListView", scrollable: true, bounds: [0, 300, 1080, 1200] }, [
            uiNode({ cls: "android.widget.TextView", text: "Item 1", bounds: [0, 300, 1080, 400] }),
            ...target,
          ]),
        ],
        `h-long-${count}`,
      );
    };
    const device: StubDevice = { tree: treeAt(0), clicks: [], scrolls: [], swipes: 0, keys: [] };
    device.onScroll = () => {
      scrollCount++;
      device.tree = treeAt(scrollCount);
      return true;
    };
    device.onClick = () => {
      device.tree = flowScreen([], "h-long-done");
    };
    const result = await runDo(stubClient(device), {
      goal: "click Hidden action",
      maxScroll: 30,
      maxActions: 100,
      maxRecover: 0,
      timeoutMs: 4000,
    });
    expect(result.ok).toBe(true);
    const swipes = result.flow.steps.filter((step) => (step as { swipe?: unknown }).swipe !== undefined);
    expect(swipes).toHaveLength(26);
    expect(JSON.stringify(result.flow.steps)).not.toContain("scrollUntil");
  }, 15000);

  test("attaches a within container selector for scoped scrolling", async () => {
    const initial = flowScreen(
      [
        uiNode({ cls: "android.widget.ListView", id: "list-main", scrollable: true, bounds: [0, 300, 1080, 2000] }, [
          uiNode({ cls: "android.widget.TextView", text: "Main item", bounds: [0, 300, 1080, 400] }),
        ]),
        uiNode({ cls: "android.widget.ListView", id: "list-side", scrollable: true, bounds: [0, 2000, 1080, 2200] }, [
          uiNode({ cls: "android.widget.TextView", text: "Side item", bounds: [0, 2000, 1080, 2050] }),
        ]),
      ],
      "h-container-start",
    );
    const revealed = flowScreen(
      [
        uiNode({ cls: "android.widget.ListView", id: "list-main", scrollable: true, bounds: [0, 300, 1080, 2000] }, [
          uiNode({ cls: "android.widget.TextView", text: "Main item", bounds: [0, 300, 1080, 400] }),
        ]),
        uiNode({ cls: "android.widget.ListView", id: "list-side", scrollable: true, bounds: [0, 2000, 1080, 2200] }, [
          uiNode({ cls: "android.widget.TextView", text: "Side item", bounds: [0, 2000, 1080, 2050] }),
          uiNode({
            cls: "android.widget.Button",
            text: "Hidden action",
            clickable: true,
            bounds: [0, 2060, 1080, 2140],
          }),
        ]),
      ],
      "h-container-revealed",
    );
    const device: StubDevice = { tree: initial, clicks: [], scrolls: [], swipes: 0, keys: [] };
    device.onScroll = (key) => {
      const node = findByKey(device.tree.root, key);
      if (node?.id === "list-side" && device.tree.hash === "h-container-start") {
        device.tree = revealed;
        return true;
      }
      return false;
    };
    device.onClick = () => {
      device.tree = flowScreen([], "h-container-done");
    };
    const result = await runDo(stubClient(device), {
      goal: "click Hidden action",
      within: [{ id: "list-side" }],
      maxScroll: 5,
      maxRecover: 0,
      timeoutMs: 4000,
    });
    expect(result.ok).toBe(true);
    const scrollStep = result.flow.steps[0] as { scrollUntil?: Record<string, unknown> };
    expect(scrollStep.scrollUntil?.container).toEqual([{ id: "list-side" }]);
  }, 15000);
});
