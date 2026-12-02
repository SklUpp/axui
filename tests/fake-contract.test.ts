import { afterEach, describe, expect, test } from "bun:test";
import { BridgeClient } from "../src/client.ts";
import { dumpTree } from "../src/ops.ts";
import type { UiNode } from "../src/types.ts";
import {
  OPS,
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
      await stream.return();
    }
  });
});
