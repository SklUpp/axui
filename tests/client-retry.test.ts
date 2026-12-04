import { afterEach, expect, test, vi } from "bun:test";
import { BridgeClient, BridgeError } from "../src/client.ts";

interface TestServer {
  stop(force?: boolean): void;
}

const servers: TestServer[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

function busy(): Response {
  return Response.json({ ok: false, code: "busy", error: "too many connections" }, { status: 503 });
}

function start(handler: () => Response): { client: BridgeClient; requests: () => number } {
  let requests = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      requests++;
      return handler();
    },
  });
  servers.push(server);
  return {
    client: new BridgeClient({ url: `http://127.0.0.1:${server.port}`, token: "t" }),
    requests: () => requests,
  };
}

test("retries busy once, then succeeds", async () => {
  let first = true;
  const { client, requests } = start(() => {
    if (first) {
      first = false;
      return busy();
    }
    return Response.json({ ok: true, value: { pong: true }, ms: 1 });
  });

  const result = await client.call("ping");
  expect(result.ok).toBe(true);
  expect(requests()).toBe(2);
});

test("surfaces busy unchanged after two retries", async () => {
  const { client, requests } = start(busy);

  const result = await client.call("ping");
  expect(result.ok).toBe(false);
  expect(result.code).toBe("busy");
  expect(requests()).toBe(3);
});

test("abort during backoff stops further attempts", async () => {
  vi.useFakeTimers();
  try {
    let served = 0;
    const { promise: firstServed, resolve } = Promise.withResolvers<void>();
    const { client, requests } = start(() => {
      served++;
      resolve();
      return busy();
    });
    const controller = new AbortController();
    const pending = client.call("ping", undefined, 1000, { signal: controller.signal });

    await firstServed;
    controller.abort();
    expect(served).toBe(1);
    let error: unknown;
    try {
      await pending;
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(BridgeError);
    expect((error as BridgeError).code).toBe("cancelled");
    vi.advanceTimersByTime(300);
    expect(requests()).toBe(1);
  } finally {
    vi.useRealTimers();
  }
});

test("does not retry a 504 op timeout", async () => {
  const { client, requests } = start(() =>
    Response.json({ ok: false, code: "timeout", error: "command timed out", ms: 0 }, { status: 504 }),
  );

  const result = await client.call("ping");
  expect(result.ok).toBe(false);
  expect(result.code).toBe("timeout");
  expect(requests()).toBe(1);
});
test("retries transient EACCES on connect, then succeeds", async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    if (calls <= 2) {
      throw Object.assign(new Error("connect EACCES 127.0.0.1:9318"), { code: "EACCES" });
    }
    return Response.json({ ok: true, value: { pong: true }, ms: 1 });
  }) as unknown as typeof fetch;
  try {
    const client = new BridgeClient({ url: "http://127.0.0.1:9318", token: "0123456789abcdef" });
    const result = await client.call("ping");
    expect(result.ok).toBe(true);
    expect(calls).toBe(3);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("throws unreachable after exhausting EACCES retries", async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    throw Object.assign(new Error("connect EACCES 127.0.0.1:9318"), { code: "EACCES" });
  }) as unknown as typeof fetch;
  try {
    const client = new BridgeClient({ url: "http://127.0.0.1:9318", token: "0123456789abcdef" });
    await expect(client.call("ping")).rejects.toThrow(/EACCES/);
    expect(calls).toBe(3);
  } finally {
    globalThis.fetch = realFetch;
  }
});
