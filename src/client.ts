import { appendFileSync } from "node:fs";
import { loadConfig, type Config } from "./config.ts";
import type { CommandResult, Event, Health, OpArgs, OpName } from "./types.ts";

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
    const res = await this.request(
      "/cmd",
      { method: "POST", body: JSON.stringify({ op, args: args ?? {}, timeoutMs }) },
      timeoutMs + 2000,
      opts.signal,
    );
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
      const message = err instanceof Error ? err.message : String(err);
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
