import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildTree, createFakeState, PKG, SETTINGS, startFakeBridge, type FakeBridge } from "./fake-device.ts";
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

async function runCli(args: string[], env: Record<string, string | undefined>): Promise<CliResult> {
  const proc = Bun.spawn([process.execPath, CLI, ...args], { env, stdout: "pipe", stderr: "pipe" });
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
    ...partial,
  };
}

async function bridge(opts: { malformedClick?: boolean } = {}): Promise<FakeBridge> {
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
    const capped = buildScreen(tree, { max: 2 });
    expect(capped.nodes).toHaveLength(2);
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
    expect(names).toHaveLength(21);
    expect(new Set(names).size).toBe(21);
    expect([...names].sort()).toEqual(
      [
        "apps",
        "click",
        "doctor",
        "find",
        "flow",
        "init",
        "key",
        "launch",
        "mcp",
        "pair",
        "run",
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
