import { appendFileSync } from "node:fs";
import { loadConfig, type Config } from "./config.ts";
import type { CommandResult, Event, EventStreamItem, Health, OpArgs, OpName } from "./types.ts";

export class BridgeError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "BridgeError";
  }
}

export interface EventPage {
  events: Event[];
  next: number;
}

/** A 503 answer means the bridge rejected the request before running it (connection
 * pool saturation), so any /cmd op can be retried. Delays are 50 ms then 150 ms,
 * plus up to 40 ms of jitter. */
const BUSY_RETRY_DELAYS_MS = [50, 150];
const BUSY_RETRY_JITTER_MS = 40;

export interface StreamEventsOptions {
  signal?: AbortSignal;
  /** Called after a working stream drops, before the backoff retry. */
  onReconnect?: (attempt: number) => void;
}

/**
 * HTTP client for the axbridge APK. One call = one `/cmd` round trip.
 * Errors that mean "the device side is absent" throw BridgeError; device-level
 * failures come back as `{ok:false, code}` results so callers can retry.
 */
export class BridgeClient {
  constructor(private readonly cfg: Config) {}

  get url(): string {
    return this.cfg.url;
  }

  async call<O extends OpName>(
    op: O,
    args?: OpArgs[O],
    timeoutMs = 15000,
    opts: { signal?: AbortSignal } = {},
  ): Promise<CommandResult> {
    const started = Date.now();
    const payload = JSON.stringify({ op, args: args ?? {}, timeoutMs });
    let res: Response;
    for (let attempt = 0; ; attempt++) {
      res = await this.request(
        "/cmd",
        { method: "POST", body: payload },
        timeoutMs + 2000,
        opts.signal,
      );
      if (res.status !== 503 || attempt >= BUSY_RETRY_DELAYS_MS.length) break;
      const delay = BUSY_RETRY_DELAYS_MS[attempt] + Math.random() * BUSY_RETRY_JITTER_MS;
      await this.backoff(delay, opts.signal);
    }
    const body = await this.readJson(res);
    if (res.status === 401) {
      throw new BridgeError("bridge rejected the token", "unauthorized", 401);
    }
    if (res.status === 404) {
      throw new BridgeError("axbridge API not found at " + this.cfg.url, "no_bridge", 404);
    }
    if (body && typeof body === "object") {
      const rec = body as Record<string, unknown>;
      const ms = typeof rec.ms === "number" ? rec.ms : Date.now() - started;
      const result: CommandResult = {
        ok: rec.ok === true,
        value: rec.value,
        error: typeof rec.error === "string" ? rec.error : undefined,
        code: typeof rec.code === "string" ? rec.code : undefined,
        ms,
      };
      this.trace(op, result);
      return result;
    }
    throw new BridgeError(`unexpected response (${res.status})`, "bad_response", res.status);
  }

  /** Appends one JSONL line per device call when AX_TRACE is set; never throws. */
  private trace(op: OpName, result: CommandResult): void {
    const path = process.env.AX_TRACE;
    if (!path) return;
    try {
      const line = JSON.stringify({
        ts: Date.now(),
        op,
        ms: result.ms,
        ok: result.ok,
        code: result.code,
        bytes: new TextEncoder().encode(JSON.stringify(result)).length,
      });
      appendFileSync(path, line + "\n");
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      process.stderr.write(`ax: cannot write trace to ${path}: ${detail}\n`);
    }
  }

  async health(timeoutMs = 5000): Promise<Health> {
    const res = await this.request("/health", { method: "GET" }, timeoutMs);
    if (res.status === 401) throw new BridgeError("bridge rejected the token", "unauthorized", 401);
    const body = await this.readJson(res);
    if (!body || typeof body !== "object") {
      throw new BridgeError(`unexpected /health response (${res.status})`, "bad_response", res.status);
    }
    return body as Health;
  }

  async events(since: number, waitMs = 25000): Promise<EventPage> {
    const res = await this.request(
      `/events?since=${encodeURIComponent(String(since))}&wait=${encodeURIComponent(String(waitMs))}`,
      { method: "GET" },
      waitMs + 3000,
    );
    if (res.status === 401) throw new BridgeError("bridge rejected the token", "unauthorized", 401);
    const body = await this.readJson(res);
    if (!body || typeof body !== "object") {
      throw new BridgeError(`unexpected /events response (${res.status})`, "bad_response", res.status);
    }
    const rec = body as Record<string, unknown>;
    const events = Array.isArray(rec.events) ? (rec.events as Event[]) : [];
    const next = typeof rec.next === "number" ? rec.next : since;
    return { events, next };
  }

  /**
   * Server-sent event stream. Parses SSE frames, reconnects from the last seen
   * id with exponential backoff, and yields a gap notice when the retained ring
   * no longer covers `since`. Throws `no_bridge`/`unreachable` on the first
   * connection so the caller can fall back to long-polling.
   */
  async *streamEvents(since: number, opts: StreamEventsOptions = {}): AsyncGenerator<EventStreamItem> {
    const { signal } = opts;
    let cursor = Math.max(0, since);
    let connected = false;
    let backoff = 400;
    let reconnects = 0;
    for (;;) {
      if (signal?.aborted) return;
      const controller = new AbortController();
      const onAbort = (): void => controller.abort();
      signal?.addEventListener("abort", onAbort, { once: true });
      let failure: BridgeError | null = null;
      try {
        const res = await fetch(
          `${this.cfg.url}/events/stream?since=${encodeURIComponent(String(cursor))}`,
          {
            method: "GET",
            headers: { "x-ax-token": this.cfg.token, accept: "text/event-stream" },
            signal: controller.signal,
          },
        );
        if (res.status === 401) {
          throw new BridgeError("bridge rejected the token", "unauthorized", 401);
        }
        if (res.status === 404) {
          throw new BridgeError("axbridge has no /events/stream endpoint", "no_bridge", 404);
        }
        if (res.status === 503) {
          throw new BridgeError("bridge is busy", "busy", 503);
        }
        if (!res.ok || !res.body) {
          throw new BridgeError(`unexpected /events/stream response (${res.status})`, "bad_response", res.status);
        }
        connected = true;
        backoff = 400;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffered = "";
        let data: string[] = [];
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffered += decoder.decode(value, { stream: true });
          let newline = buffered.indexOf("\n");
          while (newline >= 0) {
            let line = buffered.slice(0, newline);
            buffered = buffered.slice(newline + 1);
            newline = buffered.indexOf("\n");
            if (line.endsWith("\r")) line = line.slice(0, -1);
            if (line === "") {
              if (data.length > 0) {
                const item = parseStreamItem(data.join("\n"));
                data = [];
                if (item) {
                  cursor = "gap" in item ? item.next : item.id;
                  yield item;
                }
              }
              continue;
            }
            if (line.startsWith(":")) continue;
            if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
          }
        }
      } catch (err) {
        if (signal?.aborted) return;
        if (err instanceof BridgeError) {
          if (err.code === "unauthorized" || err.code === "no_bridge") throw err;
          failure = err;
        } else {
          const message = err instanceof Error ? err.message : String(err);
          failure = new BridgeError(
            `cannot reach axbridge at ${this.cfg.url} (${message})`,
            "unreachable",
            0,
          );
        }
        if (failure !== null && !connected && failure.code !== "busy") throw failure;
      } finally {
        signal?.removeEventListener("abort", onAbort);
        // Also runs when the consumer closes the generator mid-stream: aborting
        // the body reader is what lets `watch --count` reach process exit.
        controller.abort();
      }
      if (connected) {
        opts.onReconnect?.(++reconnects);
      }
      const wait = backoff;
      backoff = Math.min(backoff * 2, 5000);
      const slept = await new Promise<boolean>((resolve) => {
        if (signal?.aborted) {
          resolve(false);
          return;
        }
        const onAbort = (): void => resolve(false);
        setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve(true);
        }, wait);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
      if (!slept) return;
    }
  }

  /** Waits between busy retries; aborts like `request` so no retry is issued. */
  private async backoff(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new BridgeError("cancelled", "cancelled", 0);
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (!(await promise)) throw new BridgeError("cancelled", "cancelled", 0);
  }

  private async request(
    path: string,
    init: RequestInit,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("x-ax-token", this.cfg.token);
    if (init.body !== undefined) headers.set("content-type", "application/json");

    if (signal?.aborted) throw new BridgeError("cancelled", "cancelled", 0);
    const delays = [35, 75];
    for (let attempt = 0; ; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const onAbort = (): void => controller.abort();
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        return await fetch(this.cfg.url + path, {
          ...init,
          headers,
          signal: controller.signal,
        });
      } catch (err) {
        if (signal?.aborted) throw new BridgeError("cancelled", "cancelled", 0);
        const code = err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code ?? "") : "";
        const message = err instanceof Error ? err.message : String(err);
        const isTransientEacces =
          code === "EACCES" || /\bEACCES\b/i.test(message);
        if (isTransientEacces && attempt < delays.length) {
          await this.backoff(delays[attempt]!, signal);
          continue;
        }
        throw new BridgeError(
          `cannot reach axbridge at ${this.cfg.url} (${message}). Is the app running and the accessibility service enabled?`,
          "unreachable",
          0,
        );
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      }
    }
  }

  private async readJson(res: Response): Promise<unknown> {
    try {
      return await res.json();
    } catch {
      return null;
    }
  }
}

export function clientFromEnv(overrides: Partial<Config> = {}): BridgeClient {
  const cfg = loadConfig();
  return new BridgeClient({ ...cfg, ...overrides });
}

function parseStreamItem(payload: string): EventStreamItem | null {
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const rec = value as Record<string, unknown>;
  if (rec.gap === true) {
    if (typeof rec.oldest !== "number" || typeof rec.next !== "number") return null;
    return { gap: true, oldest: rec.oldest, next: rec.next };
  }
  if (typeof rec.id !== "number" || typeof rec.kind !== "string" || typeof rec.ts !== "number") {
    return null;
  }
  const data = rec.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  return {
    id: rec.id,
    kind: rec.kind as Event["kind"],
    ts: rec.ts,
    data: data as Record<string, unknown>,
  };
}
