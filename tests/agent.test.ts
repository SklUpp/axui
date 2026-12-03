import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BridgeClient } from "../src/client.ts";
import { buildTree, byKey, createFakeState, PKG, SETTINGS, startFakeBridge, type FakeBridge } from "./fake-device.ts";
import { SCHEMA, exitCodeFor } from "../src/schema.ts";
import { buildScreen, renderScreen } from "../src/screen.ts";
import type { TreeInfo, UiNode } from "../src/types.ts";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const PACKAGE_VERSION = (JSON.parse(readFileSync(join(import.meta.dir, "..", "package.json"), "utf8")) as { version: string }).version;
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
    gid: partial.gid ?? "",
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
      density: 1,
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
    const human = await runCli(["inspect"], env);
    expect(human.code).toBe(0);
    expect(human.stdout).toBe("");
    expect(human.stderr).toContain("Login");
    expect(human.stderr).toContain("android.widget.Button");

    const machine = await runCli(["inspect", "--json"], env);
    expect(machine.code).toBe(0);
    expect(machine.stderr).toBe("");
    const screen = jsonDoc(machine.stdout);
    expect(screen.pkg).toBe(PKG);
    expect(list(screen.nodes)).toHaveLength(4);
    expect(screen.total).toBe(4);
    const machineNodes = list(screen.nodes).map(obj);
    expect(String(machineNodes[0]?.sid)).toHaveLength(12);
    expect(typeof machineNodes[0]?.focused).toBe("boolean");

    const tiny = await runCli(["inspect", "--json", "--max", "1"], env);
    expect(tiny.code).toBe(0);
    const capped = jsonDoc(tiny.stdout);
    expect(capped.truncated).toBe(true);
    expect(list(capped.nodes)).toHaveLength(1);

    const brief = await runCli(["inspect", "--brief", "--json"], env);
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
    const result = await runCli(["act", "wait", "--json", "--text", "Login", "--timeout", "2000"], envFor(fake));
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
      ["act", "wait", "--json", "--text", "Nope", "--timeout", "250"],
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
    const typed = await runCli(["act", "type", "--id", "username", "--value", "bob"], env);
    expect(typed.code).toBe(0);
    const tree = jsonDoc((await runCli(["inspect", "--full", "--json"], env)).stdout);
    const loginKey = String(findNode(tree.root, "text", "Login")?.key ?? "");
    const clicked = await runCli(["act", "click", "--text", "Login"], env);
    expect(clicked.code).toBe(0);
    const gone = await runCli(["act", "wait", "--json", "--gone", loginKey, "--timeout", "2000"], env);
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
    expect(doc.version).toBe(PACKAGE_VERSION);
    const commands = list(doc.commands).map(obj);
    const names = commands.map((command) => String(command.name));
    expect(names).toHaveLength(23);
    expect(new Set(names).size).toBe(23);
    expect([...names].sort()).toEqual(
      [
        "act",
        "apk",
        "apps",
        "auto",
        "clipboard",
        "connect",
        "disable",
        "doctor",
        "flow",
        "graph",
        "help",
        "init",
        "inspect",
        "lock",
        "mcp",
        "open",
        "pair",
        "schema",
        "screenshot",
        "script",
        "shell",
        "status",
        "watch",
      ].sort(),
    );

    const inspectCommand = commands.find((command) => command.name === "inspect");
    const inspectFlags = list(inspectCommand?.flags).map(obj).map((flag) => String(flag.name));
    expect(inspectFlags).toContain("query");
    expect(inspectFlags).toContain("windows");
    expect(inspectFlags).toContain("wait-idle");
    expect(inspectFlags).toContain("full");
    expect(inspectFlags).not.toContain("tree");

    const actCommand = commands.find((command) => command.name === "act");
    const actFlags = list(actCommand?.flags).map(obj).map((flag) => String(flag.name));
    expect(actFlags).toContain("node");
    expect(actFlags).toContain("steps");
    expect(actFlags).not.toContain("click");
    const staleFlag = await runCli(["inspect", "--tree"], envFor(fake));
    expect(staleFlag.code).toBe(2);
    expect(staleFlag.stderr).toContain("unknown flag --tree");

    for (const command of SCHEMA.commands) {
      expect(command.usage.startsWith("ax ")).toBe(true);
      expect(command.summary.length).toBeGreaterThan(0);
    }
  });

  test("the shared failure mapping keeps abort at 1 and timeout at 4", () => {
    expect(exitCodeFor("aborted", "aborted by user")).toBe(1);
    expect(exitCodeFor("cancelled", "cancelled")).toBe(1);
    expect(exitCodeFor("canceled", "canceled")).toBe(1);
    expect(exitCodeFor("unreachable", "aborted by user")).toBe(1);
    expect(exitCodeFor("unreachable", "This operation was aborted")).toBe(4);
    expect(exitCodeFor("timeout", "command timed out")).toBe(4);
    expect(exitCodeFor("unreachable", "cannot reach axbridge")).toBe(3);
    expect(exitCodeFor("unauthorized", "bridge rejected the token")).toBe(3);
    expect(exitCodeFor("assertion", "verification failed")).toBe(5);
  });

  test("schema.errors matches the documented exit-code table", async () => {
    const fake = await bridge();
    const result = await runCli(["schema"], envFor(fake));
    expect(result.code).toBe(0);
    const doc = jsonDoc(result.stdout);
    const errors = obj(doc.errors);
    expect(Object.keys(errors).sort()).toEqual(
      [
        "aborted",
        "ambiguous",
        "assertion",
        "bad_request",
        "bad_response",
        "busy",
        "device_error",
        "internal",
        "locked",
        "no_bridge",
        "not_found",
        "scope_not_found",
        "stale_key",
        "timeout",
        "unauthorized",
        "unreachable",
        "unsupported",
        "usage",
      ],
    );
    const exits = {
      aborted: 1,
      ambiguous: 1,
      assertion: 5,
      bad_request: 1,
      bad_response: 1,
      busy: 1,
      device_error: 1,
      internal: 1,
      locked: 1,
      no_bridge: 3,
      not_found: 1,
      scope_not_found: 1,
      stale_key: 1,
      timeout: 4,
      unauthorized: 3,
      unreachable: 3,
      unsupported: 1,
      usage: 2,
    } as const;
    for (const [code, exitCode] of Object.entries(exits)) {
      expect(obj(errors[code]).exitCode).toBe(exitCode);
    }
    const docs = readFileSync(join(import.meta.dir, "..", "docs", "PROTOCOL.md"), "utf8");
    const documented = new Map<string, number>();
    let inTable = false;
    for (const line of docs.split("\n")) {
      const trimmed = line.trim();
      if (trimmed === "| Code | Exit | Meaning |") {
        inTable = true;
        continue;
      }
      if (!inTable) continue;
      if (!trimmed.startsWith("|")) break;
      const match = /^\| `([^`]+)` \| (\d+) \|/.exec(trimmed);
      if (match) documented.set(match[1], Number(match[2]));
    }
    expect(Object.fromEntries(documented)).toEqual(exits);
  });

  test("key accepts positional and --name forms", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const flag = await runCli(["act", "key", "--name", "back", "--json"], env);
    expect(flag.code).toBe(0);
    expect(flag.stderr).toBe("");
    expect(jsonDoc(flag.stdout)).toEqual({ ok: true, action: "key", name: "back" });

    const positional = await runCli(["act", "key", "back", "--json"], env);
    expect(positional.code).toBe(0);
    expect(jsonDoc(positional.stdout)).toEqual({ ok: true, action: "key", name: "back" });

    const extra = await runCli(["act", "key", "back", "home"], env);
    expect(extra.code).toBe(2);
    expect(extra.stderr).toContain("unexpected argument home");
  });

  test("scroll defaults to the first scrollable node without a target", async () => {
    const fake = await bridge();
    const result = await runCli(["act", "scroll", "--direction", "down", "--json"], envFor(fake));
    expect(result.code).toBe(0);
    expect(jsonDoc(result.stdout).action).toBe("scroll");
  });
});

describe("JSON failures and empty results", () => {
  test("inspect --query with no match reports an empty match set", async () => {
    const fake = await bridge();
    const result = await runCli(["inspect", "--query", "nope", "--json"], envFor(fake));
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(jsonDoc(result.stdout).matched).toBe(0);
    expect(list(jsonDoc(result.stdout).matches)).toEqual([]);
  });

  test("click --json not_found emits a JSON error document", async () => {
    const fake = await bridge();
    const result = await runCli(["act", "click", "--json", "--text", "Nope", "--timeout", "80"], envFor(fake));
    expect(result.code).toBe(1);
    const doc = jsonDoc(result.stdout);
    expect(doc.ok).toBe(false);
    expect(doc.code).toBe("not_found");
    expect(typeof doc.error).toBe("string");
    expect(result.stderr).toContain("not_found");
  });

  test("script --json returns one envelope with captured output", async () => {
    const fake = await bridge();
    const dir = mkdtempSync(join(tmpdir(), "axui-script-"));
    const file = join(dir, "main.js");
    writeFileSync(file, 'log("hello"); exit(2);');
    const result = await runCli(["script", file, "--json"], envFor(fake));
    expect(result.code).toBe(2);
    expect(jsonDoc(result.stdout)).toEqual({ ok: false, exitCode: 2, output: "hello\n" });
  });

  test("literal --json as --text value stays human", async () => {
    const fake = await bridge();
    const result = await runCli(["act", "type", "--value", "--json"], envFor(fake));
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("not_found");
  });

  test("type without a target reports the focused input", async () => {
    const fake = await bridge();
    fake.state.focusedKey = "0.1";
    const typed = await runCli(["act", "type", "--value", "bob"], envFor(fake));
    expect(typed.code).toBe(0);
    expect(typed.stderr).toContain("typed into focused input");
    expect(fake.state.fields.username).toBe("bob");
  });

  test("type by selector reports the matched key", async () => {
    const fake = await bridge();
    const typed = await runCli(["act", "type", "--id", "username", "--value", "ann"], envFor(fake));
    expect(typed.code).toBe(0);
    expect(typed.stderr).toContain("typed into 0.1");
  });
});

describe("mutating commands --json", () => {
  test("click emits one JSON object", async () => {
    const fake = await bridge();
    const result = await runCli(["act", "click", "--json", "--text", "Login"], envFor(fake));
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const doc = jsonDoc(result.stdout);
    expect(doc.ok).toBe(true);
    expect(doc.action).toBe("click");
    expect(doc.key).toBe("0.3");
    expect(doc.text).toBe("Login");
    expect(obj(doc.acted).bounds).toEqual([100, 760, 980, 880]);
    expect(obj(doc.acted).byCoord).toBe(false);
    expect(typeof doc.ms).toBe("number");
  });

  test("type emits key and text", async () => {
    const fake = await bridge();
    const result = await runCli(["act", "type", "--json", "--node", "0.1", "--value", "bob"], envFor(fake));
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
    const result = await runCli(["open", "--json", SETTINGS], envFor(fake));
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
    const swiped = await runCli(["act", "swipe", "--from", "10,20", "--to", "30,40", "--json"], env);
    expect(swiped.code).toBe(0);
    expect(swiped.stderr).toBe("");
    expect(jsonDoc(swiped.stdout)).toMatchObject({ ok: true, action: "swipe", x1: 10, y1: 20, x2: 30, y2: 40 });

    const pressed = await runCli(["act", "key", "--name", "home", "--json"], env);
    expect(pressed.code).toBe(0);
    expect(pressed.stderr).toBe("");
    expect(jsonDoc(pressed.stdout)).toEqual({ ok: true, action: "key", name: "home" });
  });
});

describe("protocol v3 tree fields", () => {
  test("tree exposes hash and per-node sid/focused", async () => {
    const fake = await bridge();
    const result = await runCli(["inspect", "--full", "--json"], envFor(fake));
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
    const result = await runCli(["inspect", "--wait-idle", "--json"], envFor(fake));
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const doc = jsonDoc(result.stdout);
    expect(doc.stable).toBe(true);
    expect(String(doc.hash)).toHaveLength(16);
    expect(doc.waitedMs).toBe(300);
  });

  test("unstable times out with exit 4 and human text on stderr", async () => {
    const fake = await bridge();
    fake.state.idleStable = false;
    const human = await runCli(["inspect", "--wait-idle"], envFor(fake));
    expect(human.code).toBe(4);
    expect(human.stdout).toBe("");
    expect(human.stderr).toContain("unstable");

    const machine = await runCli(["inspect", "--wait-idle", "--json"], envFor(fake));
    expect(machine.code).toBe(4);
    expect(jsonDoc(machine.stdout).stable).toBe(false);
  });
});

describe("act", () => {
  test("click by selector resolves to a keyed action and verifies text", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    await runCli(["act", "type", "--id", "username", "--value", "bob"], env);
    const result = await runCli(
      ["act", "click", "--text", "Login", "--json", "--appear", "Welcome, bob"],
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
    await runCli(["act", "type", "--id", "username", "--value", "ann"], env);
    const tree = jsonDoc((await runCli(["inspect", "--full", "--json"], env)).stdout);
    const login = findNode(tree.root, "text", "Login");
    const sid = String(login?.sid ?? "");
    expect(sid).toHaveLength(12);

    const result = await runCli(["act", "click", "--sid", sid, "--json", "--appear", "Welcome, ann"], env);
    expect(result.code).toBe(0);
    const doc = jsonDoc(result.stdout);
    expect(doc.verified).toBe(true);
    expect(obj(doc.acted).sid).toBe(sid);
    expect(JSON.stringify(jsonDoc((await runCli(["inspect", "--full", "--json"], env)).stdout)).includes("Welcome")).toBe(true);
  });

  test("check toggles state and is idempotent when already checked", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    await runCli(["open", SETTINGS], env);
    const tree = jsonDoc((await runCli(["inspect", "--full", "--json"], env)).stdout);
    const toggle = findNode(tree.root, "id", "wifi-switch");
    const sid = String(toggle?.sid ?? "");
    expect(sid).toHaveLength(12);

    const on = await runCli(["act", "check", "--sid", sid, "--json"], env);
    expect(on.code).toBe(0);
    expect(jsonDoc(on.stdout).verified).toBe(true);
    expect(fake.state.checks["wifi-switch"]).toBe(true);
    expect(fake.state.actionCount).toBe(1);

    const again = await runCli(["act", "check", "--sid", sid, "--json"], env);
    expect(again.code).toBe(0);
    expect(fake.state.checks["wifi-switch"]).toBe(true);
    expect(fake.state.actionCount).toBe(1);

    const off = await runCli(["act", "uncheck", "--sid", sid, "--json"], env);
    expect(off.code).toBe(0);
    expect(fake.state.checks["wifi-switch"]).toBe(false);
    expect(fake.state.actionCount).toBe(2);
  });

  test("idempotency key replays the result without acting twice", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const first = await runCli(["act", "click", "--node", "0.3", "--idem", "once", "--json"], env);
    expect(first.code).toBe(0);
    expect(jsonDoc(first.stdout).deduped).toBe(false);
    expect(fake.state.actionCount).toBe(1);

    const second = await runCli(["act", "click", "--node", "0.3", "--idem", "once", "--json"], env);
    expect(second.code).toBe(0);
    expect(jsonDoc(second.stdout).deduped).toBe(true);
    expect(fake.state.actionCount).toBe(1);
  });

  test("unknown key keeps the JSON error document and exit 1", async () => {
    const fake = await bridge();
    const result = await runCli(["act", "click", "--node", "9.9", "--json"], envFor(fake));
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
    await runCli(["act", "type", "--id", "username", "--value", "bob"], env);
    const result = await runCli(["act", "click", "--text", "Login", "--json", "--gone", "0.3"], env);
    expect(result.code).toBe(0);
    expect(jsonDoc(result.stdout).verified).toBe(true);
  });

  test("sid + bare --verify-gone checks node identity client-side", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    await runCli(["act", "type", "--id", "username", "--value", "bob"], env);
    const tree = jsonDoc((await runCli(["inspect", "--full", "--json"], env)).stdout);
    const sid = String(findNode(tree.root, "text", "Login")?.sid ?? "");
    const result = await runCli(
      ["act", "click", "--sid", sid, "--json", "--gone", "0.3", "--timeout", "500"],
      env,
    );
    expect(result.code).toBe(0);
    expect(jsonDoc(result.stdout).verified).toBe(true);
  });

  test("rejects multiple action flags with a usage error", async () => {
    const fake = await bridge();
    const result = await runCli(["act", "click", "--node", "0.3", "--check"], envFor(fake));
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("unknown flag --check");
  });
});

describe("windows", () => {
  test("lists the active window as JSON and human text", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const human = await runCli(["inspect", "--windows"], env);
    expect(human.code).toBe(0);
    expect(human.stdout).toBe("");
    expect(human.stderr).toContain("application");

    const machine = await runCli(["inspect", "--windows", "--json"], env);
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
    const result = await runCli(["inspect", "--wait-idle", "--json"], envFor(fake));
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
      ["act", "scroll", "--node", "0.4", "--direction", "down", "--gone", "0.3", "--json", "--timeout", "100"],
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
    await runCli(["open", SETTINGS], env);
    const doc = jsonDoc((await runCli(["inspect", "--windows", "--json"], env)).stdout);
    expect(obj(list(doc.windows)[0]).pkg).toBe(SETTINGS);
  });
});

describe("act verify forms", () => {
  test("--verify-gone=<key> names the disappeared key", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    await runCli(["act", "type", "--id", "username", "--value", "bob"], env);
    const result = await runCli(
      ["act", "click", "--text", "Login", "--json", "--gone", "0.3"],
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
    await runCli(["act", "type", "--id", "username", "--value", "bob"], env);
    const tree = jsonDoc((await runCli(["inspect", "--full", "--json"], env)).stdout);
    const sid = String(findNode(tree.root, "text", "Login")?.sid ?? "");
    const result = await runCli(
      ["act", "click", "--sid", sid, "--json", "--gone", "0.3", "--appear", "Nope", "--timeout", "100"],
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
    const full = jsonDoc((await runCli(["inspect", "--full", "--json"], env)).stdout);
    const prunedResult = await runCli(["inspect", "--full", "--json", "--interactive"], env);
    expect(prunedResult.code).toBe(0);
    const pruned = jsonDoc(prunedResult.stdout);
    expect(countTree(pruned.root)).toBeLessThan(countTree(full.root));
    expect(findNode(pruned.root, "text", "Login")).not.toBeNull();
    expect(pruned.hash).toBe(full.hash);
  });

  test("--since returns unchanged, then a sid delta after a change", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const first = jsonDoc((await runCli(["inspect", "--full", "--json"], env)).stdout);
    const hash = String(first.hash);

    const unchanged = jsonDoc((await runCli(["inspect", "--full", "--json", "--since", hash], env)).stdout);
    expect(unchanged.unchanged).toBe(true);
    expect(unchanged.hash).toBe(hash);

    await runCli(["act", "type", "--id", "username", "--value", "bob"], env);
    const changedResult = await runCli(["inspect", "--full", "--json", "--since", hash], env);
    expect(changedResult.code).toBe(0);
    const changed = jsonDoc(changedResult.stdout);
    expect(changed.unchanged).toBeUndefined();
    expect(changed.hash).not.toBe(hash);
    const delta = obj(changed.delta);
    expect(delta.prevHash).toBe(hash);
    expect(list(delta.added).length).toBeGreaterThan(0);
    expect(list(delta.removed).length).toBeGreaterThan(0);

    const human = await runCli(["inspect", "--full", "--since", hash], env);
    expect(human.stderr).toContain("delta since");
  });

  test("unknown --since returns the tree without a delta", async () => {
    const fake = await bridge();
    const result = await runCli(["inspect", "--full", "--json", "--since", "deadbeefdeadbeef"], envFor(fake));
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
    await runCli(["act", "type", "--id", "username", "--value", "bob"], env);
    const input = JSON.stringify({
      steps: [
        { op: "act", args: { key: "0.3", action: "click" } },
        { op: "idle", args: { timeoutMs: 500, quietMs: 50 } },
      ],
    });
    const result = await runCli(["act", "--json", "--steps", input], env);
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
    const stopped = await runCli(["act", "--json", "--steps", JSON.stringify(failing)], env);
    expect(stopped.code).toBe(1);
    const stoppedDoc = jsonDoc(stopped.stdout);
    expect(stoppedDoc.ok).toBe(false);
    expect(list(stoppedDoc.results)).toHaveLength(1);

    const continued = await runCli(
      ["act", "--json", "--steps", JSON.stringify({ continueOnError: true, steps: failing })],
      env,
    );
    expect(continued.code).toBe(1);
    expect(list(jsonDoc(continued.stdout).results)).toHaveLength(2);
  });

  test("rejects nested batch and out-of-range step counts", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const nested = await runCli(["act", "--json", "--steps", JSON.stringify([{ op: "batch", args: { steps: [] } }])], env);
    expect(nested.code).toBe(1);
    const first = obj(list(jsonDoc(nested.stdout).results)[0]);
    expect(first.ok).toBe(false);
    expect(first.code).toBe("bad_request");

    const empty = await runCli(["act", "--json", "--steps", "[]"], env);
    expect(empty.code).toBe(2);
  });

  test("runs wait steps locally between device groups", async () => {
    const fake = await bridge();
    const input = JSON.stringify([
      { action: "wait", params: { ms: 60 } },
      { op: "idle", args: { timeoutMs: 50 } },
    ]);
    const started = Date.now();
    const result = await runCli(["act", "--json", "--steps", input], envFor(fake));
    expect(result.code).toBe(0);
    expect(Date.now() - started).toBeGreaterThanOrEqual(50);
    expect(list(jsonDoc(result.stdout).results).map((step) => obj(step).op)).toEqual(["wait", "idle"]);
  });

  test("accepts action/params aliases for a step", async () => {
    const fake = await bridge();
    const input = JSON.stringify([{ action: "idle", params: { timeoutMs: 50 } }]);
    const result = await runCli(["act", "--json", "--steps", input], envFor(fake));
    expect(result.code).toBe(0);
    expect(obj(list(jsonDoc(result.stdout).results)[0]).op).toBe("idle");
  });

  test("accepts steps from stdin with -", async () => {
    const fake = await bridge();
    const input = JSON.stringify([{ op: "idle", args: { timeoutMs: 200 } }]);
    const result = await runCli(["act", "--json", "--steps", "-"], envFor(fake), input);
    expect(result.code).toBe(0);
    expect(jsonDoc(result.stdout).ok).toBe(true);
  });
});

describe("act verification failures", () => {
  function assertAssertionDoc(result: CliResult, action: string): void {
    expect(result.code).toBe(5);
    const doc = jsonDoc(result.stdout);
    expect(doc.ok).toBe(false);
    expect(doc.code).toBe("assertion");
    expect(doc.error).toBe("verification failed");
    expect(doc.verified).toBe(false);
    expect(doc.action).toBe(action);
  }

  test("type with a failing --appear exits 5 with one error document", async () => {
    const fake = await bridge();
    const result = await runCli(
      ["act", "type", "--id", "username", "--value", "bob", "--appear", "Nope", "--timeout", "100", "--json"],
      envFor(fake),
    );
    assertAssertionDoc(result, "type");
  });

  test("swipe with a failing --appear exits 5 with one error document", async () => {
    const fake = await bridge();
    const result = await runCli(
      ["act", "swipe", "--from", "10,20", "--to", "30,40", "--appear", "Nope", "--timeout", "100", "--json"],
      envFor(fake),
    );
    assertAssertionDoc(result, "swipe");
  });

  test("wait with a failing --appear exits 5 with one error document", async () => {
    const fake = await bridge();
    const result = await runCli(
      ["act", "wait", "--text", "Login", "--appear", "Nope", "--timeout", "100", "--json"],
      envFor(fake),
    );
    assertAssertionDoc(result, "wait");
  });

  test("click --at with a failing --appear exits 5 with one error document", async () => {
    const fake = await bridge();
    const result = await runCli(
      ["act", "click", "--at", "10,20", "--appear", "Nope", "--timeout", "100", "--json"],
      envFor(fake),
    );
    assertAssertionDoc(result, "click");
  });

  test("key with a failing --appear exits 5 with one error document", async () => {
    const fake = await bridge();
    const result = await runCli(
      ["act", "key", "--name", "back", "--appear", "Nope", "--timeout", "100", "--json"],
      envFor(fake),
    );
    assertAssertionDoc(result, "key");
  });

  test("gesture with a failing --appear exits 5 with one error document", async () => {
    const fake = await bridge();
    const result = await runCli(
      ["act", "gesture", "--path", "10,10;20,20", "--appear", "Nope", "--timeout", "100", "--json"],
      envFor(fake),
    );
    assertAssertionDoc(result, "gesture");
  });

  test("wait --gone with a failing --appear exits 5", async () => {
    const fake = await bridge();
    const result = await runCli(
      ["act", "wait", "--gone", "9.9", "--appear", "Nope", "--timeout", "100", "--json"],
      envFor(fake),
    );
    assertAssertionDoc(result, "wait");
  });

  test("wait --gone with a failing --verify-pkg exits 5", async () => {
    const fake = await bridge();
    const result = await runCli(
      ["act", "wait", "--gone", "9.9", "--verify-pkg", "com.other.app", "--timeout", "100", "--json"],
      envFor(fake),
    );
    assertAssertionDoc(result, "wait");
  });

  test("wait --gone succeeds when the key is absent and verification passes", async () => {
    const fake = await bridge();
    const result = await runCli(
      ["act", "wait", "--gone", "9.9", "--verify-pkg", "com.example.app", "--timeout", "100", "--json"],
      envFor(fake),
    );
    expect(result.code).toBe(0);
    const doc = jsonDoc(result.stdout);
    expect(doc.ok).toBe(true);
    expect(doc.found).toBe(true);
    expect(doc.verified).toBe(true);
  });
});

describe("inspect flags", () => {
  test("--all includes an invisible node in the compact map", async () => {
    const fake = await bridge();
    fake.state.screen = "row";
    const visible = jsonDoc((await runCli(["inspect", "--json"], envFor(fake))).stdout);
    expect(list(visible.nodes).map(obj).some((node) => node.text === "Invisible note")).toBe(false);
    const all = jsonDoc((await runCli(["inspect", "--all", "--json"], envFor(fake))).stdout);
    expect(list(all.nodes).map(obj).some((node) => node.text === "Invisible note")).toBe(true);
  });

  test("--depth, --interactive, and --since require --full", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    for (const flag of [["--depth", "2"], ["--interactive"], ["--since", "deadbeefdoo"]]) {
      const result = await runCli(["inspect", ...flag], env);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain("require --full");
    }
  });
});

describe("act retry and steps", () => {
  test("selector target re-dumps until a delayed node appears", async () => {
    const fake = await bridge();
    fake.state.screen = "row";
    fake.state.delayedNode = { text: "Delayed action", readyAt: Date.now() + 400 };
    const result = await runCli(
      ["act", "click", "--text", "Delayed action", "--timeout", "2000", "--json"],
      envFor(fake),
    );
    expect(result.code).toBe(0);
    const doc = jsonDoc(result.stdout);
    expect(doc.ok).toBe(true);
    expect(doc.action).toBe("click");
  });

  test("act --steps reads @file", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const file = join(String(env.AX_CONFIG_DIR), "steps.json");
    writeFileSync(file, JSON.stringify([{ op: "idle", args: { timeoutMs: 200, quietMs: 50 } }]));
    const result = await runCli(["act", "--steps", `@${file}`, "--json"], env);
    expect(result.code).toBe(0);
    expect(jsonDoc(result.stdout).ok).toBe(true);
  });

  test("malformed click --at JSON is a bad_response error", async () => {
    const fake = await bridge({ malformedClick: true });
    const result = await runCli(["act", "click", "--at", "10,20", "--json"], envFor(fake));
    expect(result.code).toBe(1);
    const doc = jsonDoc(result.stdout);
    expect(doc.ok).toBe(false);
    expect(doc.code).toBe("bad_response");
  });
});

describe("removed commands", () => {
  test("old command names exit 2", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    for (const name of ["tree", "screen", "find", "analyze", "idle", "windows", "current", "click", "type", "swipe", "key", "gesture", "wait", "batch", "do", "run", "record", "scaffold", "shot", "launch", "off"]) {
      const result = await runCli([name], env);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain("unknown command");
    }
  });
});

describe("flow flag validation", () => {
  test("subcommands reject flags from another mode", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    expect((await runCli(["flow", "record", "--lock", "--json"], env)).code).toBe(2);
    expect((await runCli(["flow", "scaffold", "--var", "k=v", "--json"], env)).code).toBe(2);
    expect((await runCli(["flow", "run", "f.json", "-o", "x.json", "--json"], env)).code).toBe(2);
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
