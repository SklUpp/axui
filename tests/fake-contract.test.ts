import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { BridgeClient } from "../src/client.ts";
import { dumpTree } from "../src/ops.ts";
import { buildScreen } from "../src/screen.ts";
import type { UiNode } from "../src/types.ts";
import {
  OPS,
  SERVICE_PKG,
  assignGids,
  buildTree,
  byKey,
  createFakeState,
  startFakeBridge,
  type FakeBridge,
  type FakeBridgeOptions,
} from "./fake-device.ts";

const bridges: FakeBridge[] = [];

function fake(opts: FakeBridgeOptions = {}): FakeBridge {
  const bridge = startFakeBridge(opts);
  bridges.push(bridge);
  return bridge;
}

function clientFor(bridge: FakeBridge): BridgeClient {
  return new BridgeClient({ url: bridge.url, token: bridge.token });
}

afterEach(() => {
  for (const bridge of bridges.splice(0)) bridge.stop();
});

function countNodes(n: UiNode): number {
  return 1 + n.children.reduce((sum, child) => sum + countNodes(child), 0);
}

async function getJson(
  bridge: FakeBridge,
  path: string,
  token: string | null = bridge.token,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(bridge.url + path, {
    headers: token === null ? {} : { "x-ax-token": token },
  });
  const body = (await res.json()) as Record<string, unknown>;
  return { status: res.status, body };
}

function obj(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("expected object");
  return value as Record<string, unknown>;
}

describe("fake bridge contract: tree depth", () => {
  test("cmd tree depth 0 keeps only the root and depth 1 keeps one level", async () => {
    const client = clientFor(fake());
    const full = await dumpTree(client);
    const depth0 = await dumpTree(client, { depth: 0 });
    const depth1 = await dumpTree(client, { depth: 1 });
    const depth2 = await dumpTree(client, { depth: 2 });

    expect(countNodes(full.root)).toBeGreaterThanOrEqual(countNodes(depth2.root));
    expect(countNodes(depth2.root)).toBeGreaterThan(countNodes(depth1.root));
    expect(countNodes(depth1.root)).toBeGreaterThan(countNodes(depth0.root));
    expect(countNodes(depth0.root)).toBe(1);
    expect(depth0.root.children).toHaveLength(0);
    expect(depth1.root.children.length).toBeGreaterThan(0);
    for (const child of depth1.root.children) expect(child.children).toHaveLength(0);
  });

  test("GET /tree honors depth and rejects invalid values", async () => {
    const bridge = fake();
    const client = clientFor(bridge);
    const depth0 = await dumpTree(client, { depth: 0 });
    const depth1 = await dumpTree(client, { depth: 1 });

    const zero = await getJson(bridge, "/tree?depth=0");
    expect(zero.status).toBe(200);
    const zeroValue = obj(zero.body.value);
    expect(countNodes(zeroValue.root as UiNode)).toBe(countNodes(depth0.root));

    const one = await getJson(bridge, "/tree?depth=1");
    expect(one.status).toBe(200);
    expect(countNodes(obj(one.body.value).root as UiNode)).toBe(countNodes(depth1.root));

    const negative = await getJson(bridge, "/tree?depth=-1");
    expect(negative.status).toBe(400);
    expect(negative.body.code).toBe("bad_request");

    const nan = await getJson(bridge, "/tree?depth=nope");
    expect(nan.status).toBe(400);
    expect(nan.body.code).toBe("bad_request");
  });

  test("cmd tree rejects a negative depth like the real bridge", async () => {
    const result = await clientFor(fake()).call("tree", { depth: -1 });
    expect(result.ok).toBe(false);
    expect(result.code).toBe("bad_request");
    expect(result.error).toBe("depth must be >= 0");
  });

  test("interactiveOnly prunes non-interactive subtrees on cmd and GET", async () => {
    const bridge = fake();
    const client = clientFor(bridge);
    const full = await dumpTree(client);
    const interactive = await dumpTree(client, { interactiveOnly: true });

    expect(countNodes(interactive.root)).toBeLessThan(countNodes(full.root));
    expect(countNodes(interactive.root)).toBeGreaterThan(1);
    expect(interactive.root.children.length).toBeGreaterThan(0);

    const got = await getJson(bridge, "/tree?interactiveOnly=true");
    expect(got.status).toBe(200);
    expect(countNodes(obj(got.body.value).root as UiNode)).toBe(countNodes(interactive.root));

    const combined = await dumpTree(client, { depth: 0, interactiveOnly: true });
    expect(countNodes(combined.root)).toBe(1);
  });
});

describe("fake bridge contract: root info", () => {
  test("GET / advertises the real op list", async () => {
    const bridge = fake();
    const { status, body } = await getJson(bridge, "/");
    expect(status).toBe(200);
    expect(body.name).toBe("axbridge");
    expect(body.version).toBe("0.3.0");
    const ops = body.ops as string[];
    expect(Array.isArray(ops)).toBe(true);
    expect(ops.length).toBe(OPS.length);
    expect(ops.length).toBeGreaterThanOrEqual(13);
    for (const name of ["ping", "tree", "idle", "act", "windows", "batch", "lock", "hud", "abort"]) {
      expect(ops).toContain(name);
    }
  });

  test("GET / still requires the token", async () => {
    const bridge = fake();
    const missing = await getJson(bridge, "/", null);
    expect(missing.status).toBe(401);
    expect(missing.body.code).toBe("unauthorized");

    const wrong = await getJson(bridge, "/", "ffffffffffffffff");
    expect(wrong.status).toBe(401);
  });
});

describe("fake bridge contract: /cmd timeout", () => {
  test("a slow op answers the real 504 timeout shape", async () => {
    const bridge = fake({ slowOp: { op: "ping", ms: 500 } });
    const res = await fetch(bridge.url + "/cmd", {
      method: "POST",
      headers: { "x-ax-token": bridge.token, "content-type": "application/json" },
      body: JSON.stringify({ op: "ping", args: {}, timeoutMs: 50 }),
    });
    expect(res.status).toBe(504);
    const body = obj(await res.json());
    expect(body.ok).toBe(false);
    expect(body.code).toBe("timeout");
    expect(body.error).toBe("command timed out");
    expect(typeof body.ms).toBe("number");
    expect(body.ms as number).toBeGreaterThanOrEqual(40);
  });

  test("the client surfaces the timeout result instead of hanging", async () => {
    const bridge = fake({ slowOp: { op: "ping", ms: 500 } });
    const started = Date.now();
    const result = await clientFor(bridge).call("ping", {}, 50);
    expect(result.ok).toBe(false);
    expect(result.code).toBe("timeout");
    expect(result.error).toBe("command timed out");
    expect(Date.now() - started).toBeLessThan(450);
  });

  test("a slow op within timeoutMs still succeeds", async () => {
    const bridge = fake({ slowOp: { op: "ping", ms: 30 } });
    const result = await clientFor(bridge).call("ping", {}, 500);
    expect(result.ok).toBe(true);
    expect(obj(result.value).ready).toBe(true);
  });

  test("timeoutMs is clamped to at least 1ms", async () => {
    const bridge = fake({ slowOp: { op: "ping", ms: 50 } });
    const result = await clientFor(bridge).call("ping", {}, 0);
    expect(result.ok).toBe(false);
    expect(result.code).toBe("timeout");
  });
});

describe("fake bridge contract: busy retry", () => {
  test("the client retries one 503 busy on the event stream", async () => {
    const bridge = fake({ sseBusyOnce: true, sseHeartbeatMs: 1000 });
    const stream = clientFor(bridge).streamEvents(0);
    try {
      const first = await stream.next();
      expect(first.done).toBe(false);
      if (first.done) return;
      expect("gap" in first.value).toBe(false);
      if ("gap" in first.value) return;
      expect(first.value.kind).toBe("hello");
      expect(bridge.busyStreamAnswers).toBe(1);
      expect(bridge.streamConnections).toBe(1);
    } finally {
      await stream.return(undefined);
    }
  });
});

describe("fake bridge contract: structural gid", () => {
  test("gid ignores text/bounds and is emitted on compact nodes", () => {
    const first = buildTree(createFakeState());
    const second = buildTree(createFakeState({ fields: { username: "bob", password: "" } }));
    const firstUser = byKey(first.root, "0.1");
    const secondUser = byKey(second.root, "0.1");
    expect(firstUser).not.toBeNull();
    expect(secondUser).not.toBeNull();
    expect(firstUser?.gid).toBe(secondUser?.gid);
    expect(firstUser?.sid).not.toBe(secondUser?.sid);

    const mutated = buildTree(createFakeState());
    const target = byKey(mutated.root, "0.1");
    if (target === null) throw new Error("username node missing");
    target.bounds = [1, 2, 3, 4];
    target.text = "changed";
    assignGids(mutated.root);
    expect<string | undefined>(target.gid).toBe(firstUser?.gid);

    const walk = (n: UiNode): void => {
      expect(n.gid).toMatch(/^[0-9a-f]{12}$/);
      n.children.forEach(walk);
    };
    walk(first.root);
    for (const node of buildScreen(first, { all: true }).nodes) {
      expect<string | undefined>(node.gid).toBe(byKey(first.root, node.key)?.gid);
    }
  });

  test("gid shifts when identical siblings reorder", () => {
    const tree = buildTree(createFakeState({ screen: "dupes" }));
    const ghosts = tree.root.children.filter((child) => child.text === "Ghost");
    expect(ghosts).toHaveLength(2);
    const [firstGhost, secondGhost] = ghosts;
    if (firstGhost === undefined || secondGhost === undefined) throw new Error("ghosts missing");
    const firstIndex = tree.root.children.indexOf(firstGhost);
    const secondIndex = tree.root.children.indexOf(secondGhost);
    const before = [firstGhost.gid, secondGhost.gid];
    expect(before[0]).not.toBe(before[1]);

    tree.root.children[firstIndex] = secondGhost;
    tree.root.children[secondIndex] = firstGhost;
    assignGids(tree.root);
    // Same-signature ordinals follow position, so each instance's gid moves.
    expect(secondGhost.gid).toBe(before[0]);
    expect(firstGhost.gid).toBe(before[1]);
  });

  test("gid matches the length-framed Java formula", () => {
    const tree = buildTree(createFakeState());
    const lp = (value: string): string => `${value.length}:${value}`;
    const sha = (input: string): string => createHash("sha1").update(input).digest("hex").slice(0, 12);
    const rootSig = `${lp("android.widget.FrameLayout")}${lp("")}${lp("unknown")}`;
    const childSig = `${lp("android.widget.EditText")}${lp("username")}${lp("edit")}`;
    const child = tree.root.children[1];
    if (child === undefined) throw new Error("fixture child missing");
    expect(tree.root.gid).toBe(sha(lp(rootSig)));
    expect(child.cls).toBe("android.widget.EditText");
    expect(child.id).toBe("username");
    expect(child.gid).toBe(sha(`${lp(rootSig)}${lp(childSig)}`));
  });

  test("gid path framing separates levels", () => {
    const tree = buildTree(createFakeState());
    const root = tree.root;
    const [first, second, third] = root.children;
    if (first === undefined || second === undefined || third === undefined) {
      throw new Error("fixture children missing");
    }
    // A is a root child whose class text forges C's signature plus D's level.
    root.children = [first, second];
    first.cls = "C\u0001\u0001unknown\u0002D";
    first.id = "";
    first.children = [];
    second.cls = "C";
    second.id = "";
    third.cls = "D";
    third.id = "";
    third.children = [];
    second.children = [third];
    assignGids(root);

    // Old scheme (bare \u0001 fields, \u0002 levels) made A and D collide.
    const oldSig = (cls: string, id: string, role: string): string => `${cls}\u0001${id}\u0001${role}`;
    const sha = (input: string): string => createHash("sha1").update(input).digest("hex").slice(0, 12);
    const oldRoot = oldSig(root.cls, root.id, "unknown");
    const oldA = `${oldRoot}\u0002${oldSig(first.cls, "", "unknown")}`;
    const oldD = `${oldRoot}\u0002${oldSig("C", "", "unknown")}\u0002${oldSig("D", "", "unknown")}`;
    expect(oldA).toBe(oldD);
    expect(sha(oldA)).toBe(sha(oldD));

    const lp = (value: string): string => `${value.length}:${value}`;
    const newSig = (cls: string, id: string, role: string): string =>
      `${lp(cls)}${lp(id)}${lp(role)}`;
    const rootPath = lp(newSig(root.cls, root.id, "unknown"));
    const firstPath = `${rootPath}${lp(newSig(first.cls, "", "unknown"))}`;
    const thirdPath = `${rootPath}${lp(newSig("C", "", "unknown"))}${lp(newSig("D", "", "unknown"))}`;
    expect(firstPath).not.toBe(thirdPath);
    expect(first.gid).toBe(sha(firstPath));
    expect(third.gid).toBe(sha(thirdPath));
  });

  test("windowId selects that window's root and falls back when absent", async () => {
    const bridge = fake();
    const client = clientFor(bridge);
    const locked = await client.call("lock", { on: true });
    expect(locked.ok).toBe(true);

    const overlay = await client.call("tree", { windowId: 2 });
    expect(overlay.ok).toBe(true);
    expect(obj(overlay.value).pkg).toBe(SERVICE_PKG);

    const fallback = await client.call("tree", { windowId: 99 });
    expect(fallback.ok).toBe(true);
    expect(obj(fallback.value).pkg).toBe("com.example.app");

    const acted = await client.call("act", { windowId: 2, key: "0.1", action: "click" });
    expect(acted.ok).toBe(true);
    expect(obj(obj(acted.value).acted).text).toBe("Unlock");

    const checked = await client.call("act", { windowId: 2, key: "0.2", action: "check" });
    expect(checked.ok).toBe(true);
    const overlayAfter = await client.call("tree", { windowId: 2 });
    const switchNode = byKey(obj(overlayAfter.value).root as UiNode, "0.2");
    expect(switchNode?.checked).toBe(true);

    const batched = await client.call("batch", {
      steps: [{ op: "click", args: { windowId: 2, key: "0.1" } }],
    });
    expect(batched.ok).toBe(true);
    const results = obj(batched.value).results;
    if (!Array.isArray(results)) throw new Error("batch results missing");
    expect(obj(results[0]).ok).toBe(true);

    // Intentionally invalid wire input: the bridge must reject a non-number windowId.
    const invalid = await client.call("tree", { windowId: "two" } as unknown as { windowId?: number });
    expect(invalid.ok).toBe(false);
    expect(invalid.code).toBe("bad_request");
  });
});
