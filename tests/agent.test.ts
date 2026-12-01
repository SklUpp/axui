import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BridgeClient } from "../src/client.ts";
import { buildTree, byKey, createFakeState, PKG, SETTINGS, startFakeBridge, type FakeBridge } from "./fake-device.ts";
import { SCHEMA } from "../src/schema.ts";
import { buildScreen, renderScreen } from "../src/screen.ts";
import type { TreeInfo, UiNode } from "../src/types.ts";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const BASE_ENV = process.env as Record<string, string | undefined>;

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

function envFor(bridge: FakeBridge, token = bridge.token): Record<string, string | undefined> {
  return {
    ...BASE_ENV,
    AX_URL: bridge.url,
    AX_TOKEN: token,
    AX_CONFIG_DIR: mkdtempSync(join(tmpdir(), "axui-agent-")),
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

/** Parses stdout as exactly one JSON document (no extra lines). */
function jsonDoc(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) throw new Error(`not one JSON object: ${raw}`);
  return obj(JSON.parse(trimmed));
}

function findNode(node: unknown, field: "text" | "id" | "key", value: string): Record<string, unknown> | null {
  if (!node || typeof node !== "object") return null;
  const rec = node as Record<string, unknown>;
  if (rec[field] === value) return rec;
  const children = Array.isArray(rec.children) ? rec.children : [];
  for (const child of children) {
    const found = findNode(child, field, value);
    if (found) return found;
  }
  return null;
}

async function runCli(
  args: string[],
  env: Record<string, string | undefined>,
  stdin?: string,
): Promise<CliResult> {
  const proc = Bun.spawn([process.execPath, CLI, ...args], {
    env,
    stdin: stdin === undefined ? undefined : new TextEncoder().encode(stdin),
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

function makeNode(partial: Partial<UiNode> & { cls: string }): UiNode {
  return {
    key: "",
    idx: 0,
    depth: 0,
    sid: "",
    cls: partial.cls,
    id: "",
    text: "",
    desc: "",
    pkg: PKG,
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
    focused: false,
    ...partial,
  };
}

async function bridge(opts: { malformedClick?: boolean; version?: string; legacyOps?: boolean } = {}): Promise<FakeBridge> {
  const fake = startFakeBridge(opts);
  bridges.push(fake);
  // The fake bridge binds a real loopback socket; only the OS can report when
  // it accepts connections, so poll instead of faking the clock.
  const deadline = Date.now() + 2000;
  for (;;) {
    try {
      const res = await fetch(fake.url + "/health", { headers: { "x-ax-token": fake.token } });
      if (res.ok) return fake;
    } catch {
      // server has not bound its socket yet
    }
    if (Date.now() >= deadline) throw new Error(`fake bridge at ${fake.url} did not start`);
    await Bun.sleep(10);
  }
}

afterEach(() => {
  for (const fake of bridges.splice(0)) fake.stop();
});

describe("screen map", () => {
  test("filters to interactive nodes with descendant labels", () => {
    const tree = buildTree(createFakeState());
    const screen = buildScreen(tree);
    expect(screen.pkg).toBe(PKG);
    expect(screen.truncated).toBe(false);
    expect(screen.nodes.map((node) => node.key)).toEqual(["0.1", "0.2", "0.3", "0.4"]);
    const login = screen.nodes.find((node) => node.key === "0.3");
    expect(login?.clickable).toBe(true);
    expect(login?.label).toBe("Login");
    const username = screen.nodes.find((node) => node.key === "0.1");
    expect(username?.editable).toBe(true);
    expect(username?.label).toBe("");
    const list = screen.nodes.find((node) => node.key === "0.4");
    expect(list?.scrollable).toBe(true);
    expect(list?.label).toBe("Item 1");
  });

  test("all includes every node and max truncates", () => {
    const tree = buildTree(createFakeState());
    const all = buildScreen(tree, { all: true });
    expect(all.nodes).toHaveLength(10);
    expect(all.total).toBe(10);
    const capped = buildScreen(tree, { max: 2 });
    expect(capped.nodes).toHaveLength(2);
    expect(capped.total).toBe(4);
    expect(capped.truncated).toBe(true);
    const exact = buildScreen(tree, { max: 4 });
    expect(exact.nodes).toHaveLength(4);
    expect(exact.truncated).toBe(false);
  });

  test("keeps longClickable-only nodes and renders the flag", () => {
    const root = makeNode({ key: "0", cls: "android.widget.FrameLayout" });
    const item = makeNode({ key: "0.0", cls: "android.widget.TextView", longClickable: true });
    root.children = [item];
    const tree: TreeInfo = {
      pkg: PKG,
      activity: `${PKG}/.Main`,
      screen: { width: 1080, height: 2400 },
      rotation: 0,
      ts: 1,
      hash: "",
      root,
    };
    const screen = buildScreen(tree);
    expect(screen.nodes.map((node) => node.key)).toEqual(["0.0"]);
    expect(screen.nodes[0]?.longClickable).toBe(true);
    expect(renderScreen(screen)).toContain("longClickable");
  });

  test("screen command renders human text on stderr and pure JSON on stdout", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const human = await runCli(["screen"], env);
    expect(human.code).toBe(0);
    expect(human.stdout).toBe("");
    expect(human.stderr).toContain("Login");
    expect(human.stderr).toContain("android.widget.Button");

    const machine = await runCli(["screen", "--json"], env);
    expect(machine.code).toBe(0);
    expect(machine.stderr).toBe("");
    const screen = jsonDoc(machine.stdout);
    expect(screen.pkg).toBe(PKG);
    expect(list(screen.nodes)).toHaveLength(4);
    expect(screen.total).toBe(4);
    const machineNodes = list(screen.nodes).map(obj);
    expect(String(machineNodes[0]?.sid)).toHaveLength(12);
    expect(typeof machineNodes[0]?.focused).toBe("boolean");

    const tiny = await runCli(["screen", "--json", "--max", "1"], env);
    expect(tiny.code).toBe(0);
    const capped = jsonDoc(tiny.stdout);
    expect(capped.truncated).toBe(true);
    expect(list(capped.nodes)).toHaveLength(1);

    const brief = await runCli(["tree", "--brief", "--json"], env);
    expect(brief.code).toBe(0);
    const briefDoc = jsonDoc(brief.stdout);
    expect(briefDoc.pkg).toBe(PKG);
    expect(list(briefDoc.nodes).length).toBe(10);
    expect(briefDoc.total).toBe(10);
  });
});

describe("wait", () => {
  test("returns immediately when the selector is present", async () => {
    const fake = await bridge();
    const result = await runCli(["wait", "--json", "--text", "Login", "--timeout", "2000"], envFor(fake));
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const doc = jsonDoc(result.stdout);
    expect(doc.found).toBe(true);
    expect(typeof doc.ms).toBe("number");
    const node = obj(doc.node);
    expect(node.key).toBe("0.3");
    expect(node.label).toBe("Login");
  });

  test("times out with exit 4 and found:false", async () => {
    const fake = await bridge();
    const result = await runCli(
      ["wait", "--json", "--text", "Nope", "--timeout", "250", "--interval", "50"],
      envFor(fake),
    );
    expect(result.code).toBe(4);
    const doc = jsonDoc(result.stdout);
    expect(doc.found).toBe(false);
    expect(typeof doc.ms).toBe("number");
  });

  test("--gone succeeds once the node disappears", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const typed = await runCli(["type", "#username", "--text", "bob"], env);
    expect(typed.code).toBe(0);
    const clicked = await runCli(["click", "--text", "Login"], env);
    expect(clicked.code).toBe(0);
    const gone = await runCli(["wait", "--json", "--text", "Login", "--gone", "--timeout", "2000"], env);
    expect(gone.code).toBe(0);
    const doc = jsonDoc(gone.stdout);
    expect(doc.found).toBe(true);
    expect(doc.node).toBeUndefined();
  });
});

describe("schema", () => {
  test("lists exactly the dispatched commands with accurate flags", async () => {
    const fake = await bridge();
    const result = await runCli(["schema"], envFor(fake));
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const doc = jsonDoc(result.stdout);
    expect(doc.name).toBe("ax");
    expect(doc.version).toBe("0.1.0");
    const commands = list(doc.commands).map(obj);
    const names = commands.map((command) => String(command.name));
    expect(names).toHaveLength(34);
    expect(new Set(names).size).toBe(34);
    expect([...names].sort()).toEqual(
      [
        "act",
        "apps",
        "batch",
        "click",
        "clipboard",
        "analyze",
        "do",
        "current",
        "doctor",
        "find",
        "flow",
        "gesture",
        "idle",
        "init",
        "key",
        "launch",
        "lock",
        "mcp",
        "off",
        "pair",
        "record",
        "run",
        "scaffold",
        "schema",
        "screen",
        "shell",
        "shot",
        "status",
        "swipe",
        "tree",
        "type",
        "wait",
        "watch",
        "windows",
      ].sort(),
    );

    const keyCommand = commands.find((command) => command.name === "key");
    const keyFlags = list(keyCommand?.flags).map(obj);
    expect(keyFlags.map((flag) => flag.name)).toEqual(["json"]);

    const typeCommand = commands.find((command) => command.name === "type");
    const typeFlags = list(typeCommand?.flags).map(obj);
    const textFlags = typeFlags.filter((flag) => flag.name === "text");
    expect(textFlags).toHaveLength(1);
    expect(textFlags[0]?.required).toBe(true);

    const treeCommand = commands.find((command) => command.name === "tree");
    expect(list(treeCommand?.flags).map(obj).some((flag) => flag.name === "tree")).toBe(false);
    const staleFlag = await runCli(["tree", "--tree"], envFor(fake));
    expect(staleFlag.code).toBe(2);
    expect(staleFlag.stderr).toContain("unknown flag --tree");

    for (const command of SCHEMA.commands) {
      expect(command.usage.startsWith("ax ")).toBe(true);
      expect(command.summary.length).toBeGreaterThan(0);
    }
  });

  test("key accepts a positional name and rejects --name", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const ok = await runCli(["key", "back", "--json"], env);
    expect(ok.code).toBe(0);
    expect(ok.stderr).toBe("");
    expect(jsonDoc(ok.stdout)).toEqual({ ok: true, action: "key", name: "back" });

    const bad = await runCli(["key", "--name", "back"], env);
    expect(bad.code).toBe(2);
    expect(bad.stdout).toBe("");
    expect(bad.stderr).toContain("unknown flag --name");
  });
});

describe("JSON failures and empty results", () => {
  test("find --json with no match prints [] and exits 1", async () => {
    const fake = await bridge();
    const result = await runCli(["find", "--json", "--text", "nope"], envFor(fake));
    expect(result.code).toBe(1);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual([]);
  });

  test("click --json not_found emits a JSON error document", async () => {
    const fake = await bridge();
    const result = await runCli(["click", "--json", "--text", "Nope", "--timeout", "80"], envFor(fake));
    expect(result.code).toBe(1);
    const doc = jsonDoc(result.stdout);
    expect(doc.ok).toBe(false);
    expect(doc.code).toBe("not_found");
    expect(typeof doc.error).toBe("string");
    expect(result.stderr).toContain("not_found");
  });

  test("literal --json as --text value stays human", async () => {
    const fake = await bridge();
    const result = await runCli(["type", "--text", "--json"], envFor(fake));
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("not_found");
  });

  test("malformed click payload: human logs clicked, --json rejects", async () => {
    const fake = await bridge({ malformedClick: true });
    const env = envFor(fake);

    const human = await runCli(["click", "--text", "Login"], env);
    expect(human.code).toBe(0);
    expect(human.stdout).toBe("");
    expect(human.stderr.trim()).toBe("clicked");

    const machine = await runCli(["click", "--json", "--text", "Login"], env);
    expect(machine.code).toBe(1);
    const doc = jsonDoc(machine.stdout);
    expect(doc.ok).toBe(false);
    expect(doc.code).toBe("bad_response");
    expect(machine.stderr).toContain("bad_response");
  });

  test("type without a target reports the focused input", async () => {
    const fake = await bridge();
    fake.state.focusedKey = "0.1";
    const typed = await runCli(["type", "--text", "bob"], envFor(fake));
    expect(typed.code).toBe(0);
    expect(typed.stderr).toContain("typed into focused input");
    expect(fake.state.fields.username).toBe("bob");
  });

  test("type by selector reports the matched key", async () => {
    const fake = await bridge();
    const typed = await runCli(["type", "#username", "--text", "ann"], envFor(fake));
    expect(typed.code).toBe(0);
    expect(typed.stderr).toContain("typed into 0.1");
  });
});

describe("mutating commands --json", () => {
  test("click emits one JSON object", async () => {
    const fake = await bridge();
    const result = await runCli(["click", "--json", "--text", "Login"], envFor(fake));
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const doc = jsonDoc(result.stdout);
    expect(doc.ok).toBe(true);
    expect(doc.action).toBe("click");
    expect(doc.key).toBe("0.3");
    expect(doc.text).toBe("Login");
    expect(doc.bounds).toEqual([100, 760, 980, 880]);
    expect(doc.byCoord).toBe(false);
    expect(typeof doc.ms).toBe("number");
  });

  test("type emits key and text", async () => {
    const fake = await bridge();
    const result = await runCli(["type", "--json", "--key", "0.1", "--text", "bob"], envFor(fake));
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const doc = jsonDoc(result.stdout);
    expect(doc.ok).toBe(true);
    expect(doc.action).toBe("type");
    expect(doc.key).toBe("0.1");
    expect(doc.text).toBe("bob");
    expect(typeof doc.ms).toBe("number");
    expect(fake.state.fields.username).toBe("bob");
  });

  test("launch emits package and duration", async () => {
    const fake = await bridge();
    const result = await runCli(["launch", "--json", SETTINGS], envFor(fake));
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const doc = jsonDoc(result.stdout);
    expect(doc.ok).toBe(true);
    expect(doc.action).toBe("launch");
    expect(doc.pkg).toBe(SETTINGS);
    expect(typeof doc.ms).toBe("number");
  });

  test("swipe and key emit JSON without human noise", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const swiped = await runCli(["swipe", "10", "20", "30", "40", "--json"], env);
    expect(swiped.code).toBe(0);
    expect(swiped.stderr).toBe("");
    expect(jsonDoc(swiped.stdout)).toMatchObject({ ok: true, action: "swipe", x1: 10, y1: 20, x2: 30, y2: 40 });

    const pressed = await runCli(["key", "home", "--json"], env);
    expect(pressed.code).toBe(0);
    expect(pressed.stderr).toBe("");
    expect(jsonDoc(pressed.stdout)).toEqual({ ok: true, action: "key", name: "home" });
  });
});

describe("protocol v3 tree fields", () => {
  test("tree exposes hash and per-node sid/focused", async () => {
    const fake = await bridge();
    const result = await runCli(["tree", "--json"], envFor(fake));
    expect(result.code).toBe(0);
    const tree = jsonDoc(result.stdout);
    expect(typeof tree.hash).toBe("string");
    expect(String(tree.hash)).toHaveLength(16);
    const root = obj(tree.root);
    expect(typeof root.sid).toBe("string");
    expect(String(root.sid)).toHaveLength(12);
    expect(root.focused).toBe(false);
    const login = findNode(root, "text", "Login");
    expect(login).not.toBeNull();
    expect(String(login?.sid)).toHaveLength(12);
  });

  test("byKey uses original child idx when hidden siblings are pruned", () => {
    const root = makeNode({ key: "0", cls: "android.widget.FrameLayout" });
    const visible = makeNode({ key: "0.1", idx: 1, cls: "android.widget.TextView", text: "Visible" });
    root.children = [visible];
    expect(byKey(root, "0.1")?.text).toBe("Visible");
    expect(byKey(root, "0.0")).toBeNull();
  });

});

describe("idle", () => {
  test("reports a stable hash as one JSON document", async () => {
    const fake = await bridge();
    const result = await runCli(["idle", "--json", "--timeout", "1000", "--quiet", "100"], envFor(fake));
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const doc = jsonDoc(result.stdout);
    expect(doc.stable).toBe(true);
    expect(String(doc.hash)).toHaveLength(16);
    expect(doc.waitedMs).toBe(100);
  });

  test("unstable times out with exit 4 and human text on stderr", async () => {
    const fake = await bridge();
    fake.state.idleStable = false;
    const human = await runCli(["idle", "--timeout", "200", "--quiet", "50"], envFor(fake));
    expect(human.code).toBe(4);
    expect(human.stdout).toBe("");
    expect(human.stderr).toContain("unstable");

    const machine = await runCli(["idle", "--json", "--timeout", "200", "--quiet", "50"], envFor(fake));
    expect(machine.code).toBe(4);
    expect(jsonDoc(machine.stdout).stable).toBe(false);
  });
});

describe("act", () => {
  test("click by selector resolves to a keyed action and verifies text", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    await runCli(["type", "#username", "--text", "bob"], env);
    const result = await runCli(
      ["act", "--text", "Login", "--click", "--json", "--verify-text", "Welcome, bob"],
      env,
    );
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const doc = jsonDoc(result.stdout);
    expect(doc.ok).toBe(true);
    expect(doc.action).toBe("click");
    expect(doc.key).toBe("0.3");
    expect(String(doc.sid)).toHaveLength(12);
    expect(doc.verified).toBe(true);
    expect(doc.deduped).toBe(false);
    expect(obj(doc.acted).text).toBe("Login");
    expect(obj(doc.observed).pkg).toBe(PKG);
  });

  test("click by sid acts on the stable node id", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    await runCli(["type", "#username", "--text", "ann"], env);
    const tree = jsonDoc((await runCli(["tree", "--json"], env)).stdout);
    const login = findNode(tree.root, "text", "Login");
    const sid = String(login?.sid ?? "");
    expect(sid).toHaveLength(12);

    const result = await runCli(["act", "--sid", sid, "--click", "--json", "--verify-text", "Welcome, ann"], env);
    expect(result.code).toBe(0);
    const doc = jsonDoc(result.stdout);
    expect(doc.verified).toBe(true);
    expect(obj(doc.acted).sid).toBe(sid);
    expect(JSON.stringify(jsonDoc((await runCli(["tree", "--json"], env)).stdout)).includes("Welcome")).toBe(true);
  });

  test("check toggles state and is idempotent when already checked", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    await runCli(["launch", SETTINGS], env);
    const tree = jsonDoc((await runCli(["tree", "--json"], env)).stdout);
    const toggle = findNode(tree.root, "id", "wifi-switch");
    const sid = String(toggle?.sid ?? "");
    expect(sid).toHaveLength(12);

    const on = await runCli(["act", "--sid", sid, "--check", "--json"], env);
    expect(on.code).toBe(0);
    expect(jsonDoc(on.stdout).verified).toBe(true);
    expect(fake.state.checks["wifi-switch"]).toBe(true);
    expect(fake.state.actionCount).toBe(1);

    const again = await runCli(["act", "--sid", sid, "--check", "--json"], env);
    expect(again.code).toBe(0);
    expect(fake.state.checks["wifi-switch"]).toBe(true);
    expect(fake.state.actionCount).toBe(1);

    const off = await runCli(["act", "--sid", sid, "--uncheck", "--json"], env);
    expect(off.code).toBe(0);
    expect(fake.state.checks["wifi-switch"]).toBe(false);
    expect(fake.state.actionCount).toBe(2);
  });

  test("idempotency key replays the result without acting twice", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const first = await runCli(["act", "--key", "0.3", "--click", "--idem", "once", "--json"], env);
    expect(first.code).toBe(0);
    expect(jsonDoc(first.stdout).deduped).toBe(false);
    expect(fake.state.actionCount).toBe(1);

    const second = await runCli(["act", "--key", "0.3", "--click", "--idem", "once", "--json"], env);
    expect(second.code).toBe(0);
    expect(jsonDoc(second.stdout).deduped).toBe(true);
    expect(fake.state.actionCount).toBe(1);
  });

  test("unknown key keeps the JSON error document and exit 1", async () => {
    const fake = await bridge();
    const result = await runCli(["act", "--key", "9.9", "--click", "--json"], envFor(fake));
    expect(result.code).toBe(1);
    const doc = jsonDoc(result.stdout);
    expect(doc.ok).toBe(false);
    expect(doc.code).toBe("stale_key");
    expect(typeof doc.error).toBe("string");
    expect(result.stderr).toContain("stale_key");
  });

  test("bare --verify-gone proves the acted node left the tree", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    await runCli(["type", "#username", "--text", "bob"], env);
    const result = await runCli(["act", "--text", "Login", "--click", "--json", "--verify-gone"], env);
    expect(result.code).toBe(0);
    expect(jsonDoc(result.stdout).verified).toBe(true);
  });

  test("sid + bare --verify-gone checks node identity client-side", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    await runCli(["type", "#username", "--text", "bob"], env);
    const tree = jsonDoc((await runCli(["tree", "--json"], env)).stdout);
    const sid = String(findNode(tree.root, "text", "Login")?.sid ?? "");
    const result = await runCli(
      ["act", "--sid", sid, "--click", "--json", "--verify-gone", "--timeout", "500"],
      env,
    );
    expect(result.code).toBe(0);
    expect(jsonDoc(result.stdout).verified).toBe(true);
  });

  test("rejects multiple action flags with a usage error", async () => {
    const fake = await bridge();
    const result = await runCli(["act", "--key", "0.3", "--click", "--check"], envFor(fake));
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("exactly one action flag");
  });
});

describe("windows", () => {
  test("lists the active window as JSON and human text", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const human = await runCli(["windows"], env);
    expect(human.code).toBe(0);
    expect(human.stdout).toBe("");
    expect(human.stderr).toContain("application");

    const machine = await runCli(["windows", "--json"], env);
    expect(machine.code).toBe(0);
    expect(machine.stderr).toBe("");
    const doc = jsonDoc(machine.stdout);
    expect(doc.activeId).toBe(1);
    const windows = list(doc.windows).map(obj);
    expect(windows).toHaveLength(1);
    expect(windows[0]?.pkg).toBe(PKG);
    expect(windows[0]?.typeName).toBe("application");
    expect(windows[0]?.active).toBe(true);
  });
});

describe("protocol version gates", () => {
  test("doctor fails on a pre-v3 bridge and names the missing ops", async () => {
    const fake = await bridge({ version: "0.1.0" });
    const result = await runCli(["doctor"], envFor(fake));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("missing protocol v3 ops");
    expect(result.stderr).toContain("idle, act, windows");
  });

  test("lock against an old bridge names the 0.3.0 requirement", async () => {
    const fake = await bridge({ legacyOps: true });
    const result = await runCli(["lock", "on", "--json"], envFor(fake));
    expect(result.code).toBe(1);
    expect(jsonDoc(result.stdout).code).toBe("unsupported");
    expect(result.stderr).toContain("needs axbridge >= 0.3.0");
  });

  test("idle against a pre-v3 bridge reports unsupported", async () => {
    const fake = await bridge({ legacyOps: true });
    const result = await runCli(["idle", "--json", "--timeout", "500"], envFor(fake));
    expect(result.code).toBe(1);
    const doc = jsonDoc(result.stdout);
    expect(doc.ok).toBe(false);
    expect(doc.code).toBe("unsupported");
    expect(result.stderr).toContain("needs axbridge >= 0.2.0");
  });
});

describe("act edge cases", () => {
  test("bare --verify-gone does not swallow the next --scroll value", async () => {
    const fake = await bridge();
    const result = await runCli(
      ["act", "--key", "0.4", "--scroll", "--verify-gone", "forward", "--json", "--timeout", "100"],
      envFor(fake),
    );
    expect(result.code).toBe(5);
    const doc = jsonDoc(result.stdout);
    expect(doc.action).toBe("scroll");
    expect(doc.verified).toBe(false);
  });

  test("active window follows the launched package", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    await runCli(["launch", SETTINGS], env);
    const doc = jsonDoc((await runCli(["windows", "--json"], env)).stdout);
    expect(obj(list(doc.windows)[0]).pkg).toBe(SETTINGS);
  });
});

describe("act verify forms", () => {
  test("--verify-gone=<key> names the disappeared key", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    await runCli(["type", "#username", "--text", "bob"], env);
    const result = await runCli(
      ["act", "--text", "Login", "--click", "--json", "--verify-gone=0.3"],
      env,
    );
    expect(result.code).toBe(0);
    const doc = jsonDoc(result.stdout);
    expect(doc.verified).toBe(true);
    expect(obj(doc.acted).key).toBe("0.3");
  });

  test("sid + bare --verify-gone ANDs with a failing device verify-text", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    await runCli(["type", "#username", "--text", "bob"], env);
    const tree = jsonDoc((await runCli(["tree", "--json"], env)).stdout);
    const sid = String(findNode(tree.root, "text", "Login")?.sid ?? "");
    const result = await runCli(
      ["act", "--sid", sid, "--click", "--json", "--verify-gone", "--verify-text", "Nope", "--timeout", "100"],
      env,
    );
    expect(result.code).toBe(5);
    const doc = jsonDoc(result.stdout);
    expect(doc.ok).toBe(false);
    expect(doc.verified).toBe(false);
    expect(obj(doc.acted).text).toBe("Login");
  });
});

function countTree(value: unknown): number {
  if (!value || typeof value !== "object") return 0;
  const rec = value as Record<string, unknown>;
  let count = 1;
  const children = Array.isArray(rec.children) ? rec.children : [];
  for (const child of children) count += countTree(child);
  return count;
}

describe("tree efficiency", () => {
  test("--interactive prunes to actionable nodes but keeps the full-tree hash", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const full = jsonDoc((await runCli(["tree", "--json"], env)).stdout);
    const prunedResult = await runCli(["tree", "--json", "--interactive"], env);
    expect(prunedResult.code).toBe(0);
    const pruned = jsonDoc(prunedResult.stdout);
    expect(countTree(pruned.root)).toBeLessThan(countTree(full.root));
    expect(findNode(pruned.root, "text", "Login")).not.toBeNull();
    expect(pruned.hash).toBe(full.hash);
  });

  test("--since returns unchanged, then a sid delta after a change", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const first = jsonDoc((await runCli(["tree", "--json"], env)).stdout);
    const hash = String(first.hash);

    const unchanged = jsonDoc((await runCli(["tree", "--json", "--since", hash], env)).stdout);
    expect(unchanged.unchanged).toBe(true);
    expect(unchanged.hash).toBe(hash);

    await runCli(["type", "#username", "--text", "bob"], env);
    const changedResult = await runCli(["tree", "--json", "--since", hash], env);
    expect(changedResult.code).toBe(0);
    const changed = jsonDoc(changedResult.stdout);
    expect(changed.unchanged).toBeUndefined();
    expect(changed.hash).not.toBe(hash);
    const delta = obj(changed.delta);
    expect(delta.prevHash).toBe(hash);
    expect(list(delta.added).length).toBeGreaterThan(0);
    expect(list(delta.removed).length).toBeGreaterThan(0);

    const human = await runCli(["tree", "--since", hash], env);
    expect(human.stderr).toContain("delta since");
  });

  test("unknown --since returns the tree without a delta", async () => {
    const fake = await bridge();
    const result = await runCli(["tree", "--json", "--since", "deadbeefdeadbeef"], envFor(fake));
    expect(result.code).toBe(0);
    const doc = jsonDoc(result.stdout);
    expect(doc.delta).toBeUndefined();
    expect(typeof doc.root).toBe("object");
  });
});

describe("batch", () => {
  test("runs ordered steps in one JSON result", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    await runCli(["type", "#username", "--text", "bob"], env);
    const input = JSON.stringify({
      steps: [
        { op: "act", args: { key: "0.3", action: "click" } },
        { op: "idle", args: { timeoutMs: 500, quietMs: 50 } },
      ],
    });
    const result = await runCli(["batch", "--json", input], env);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const doc = jsonDoc(result.stdout);
    expect(doc.ok).toBe(true);
    const steps = list(doc.results).map(obj);
    expect(steps).toHaveLength(2);
    expect(steps[0]?.op).toBe("act");
    expect(steps[0]?.ok).toBe(true);
    expect(steps[1]?.op).toBe("idle");
  });

  test("stops on failure unless continueOnError is set", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const failing = [
      { op: "act", args: { key: "9.9", action: "click" } },
      { op: "idle", args: { timeoutMs: 100 } },
    ];
    const stopped = await runCli(["batch", "--json", JSON.stringify(failing)], env);
    expect(stopped.code).toBe(1);
    const stoppedDoc = jsonDoc(stopped.stdout);
    expect(stoppedDoc.ok).toBe(false);
    expect(list(stoppedDoc.results)).toHaveLength(1);

    const continued = await runCli(
      ["batch", "--json", JSON.stringify({ continueOnError: true, steps: failing })],
      env,
    );
    expect(continued.code).toBe(1);
    expect(list(jsonDoc(continued.stdout).results)).toHaveLength(2);
  });

  test("rejects nested batch and out-of-range step counts", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const nested = await runCli(["batch", "--json", JSON.stringify([{ op: "batch", args: { steps: [] } }])], env);
    expect(nested.code).toBe(1);
    const first = obj(list(jsonDoc(nested.stdout).results)[0]);
    expect(first.ok).toBe(false);
    expect(first.code).toBe("bad_request");

    const empty = await runCli(["batch", "--json", "[]"], env);
    expect(empty.code).toBe(2);
  });

  test("accepts steps from stdin with -", async () => {
    const fake = await bridge();
    const input = JSON.stringify([{ op: "idle", args: { timeoutMs: 200 } }]);
    const result = await runCli(["batch", "--json", "-"], envFor(fake), input);
    expect(result.code).toBe(0);
    expect(jsonDoc(result.stdout).ok).toBe(true);
  });
});

describe("AX_TRACE", () => {
  test("appends one JSONL line per device call and never breaks the call", async () => {
    const fake = await bridge();
    const dir = mkdtempSync(join(tmpdir(), "axui-trace-"));
    const tracePath = join(dir, "calls.jsonl");
    const previous = process.env.AX_TRACE;
    process.env.AX_TRACE = tracePath;
    try {
      const client = new BridgeClient({ url: fake.url, token: fake.token });
      await client.call("ping");
      await client.call("idle", { timeoutMs: 500, quietMs: 50 });
      const lines = readFileSync(tracePath, "utf8").trim().split("\n");
      expect(lines).toHaveLength(2);
      const first = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
      expect(first.op).toBe("ping");
      expect(first.ok).toBe(true);
      expect(typeof first.ts).toBe("number");
      expect(typeof first.ms).toBe("number");
      expect(typeof first.bytes).toBe("number");

      process.env.AX_TRACE = join(dir, "missing", "calls.jsonl");
      const result = await client.call("ping");
      expect(result.ok).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.AX_TRACE;
      else process.env.AX_TRACE = previous;
    }
  });
});
