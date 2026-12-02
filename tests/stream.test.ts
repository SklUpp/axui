import { afterEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BridgeClient } from "../src/client.ts";
import { startFakeBridge, type FakeBridge, type FakeBridgeOptions } from "./fake-device.ts";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const BASE_ENV = process.env as Record<string, string | undefined>;
const bridges: FakeBridge[] = [];

afterEach(() => {
  for (const bridge of bridges.splice(0)) bridge.stop();
});

function fake(opts: FakeBridgeOptions = {}): FakeBridge {
  const bridge = startFakeBridge(opts);
  bridges.push(bridge);
  return bridge;
}

function envFor(bridge: FakeBridge): Record<string, string | undefined> {
  return {
    ...BASE_ENV,
    AX_URL: bridge.url,
    AX_TOKEN: bridge.token,
    AX_CONFIG_DIR: mkdtempSync(join(tmpdir(), "axui-stream-")),
  };
}

function obj(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("expected an object");
  return value as Record<string, unknown>;
}

/** Minimal reader shape: fetch/Response readers and Bun subprocess pipes both fit. */
interface ByteReader {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
}

async function readUntil(reader: ByteReader, needle: string, prior = ""): Promise<string> {
  const decoder = new TextDecoder();
  let text = prior;
  for (;;) {
    const { done, value } = await reader.read();
    if (done || value === undefined) throw new Error(`stream ended before ${JSON.stringify(needle)}; saw: ${text}`);
    text += decoder.decode(value, { stream: true });
    if (text.includes(needle)) return text;
  }
}

async function cmd(bridge: FakeBridge, body: unknown): Promise<Record<string, unknown>> {
  const res = await fetch(bridge.url + "/cmd", {
    method: "POST",
    headers: { "x-ax-token": bridge.token, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(200);
  return obj(await res.json());
}

async function runCli(args: string[], env: Record<string, string | undefined>) {
  const proc = Bun.spawn([process.execPath, CLI, ...args], { env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

test("event stream sends heartbeats and events", async () => {
  const bridge = fake({ sseHeartbeatMs: 40 });
  const res = await fetch(`${bridge.url}/events/stream?since=0`, {
    headers: { "x-ax-token": bridge.token },
    signal: AbortSignal.timeout(4000),
  });
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("text/event-stream");
  const reader = res.body!.getReader();
  const heartbeat = await readUntil(reader, ": heartbeat");
  expect(heartbeat).toContain(": heartbeat");
  bridge.emit("log", { message: "streamed" });
  const text = await readUntil(reader, '"message":"streamed"', heartbeat);
  expect(text).toContain('"kind":"log"');
});

test("event stream reports a gap when since predates the ring", async () => {
  const bridge = fake({ sseHeartbeatMs: 40 });
  for (let i = 0; i < 205; i++) bridge.emit("log", { n: i });
  const res = await fetch(`${bridge.url}/events/stream?since=1`, {
    headers: { "x-ax-token": bridge.token },
    signal: AbortSignal.timeout(4000),
  });
  expect(res.status).toBe(200);
  const text = await readUntil(res.body!.getReader(), '"gap":true');
  const line = text.split("\n").find((entry) => entry.includes('"gap":true'));
  const notice = obj(JSON.parse((line ?? "").replace(/^data: /, "")));
  expect(notice.gap).toBe(true);
  expect(notice.oldest).toBeGreaterThan(1);
  expect(notice.next).toBe(Number(notice.oldest) - 1);
});

test("event stream cap answers 503 busy", async () => {
  const bridge = fake({ sseHeartbeatMs: 1000 });
  const opened = await Promise.all(
    Array.from({ length: 8 }, () =>
      fetch(`${bridge.url}/events/stream?since=0`, {
        headers: { "x-ax-token": bridge.token },
        signal: AbortSignal.timeout(4000),
      }),
    ),
  );
  expect(opened.every((res) => res.status === 200)).toBe(true);
  const ninth = await fetch(`${bridge.url}/events/stream?since=0`, {
    headers: { "x-ax-token": bridge.token },
    signal: AbortSignal.timeout(4000),
  });
  expect(ninth.status).toBe(503);
  const body = obj(await ninth.json());
  expect(body.code).toBe("busy");
  for (const res of opened) await res.body?.cancel();
});

test("rotation changes the tree hash and configuration event", async () => {
  const bridge = fake({ sseHeartbeatMs: 40 });
  const before = await cmd(bridge, { op: "tree", args: {} });
  const beforeValue = obj(before.value);
  expect(beforeValue.screen).toEqual({ width: 1080, height: 2400 });

  const stream = await fetch(`${bridge.url}/events/stream?since=0`, {
    headers: { "x-ax-token": bridge.token },
    signal: AbortSignal.timeout(4000),
  });
  bridge.rotate(2400, 1080, 1, 3, "unfolded");
  const text = await readUntil(stream.body!.getReader(), '"kind":"configuration"');
  expect(text).toContain('"kind":"configuration"');

  const after = await cmd(bridge, { op: "tree", args: { since: String(beforeValue.hash) } });
  const afterValue = obj(after.value);
  expect(afterValue.unchanged).not.toBe(true);
  expect(afterValue.hash).not.toBe(beforeValue.hash);
  expect(afterValue.screen).toEqual({ width: 2400, height: 1080 });

  const since = await cmd(bridge, { op: "tree", args: { since: String(afterValue.hash) } });
  expect(obj(since.value).unchanged).toBe(true);
});

test("watch falls back to long-poll when the stream is absent", async () => {
  const bridge = fake({ sseDisabled: true });
  const env = envFor(bridge);
  const typed = await runCli(["act", "type", "--id", "username", "--value", "fallback"], env);
  expect(typed.code).toBe(0);

  const proc = Bun.spawn([process.execPath, CLI, "watch", "--json", "--count", "1"], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    const stdoutText = new Response(proc.stdout).text();
    await readUntil(proc.stderr.getReader(), "using long-poll");
    const clicked = await runCli(["act", "click", "--text", "Login"], env);
    expect(clicked.code).toBe(0);
    expect(await proc.exited).toBe(0);
    const record = obj(JSON.parse((await stdoutText).trim()));
    expect(record.kind).toBe("click");
    expect(obj(record.event).kind).toBe("click");
  } finally {
    proc.kill();
  }
});

test("watch passes through input events without a tree change", async () => {
  const bridge = fake({ sseHeartbeatMs: 40 });
  const env = envFor(bridge);
  const proc = Bun.spawn([process.execPath, CLI, "watch", "--json", "--count", "1"], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    const stdoutText = new Response(proc.stdout).text();
    await readUntil(proc.stderr.getReader(), "watching");
    bridge.emit("click", { text: "Login", id: "login", bounds: [0, 0, 10, 10] });
    expect(await proc.exited).toBe(0);
    const record = obj(JSON.parse((await stdoutText).trim()));
    expect(record.kind).toBe("click");
    expect(obj(record.event).kind).toBe("click");
    expect(obj(obj(record.event).data).text).toBe("Login");
  } finally {
    proc.kill();
  }
});

test("watch emits a configuration record and restarts its baseline", async () => {
  const bridge = fake({ sseHeartbeatMs: 40 });
  const env = envFor(bridge);
  const proc = Bun.spawn([process.execPath, CLI, "watch", "--json", "--count", "1"], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    const stdoutText = new Response(proc.stdout).text();
    await readUntil(proc.stderr.getReader(), "watching");
    bridge.rotate(2400, 1080, 1, 3, "unfolded");
    expect(await proc.exited).toBe(0);
    const record = obj(JSON.parse((await stdoutText).trim()));
    const configuration = obj(record.configuration);
    expect(record.kind).toBe("configuration");
    expect(configuration.width).toBe(2400);
    expect(configuration.rotation).toBe(1);
    expect(configuration.density).toBe(3);
  } finally {
    proc.kill();
  }
});

test("client stream reconnects with backoff and resumes from the last id", async () => {
  const bridge = fake({ sseDropAfter: 1, sseHeartbeatMs: 1000 });
  const client = new BridgeClient({ url: bridge.url, token: bridge.token });
  const { promise: reconnected, resolve } = Promise.withResolvers<number>();
  const stream = client.streamEvents(0, { onReconnect: resolve });
  try {
    const first = await stream.next();
    if (first.done) throw new Error("stream ended before the first event");
    expect("gap" in first.value).toBe(false);
    const pending = stream.next();
    expect(await reconnected).toBeGreaterThanOrEqual(1);
    bridge.emit("log", { after: "reconnect" });
    const resumed = await pending;
    if (resumed.done) throw new Error("stream ended after reconnect");
    expect("gap" in resumed.value).toBe(false);
    if ("gap" in resumed.value) return;
    expect(resumed.value.kind).toBe("log");
    expect(resumed.value.data.after).toBe("reconnect");
  } finally {
    await stream.return(undefined);
  }
});

test("client stream stops on abort", async () => {
  const bridge = fake({ sseHeartbeatMs: 1000 });
  const client = new BridgeClient({ url: bridge.url, token: bridge.token });
  const controller = new AbortController();
  const stream = client.streamEvents(0, { signal: controller.signal });
  const first = await stream.next();
  expect(first.done).toBe(false);
  controller.abort();
  const stopped = await stream.next();
  expect(stopped.done).toBe(true);
});

test("client surfaces server gap notices, including a reset cursor", async () => {
  const bridge = fake({ sseHeartbeatMs: 40 });
  for (let i = 0; i < 205; i++) bridge.emit("log", { n: i });
  const client = new BridgeClient({ url: bridge.url, token: bridge.token });
  const stream = client.streamEvents(1);
  try {
    const first = await stream.next();
    if (first.done) throw new Error("stream ended before the gap");
    if (!("gap" in first.value)) throw new Error("expected a gap notice");
    expect(first.value.gap).toBe(true);
    expect(first.value.oldest).toBeGreaterThan(1);
    expect(first.value.next).toBe(first.value.oldest - 1);
  } finally {
    await stream.return(undefined);
  }

  const reset = client.streamEvents(5000);
  try {
    const first = await reset.next();
    if (first.done) throw new Error("stream ended before the reset gap");
    if (!("gap" in first.value)) throw new Error("expected a reset gap notice");
    expect(first.value.gap).toBe(true);
    expect(first.value.next).toBeGreaterThanOrEqual(0);
  } finally {
    await reset.return(undefined);
  }
});
