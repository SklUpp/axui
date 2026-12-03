import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeBridge, type FakeBridge } from "./fake-device.ts";
import { analyzeTree } from "../src/analyze.ts";
import type { TreeInfo, UiNode } from "../src/types.ts";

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
    AX_CONFIG_DIR: mkdtempSync(join(tmpdir(), "axui-analyze-")),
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

function jsonDoc(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) throw new Error(`not one JSON object: ${raw}`);
  return obj(JSON.parse(trimmed));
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

async function bridge(): Promise<FakeBridge> {
  const fake = startFakeBridge();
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

function findMatch(doc: Record<string, unknown>, id: string): Record<string, unknown> | null {
  return list(doc.matches).map(obj).find((match) => match.id === id) ?? null;
}

describe("ax inspect --query", () => {
  test("reports unique id selectors and boundsInside fallbacks for duplicate text", async () => {
    const fake = await bridge();
    fake.state.screen = "dupes";
    const result = await runCli(["inspect", "--query", "Open", "--json"], envFor(fake));
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const doc = jsonDoc(result.stdout);
    expect(doc.mode).toBe("analyze");
    expect(doc.matched).toBe(2);
    const primary = findMatch(doc, "open-primary");
    if (!primary) throw new Error("open-primary match missing");
    expect(primary.recommendedKind).toBe("id");
    expect(primary.recommended).toEqual([{ id: "open-primary" }]);
    const idCandidate = list(primary.candidates).map(obj).find((entry) => entry.kind === "id");
    expect(obj(idCandidate).unique).toBe(true);

    const secondary = list(doc.matches).map(obj).find((match) => match.id === "");
    if (!secondary) throw new Error("duplicate Open match missing");
    expect(secondary.recommendedKind).toBe("boundsInside");
    const boundsCandidate = list(secondary.candidates).map(obj).find((entry) => entry.kind === "boundsInside");
    expect(obj(boundsCandidate).unique).toBe(false);
    expect(obj(boundsCandidate).count).toBe(2);
    expect(list(secondary.warnings).length).toBeGreaterThan(0);
  });

  test("reports descendants of a matching container as ancestor matches", async () => {
    const fake = await bridge();
    fake.state.screen = "dupes";
    const result = await runCli(["inspect", "--query", "account", "--json"], envFor(fake));
    expect(result.code).toBe(0);
    const doc = jsonDoc(result.stdout);
    expect(doc.matched).toBe(4);
    const matches = list(doc.matches).map(obj);
    const row = matches.find((match) => match.text === "Account row");
    expect(row?.matchedBy).toBe("self");
    const bob = matches.find((match) => match.text === "Bob");
    expect(bob?.matchedBy).toBe("ancestor");
    const path = list(bob?.ancestors).map(obj);
    expect(path.some((entry) => entry.label === "Account row")).toBe(true);
  });

  test("default inspect returns the compact interactive map with a tree hash", async () => {
    const fake = await bridge();
    fake.state.screen = "dupes";
    const result = await runCli(["inspect", "--json"], envFor(fake));
    expect(result.code).toBe(0);
    const doc = jsonDoc(result.stdout);
    expect(doc.pkg).toBe("com.example.app");
    expect(typeof doc.hash).toBe("string");
    expect(list(doc.nodes).length).toBeGreaterThan(0);
    expect(doc.total).toBeGreaterThan(0);
  });

  test("clickable ancestors use the matched child text as a selector", async () => {
    const fake = await bridge();
    fake.state.screen = "row";
    const result = await runCli(["inspect", "--query", "Wi-Fi", "--json"], envFor(fake));
    expect(result.code).toBe(0);
    const doc = jsonDoc(result.stdout);
    const wifi = list(doc.matches).map(obj).find((match) => match.text === "Wi-Fi");
    if (!wifi) throw new Error("Wi-Fi match missing");
    expect(wifi.actionHint).toBe("click");
    expect(wifi.targetKey).not.toBe(wifi.key);
    expect(wifi.recommended).toEqual([{ text: "Wi-Fi" }]);
    expect(wifi.recommendedKind).toBe("text");
    const textCandidate = list(wifi.candidates).map(obj).find((entry) => entry.kind === "text");
    expect(obj(textCandidate).unique).toBe(true);
  });

  test("includes invisible nodes only with --all", async () => {
    const fake = await bridge();
    fake.state.screen = "row";
    const visible = await runCli(["inspect", "--query", "Invisible", "--json"], envFor(fake));
    expect(visible.code).toBe(0);
    expect(list(jsonDoc(visible.stdout).matches)).toHaveLength(0);
    const result = await runCli(["inspect", "--query", "Invisible", "--all", "--json"], envFor(fake));
    expect(result.code).toBe(0);
    const doc = jsonDoc(result.stdout);
    expect(list(doc.matches).map(obj).some((match) => match.text === "Invisible note")).toBe(true);
  });

  test("unknown words return an empty match set with exit 0", async () => {
    const fake = await bridge();
    const result = await runCli(["inspect", "--query", "definitely-absent", "--json"], envFor(fake));
    expect(result.code).toBe(0);
    const doc = jsonDoc(result.stdout);
    expect(doc.matched).toBe(0);
    expect(list(doc.matches)).toHaveLength(0);
  });
});

describe("analyzeTree aggregation", () => {
  function node(key: string, extra: Partial<UiNode> = {}): UiNode {
    return {
      key,
      idx: Number(key.split(".").at(-1) ?? 0),
      depth: key.split(".").length - 1,
      sid: "",
      gid: "",
      cls: "android.widget.TextView",
      id: "",
      text: "",
      desc: "",
      pkg: "com.example.app",
      bounds: [0, 0, 10, 10],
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
      children: [],
      ...extra,
    };
  }

  test("summary:false skips aggregates but keeps node counts", () => {
    const tree: TreeInfo = {
      pkg: "com.example.app",
      activity: ".Main",
      screen: { width: 10, height: 10 },
      rotation: 0,
      density: 1,
      ts: 1,
      hash: "summary-tree",
      root: node("0", {
        cls: "android.widget.FrameLayout",
        children: [
          node("0.0", { text: "A", clickable: true }),
          node("0.1", { text: "A", editable: true }),
        ],
      }),
    };
    const full = analyzeTree(tree);
    expect(full.nodes).toBe(3);
    expect(full.duplicates).toHaveLength(1);
    expect(full.counts.byClass.length).toBeGreaterThan(0);

    const slim = analyzeTree(tree, { summary: false });
    expect(slim.nodes).toBe(3);
    expect(slim.interactive).toBe(2);
    expect(slim.editable).toBe(1);
    expect(slim.counts.byClass).toEqual([]);
    expect(slim.counts.byDepth).toEqual([]);
    expect(slim.interactiveNodes).toEqual([]);
    expect(slim.editableNodes).toEqual([]);
    expect(slim.duplicates).toEqual([]);
  });
});
