#!/usr/bin/env bun
// ax — Termux CLI for the axbridge accessibility bridge. Protocol: docs/PROTOCOL.md.
// Human output goes to stderr; machine output (--json/--flat) goes to stdout.
import { writeFileSync } from "node:fs";
import {
  assertFlags,
  flagValue,
  flagValues,
  hasFlag,
  intFlag,
  numberFlag,
  numberList,
  splitArgv,
  UsageError,
  type ParsedArgv,
} from "./args.ts";
import { BridgeClient, BridgeError, clientFromEnv } from "./client.ts";
import { DEFAULT_URL, configPath, loadConfig, saveConfig } from "./config.ts";
import { runDoctor } from "./doctor.ts";
import { diffTrees, nodeLabel, renderFlat, renderTree } from "./render.ts";
import { AxSelect, parseSelectorInput, treeFromValue, type SelectorEntry } from "./select.ts";
import type { AppInfo, Bounds, Clicked, Expect, KeyName, Selector, TreeInfo, UiNode } from "./types.ts";

const USAGE = `ax — control an Android app through the axbridge accessibility service

  ax pair <token>                          store token (also: AX_TOKEN / AX_URL env)
  ax init                                  create empty config
  ax doctor                                check app server, token, service state
  ax status                                /health summary
  ax apps [--json]                         launchable packages
  ax launch <pkg|label> [--timeout 10000]  start app and wait until its window is active
  ax tree [--json|--tree|--flat] [--depth N] [--all]
  ax find [selector flags] [--all] [--json]
  ax click [selector flags | --key K | --xy X,Y] [--long] [--timeout 5000]
  ax type [selector flags] [--key K] --text S [--clear]
  ax swipe X1 Y1 X2 Y2 [--ms 300]
  ax key <name>
  ax shot [-o file.png]
  ax watch [--interval 400] [--json] [--count N]
  ax run <file.js> [-- args...]
  ax flow run <flow.json> [--json] [--var k=v ...]
  ax shell

Selector flags (one AND-group; --or starts a new group):
  --text S --text-contains S --text-regex S --id S --id-contains S
  --desc S --desc-contains S --cls S --pkg S
  --clickable --scrollable --editable --checked --enabled
  --bounds L,T,R,B --inside L,T,R,B --area-min N --area-max N --depth N

Positional shorthand when no selector flags:
  #id  ~desc  .cls  *textContains  ==text  plainText

Key names: back home recents notifications quickSettings powerDialog splitScreen volumeUp volumeDown
Exit codes: 0 ok, 1 device/op error, 2 usage, 3 bridge unreachable/service off, 4 timeout, 5 assertion failed`;

const KEY_NAMES: Readonly<Record<string, KeyName>> = {
  back: "back",
  home: "home",
  recents: "recents",
  notifications: "notifications",
  quickSettings: "quickSettings",
  powerDialog: "powerDialog",
  splitScreen: "splitScreen",
  volumeUp: "volumeUp",
  volumeDown: "volumeDown",
};

class OpError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "OpError";
  }
}

function out(text: string): void {
  process.stdout.write(text);
}

function log(message = ""): void {
  process.stderr.write(message + "\n");
}

function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

function checkResult(res: { ok: boolean; code?: string; error?: string }): void {
  if (!res.ok) throw new OpError(res.code ?? "device_error", res.error ?? "operation failed");
}

function expectOf(node: UiNode): Expect {
  return { text: node.text, id: node.id, cls: node.cls, bounds: node.bounds };
}

function boundsFromValue(value: unknown): Bounds | null {
  if (!Array.isArray(value) || value.length !== 4) return null;
  const [l, t, r, b] = value;
  if (typeof l !== "number" || typeof t !== "number" || typeof r !== "number" || typeof b !== "number") {
    return null;
  }
  return [l, t, r, b];
}

function clickedFromValue(value: unknown): Clicked | null {
  if (!value || typeof value !== "object") return null;
  const clicked = (value as Record<string, unknown>).clicked;
  if (!clicked || typeof clicked !== "object") return null;
  const rec = clicked as Record<string, unknown>;
  const bounds = boundsFromValue(rec.bounds);
  if (typeof rec.key !== "string" || typeof rec.text !== "string" || !bounds) return null;
  return { key: rec.key, text: rec.text, bounds, byCoord: rec.byCoord === true };
}

function reportClick(value: unknown): void {
  const clicked = clickedFromValue(value);
  if (!clicked) {
    log("clicked");
    return;
  }
  log(`clicked ${clicked.key} ${JSON.stringify(clicked.text)} at [${clicked.bounds.join(",")}]${clicked.byCoord ? " (coordinate)" : ""}`);
}

function appsFromValue(value: unknown): AppInfo[] {
  if (!value || typeof value !== "object") throw new OpError("bad_response", "apps op returned malformed value");
  const raw = (value as Record<string, unknown>).apps;
  if (!Array.isArray(raw)) throw new OpError("bad_response", "apps op returned no app list");
  const apps: AppInfo[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.pkg !== "string") continue;
    apps.push({ pkg: rec.pkg, label: typeof rec.label === "string" ? rec.label : rec.pkg });
  }
  return apps;
}

function pngFromValue(value: unknown): string {
  if (!value || typeof value !== "object") throw new OpError("bad_response", "screenshot op returned no value");
  const png = (value as Record<string, unknown>).png;
  if (typeof png !== "string" || png === "") throw new OpError("bad_response", "screenshot op returned no png");
  return png;
}

async function dumpTree(client: BridgeClient, opts: { depth?: number; visibleOnly?: boolean } = {}): Promise<TreeInfo> {
  const res = await client.call("tree", opts);
  checkResult(res);
  return treeFromValue(res.value);
}

function noExtra(parsed: ParsedArgv): void {
  assertFlags(parsed.flags, []);
  if (parsed.positionals.length > 0) throw new UsageError(`unexpected argument ${parsed.positionals[0]}`);
}

function resolveSelector(parsed: ParsedArgv, allowedFlags: readonly string[]): { selector: Selector; flags: typeof parsed.flags } {
  const result = parseSelectorInput(parsed.positionals, parsed.flags);
  assertFlags(result.rest, allowedFlags);
  return { selector: result.selector, flags: result.rest };
}

// --- commands -------------------------------------------------------------

async function cmdPair(rest: string[]): Promise<number> {
  const parsed = splitArgv(rest);
  assertFlags(parsed.flags, []);
  if (parsed.positionals.length !== 1) throw new UsageError("pair needs exactly one token");
  saveConfig({ token: parsed.positionals[0] });
  log(`token saved to ${configPath()}`);
  return 0;
}

async function cmdInit(rest: string[]): Promise<number> {
  noExtra(splitArgv(rest));
  saveConfig({ url: DEFAULT_URL, token: "" });
  log(`config created at ${configPath()}`);
  return 0;
}

async function cmdDoctor(rest: string[]): Promise<number> {
  noExtra(splitArgv(rest));
  return runDoctor(clientFromEnv(), loadConfig());
}

async function cmdStatus(rest: string[]): Promise<number> {
  noExtra(splitArgv(rest));
  const health = await clientFromEnv().health();
  const agent = health.agent;
  log(`server   ${health.version}  uptime ${Math.floor(health.uptimeMs / 1000)}s`);
  log(`service  ${agent.connected && agent.ready ? "ready" : "not ready"}`);
  log(`package  ${agent.pkg || "(none)"}`);
  log(`device   sdk ${agent.sdk}  ${agent.model || "(unknown)"}`);
  return agent.connected && agent.ready ? 0 : 3;
}

async function cmdApps(rest: string[]): Promise<number> {
  const parsed = splitArgv(rest);
  assertFlags(parsed.flags, ["json"]);
  if (parsed.positionals.length > 0) throw new UsageError("apps takes no arguments");
  const res = await clientFromEnv().call("apps");
  checkResult(res);
  const apps = appsFromValue(res.value);
  if (hasFlag(parsed.flags, "json")) {
    out(JSON.stringify(apps) + "\n");
  } else {
    for (const app of apps) log(`${app.pkg}\t${app.label}`);
  }
  return 0;
}

async function cmdLaunch(rest: string[]): Promise<number> {
  const parsed = splitArgv(rest);
  assertFlags(parsed.flags, ["timeout"]);
  if (parsed.positionals.length !== 1) throw new UsageError("launch needs exactly one package or label");
  const timeoutMs = numberFlag(parsed.flags, "timeout", 10000);
  if (timeoutMs < 0) throw new UsageError("--timeout must be non-negative");
  const target = parsed.positionals[0];
  const client = clientFromEnv();

  let pkg = target;
  if (!target.includes(".")) {
    const appsRes = await client.call("apps");
    checkResult(appsRes);
    const apps = appsFromValue(appsRes.value);
    const lowered = target.toLowerCase();
    const exact = apps.find((app) => app.label.toLowerCase() === lowered);
    const partial = apps.find((app) => app.label.toLowerCase().includes(lowered));
    const match = exact ?? partial;
    if (!match) throw new OpError("not_found", `no app label matches ${JSON.stringify(target)}`);
    pkg = match.pkg;
  }

  // The bridge enforces timeoutMs device-side; the HTTP deadline must outlast it.
  const res = await client.call("launch", { pkg, timeoutMs }, Math.max(15000, timeoutMs + 2000));
  checkResult(res);
  const value = res.value && typeof res.value === "object" ? (res.value as Record<string, unknown>) : {};
  const ms = typeof value.ms === "number" ? value.ms : res.ms;
  log(`launched ${pkg} in ${ms}ms`);
  return 0;
}

async function cmdTree(rest: string[]): Promise<number> {
  const parsed = splitArgv(rest);
  assertFlags(parsed.flags, ["json", "tree", "flat", "depth", "all"]);
  if (parsed.positionals.length > 0) throw new UsageError("tree takes no positional arguments");
  const depth = intFlag(parsed.flags, "depth");
  const tree = await dumpTree(clientFromEnv(), { depth, visibleOnly: !hasFlag(parsed.flags, "all") });
  if (hasFlag(parsed.flags, "json")) {
    out(JSON.stringify(tree, null, 2) + "\n");
  } else if (hasFlag(parsed.flags, "flat")) {
    out(renderFlat(tree));
  } else {
    log(renderTree(tree).trimEnd());
  }
  return 0;
}

async function cmdFind(rest: string[]): Promise<number> {
  const parsed = splitArgv(rest);
  const { selector, flags } = resolveSelector(parsed, ["all", "json"]);
  if (selector.length === 0) throw new UsageError("find needs a selector");
  const tree = await dumpTree(clientFromEnv());
  const entries = hasFlag(flags, "all") ? AxSelect.find(tree.root, selector) : AxSelect.find(tree.root, selector, { limit: 1 });
  if (hasFlag(flags, "json")) {
    out(JSON.stringify(entries.map((entry) => entry.node), null, 2) + "\n");
  } else {
    for (const entry of entries) log(renderNodeLine(entry));
  }
  if (entries.length === 0) {
    if (!hasFlag(flags, "json")) log("no match");
    return 1;
  }
  return 0;
}

function renderNodeLine(entry: SelectorEntry): string {
  const node = entry.node;
  const label = node.text ? JSON.stringify(node.text) : node.desc ? `~${JSON.stringify(node.desc)}` : "";
  return `${node.key}\t${node.cls}${node.id ? `#${node.id}` : ""}${label ? ` ${label}` : ""}\t[${node.bounds.join(",")}]`;
}

async function cmdClick(rest: string[]): Promise<number> {
  const parsed = splitArgv(rest);
  const { selector, flags } = resolveSelector(parsed, ["long", "timeout", "key", "xy"]);
  const long = hasFlag(flags, "long");
  const key = flagValue(flags, "key");
  const xy = flagValue(flags, "xy");
  const timeoutMs = numberFlag(flags, "timeout", 5000) ?? 5000;
  if (timeoutMs < 0) throw new UsageError("--timeout must be non-negative");
  const client = clientFromEnv();

  if (key !== undefined && xy !== undefined) throw new UsageError("use either --key or --xy");
  if (key !== undefined || xy !== undefined) {
    if (selector.length > 0) throw new UsageError("use either a selector or --key/--xy");
    if (key !== undefined) {
      const res = await client.call("click", { key, long });
      checkResult(res);
      reportClick(res.value);
      return 0;
    }
    const [x, y] = numberList(xy, "xy", 2);
    const res = await client.call("click", { x, y, long });
    checkResult(res);
    reportClick(res.value);
    return 0;
  }
  if (selector.length === 0) throw new UsageError("click needs a selector, --key or --xy");

  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const tree = await dumpTree(client);
    const entry = AxSelect.first(tree.root, selector);
    if (!entry) {
      if (Date.now() >= deadline) throw new OpError("not_found", "no matching node");
      await sleep(120);
      continue;
    }
    const target = AxSelect.clickTarget(entry);
    if (!target) throw new OpError("not_found", "match has no clickable target");
    if (target.byCoord && !target.point) throw new OpError("not_found", "match has no tappable bounds");
    const point = target.point;
    const res = target.byCoord
      ? await client.call("click", { x: point?.[0] ?? 0, y: point?.[1] ?? 0, long })
      : await client.call("click", { key: target.node.key, long, expect: expectOf(target.node) });
    if (res.ok) {
      reportClick(res.value);
      return 0;
    }
    if ((res.code === "stale_key" || res.code === "not_found") && Date.now() < deadline) {
      await sleep(120);
      continue;
    }
    checkResult(res);
  }
}

interface TypeOptions {
  selector: Selector;
  key?: string;
  text: string;
  clear: boolean;
}

async function typeInto(client: BridgeClient, opts: TypeOptions): Promise<number> {
  const deadline = Date.now() + 5000;
  if (opts.key !== undefined) {
    for (;;) {
      const res = await client.call("setText", { key: opts.key, text: opts.text, clear: opts.clear });
      if (res.ok) {
        log(`typed into ${opts.key}`);
        return 0;
      }
      if ((res.code === "stale_key" || res.code === "not_found") && Date.now() < deadline) {
        await sleep(120);
        continue;
      }
      checkResult(res);
    }
  }

  for (;;) {
    const tree = await dumpTree(client);
    const entry = AxSelect.first(tree.root, opts.selector);
    if (!entry) {
      if (Date.now() >= deadline) throw new OpError("not_found", "no matching node");
      await sleep(120);
      continue;
    }
    const editable = AxSelect.editableTarget(entry);
    if (editable) {
      const res = await client.call("setText", { key: editable.key, text: opts.text, clear: opts.clear });
      if (res.ok) {
        log(`typed into ${editable.key}`);
        return 0;
      }
      if ((res.code === "stale_key" || res.code === "not_found") && Date.now() < deadline) {
        await sleep(120);
        continue;
      }
      checkResult(res);
    }

    const target = AxSelect.clickTarget(entry);
    if (!target) throw new OpError("not_found", "match has no clickable target");
    if (target.byCoord && !target.point) throw new OpError("not_found", "match has no tappable bounds");
    const point = target.point;
    const clickArgs = target.byCoord
      ? { x: point?.[0] ?? 0, y: point?.[1] ?? 0 }
      : { key: target.node.key, expect: expectOf(target.node) };
    const clickRes = await client.call("click", clickArgs);
    if (!clickRes.ok) {
      if ((clickRes.code === "stale_key" || clickRes.code === "not_found") && Date.now() < deadline) {
        await sleep(120);
        continue;
      }
      checkResult(clickRes);
    }
    const res = await client.call("setText", { text: opts.text, clear: opts.clear });
    if (res.ok) {
      log("typed into focused input");
      return 0;
    }
    if (res.code === "stale_key" && Date.now() < deadline) {
      await sleep(120);
      continue;
    }
    checkResult(res);
  }
}

async function cmdType(rest: string[]): Promise<number> {
  const parsed = splitArgv(rest);
  // On `type`, --text is the text to type; select the target with other flags.
  const textFlags = parsed.flags.filter((flag) => flag.name === "text");
  const textFlag = textFlags[textFlags.length - 1];
  if (!textFlag) throw new UsageError("type needs --text S");
  if (textFlag.value === true) throw new UsageError("--text needs a value");
  const text = textFlag.value;
  const remaining = parsed.flags.filter((flag) => flag.name !== "text");
  const { selector, flags } = resolveSelector({ ...parsed, flags: remaining }, ["key", "clear"]);
  const key = flagValue(flags, "key");
  const clear = hasFlag(flags, "clear");
  if (key !== undefined && selector.length > 0) throw new UsageError("use either a selector or --key");
  const client = clientFromEnv();
  if (key === undefined && selector.length === 0) {
    // No target: setText without a key applies to the focused editable.
    const res = await client.call("setText", { text, clear });
    checkResult(res);
    log("typed into focused input");
    return 0;
  }
  return typeInto(client, { selector, key, text, clear });
}

async function cmdSwipe(rest: string[]): Promise<number> {
  const parsed = splitArgv(rest);
  assertFlags(parsed.flags, ["ms"]);
  if (parsed.positionals.length !== 4) throw new UsageError("swipe needs X1 Y1 X2 Y2");
  const coords = parsed.positionals.map((part) => {
    const value = Number(part);
    if (!Number.isFinite(value)) throw new UsageError("swipe coordinates must be numbers");
    return value;
  });
  const [x1, y1, x2, y2] = coords;
  if (x1 === undefined || y1 === undefined || x2 === undefined || y2 === undefined) {
    throw new UsageError("swipe needs X1 Y1 X2 Y2");
  }
  const ms = numberFlag(parsed.flags, "ms", 300);
  const res = await clientFromEnv().call("swipe", { x1, y1, x2, y2, ms });
  checkResult(res);
  log(`swiped ${x1},${y1} -> ${x2},${y2} in ${ms}ms`);
  return 0;
}

async function cmdKey(rest: string[]): Promise<number> {
  const parsed = splitArgv(rest);
  assertFlags(parsed.flags, []);
  if (parsed.positionals.length !== 1) throw new UsageError("key needs exactly one key name");
  const name = KEY_NAMES[parsed.positionals[0]];
  if (!name) throw new UsageError(`unknown key ${JSON.stringify(parsed.positionals[0])}`);
  const res = await clientFromEnv().call("key", { name });
  checkResult(res);
  log(`pressed ${name}`);
  return 0;
}

async function cmdShot(rest: string[]): Promise<number> {
  const parsed = splitArgv(rest);
  assertFlags(parsed.flags, ["o", "output"]);
  if (parsed.positionals.length > 0) throw new UsageError("shot takes no positional arguments");
  const file = flagValue(parsed.flags, "output") ?? flagValue(parsed.flags, "o") ?? `axshot-${Date.now()}.png`;
  const res = await clientFromEnv().call("screenshot");
  checkResult(res);
  const png = pngFromValue(res.value);
  writeFileSync(file, Buffer.from(png, "base64"));
  out(file + "\n");
  return 0;
}

async function cmdWatch(rest: string[]): Promise<number> {
  const parsed = splitArgv(rest);
  assertFlags(parsed.flags, ["interval", "json", "count"]);
  if (parsed.positionals.length > 0) throw new UsageError("watch takes no positional arguments");
  const interval = numberFlag(parsed.flags, "interval", 400) ?? 400;
  if (interval < 0) throw new UsageError("--interval must be non-negative");
  const count = intFlag(parsed.flags, "count");
  if (count === 0) throw new UsageError("--count must be at least 1");
  const json = hasFlag(parsed.flags, "json");
  const client = clientFromEnv();

  let since = 0;
  for (;;) {
    const page = await client.events(since, 0);
    since = page.next;
    if (page.events.length === 0) break;
  }
  let tree = await dumpTree(client);

  const onSigint = (): void => {
    process.exit(0);
  };
  process.on("SIGINT", onSigint);
  try {
    log(`watching (since ${since}, interval ${interval}ms)`);
    let changes = 0;
    for (;;) {
      const page = await client.events(since, 25000);
      since = page.next;
      if (page.events.length === 0) {
        await sleep(interval);
        continue;
      }
      for (const event of page.events) {
        if (event.kind !== "ui" && event.kind !== "app") continue;
        const next = await dumpTree(client);
        const diff = diffTrees(tree, next);
        tree = next;
        if (diff.added.length === 0 && diff.removed.length === 0 && diff.changed.length === 0) continue;
        if (json) {
          const payload: Record<string, unknown> = { ts: event.ts, kind: event.kind, event };
          if (diff.added.length > 0) payload.added = diff.added;
          if (diff.removed.length > 0) payload.removed = diff.removed;
          if (diff.changed.length > 0) payload.changed = diff.changed;
          out(JSON.stringify(payload) + "\n");
        } else {
          for (const node of diff.added) log(`+ ${node.key} ${nodeLabel(node)}`);
          for (const node of diff.removed) log(`- ${node.key} ${nodeLabel(node)}`);
          for (const change of diff.changed) log(`~ ${change.key} ${change.before} -> ${change.after}`);
        }
        changes++;
        if (count !== undefined && changes >= count) return 0;
      }
    }
  } finally {
    process.off("SIGINT", onSigint);
  }
}

// --- script runner dispatch ------------------------------------------------
// These three modules are optional parts of the distribution and may be absent;
// static imports would make every command fail to load without them.

interface RunModule {
  runScript(client: BridgeClient, file: string, args: string[]): Promise<number>;
}

interface FlowOptions {
  json: boolean;
  vars: Record<string, string>;
}

interface FlowModule {
  runFlow(client: BridgeClient, file: string, opts: FlowOptions): Promise<number>;
}

interface ReplModule {
  startRepl(client: BridgeClient): Promise<void>;
}

function moduleError(label: string, err: unknown): OpError {
  return new OpError("unsupported", `${label} is unavailable: ${err instanceof Error ? err.message : String(err)}`);
}

async function cmdRun(rest: string[]): Promise<number> {
  const parsed = splitArgv(rest);
  assertFlags(parsed.flags, []);
  const file = parsed.positionals[0];
  if (!file) throw new UsageError("run needs a script file");
  const args = parsed.positionals.slice(1);
  let mod: RunModule;
  try {
    mod = (await import("./run.ts")) as unknown as RunModule;
  } catch (err) {
    throw moduleError("ax run", err);
  }
  if (typeof mod.runScript !== "function") throw new OpError("unsupported", "run.ts does not export runScript");
  const code = await mod.runScript(clientFromEnv(), file, args);
  return Number.isInteger(code) ? code : 0;
}

async function cmdFlow(rest: string[]): Promise<number> {
  const parsed = splitArgv(rest);
  assertFlags(parsed.flags, ["json", "var"]);
  const positionals = parsed.positionals[0] === "run" ? parsed.positionals.slice(1) : parsed.positionals;
  const file = positionals[0];
  if (!file) throw new UsageError("flow needs a flow file");
  if (positionals.length > 1) throw new UsageError(`unexpected argument ${positionals[1]}`);
  const vars: Record<string, string> = {};
  for (const item of flagValues(parsed.flags, "var")) {
    const eq = item.indexOf("=");
    if (eq <= 0) throw new UsageError(`--var expects k=v, got ${JSON.stringify(item)}`);
    vars[item.slice(0, eq)] = item.slice(eq + 1);
  }
  let mod: FlowModule;
  try {
    mod = (await import("./flow.ts")) as unknown as FlowModule;
  } catch (err) {
    throw moduleError("ax flow", err);
  }
  if (typeof mod.runFlow !== "function") throw new OpError("unsupported", "flow.ts does not export runFlow");
  const code = await mod.runFlow(clientFromEnv(), file, { json: hasFlag(parsed.flags, "json"), vars });
  return Number.isInteger(code) ? code : 0;
}

async function cmdShell(rest: string[]): Promise<number> {
  const parsed = splitArgv(rest);
  noExtra(parsed);
  let mod: ReplModule;
  try {
    mod = (await import("./repl.ts")) as unknown as ReplModule;
  } catch (err) {
    throw moduleError("ax shell", err);
  }
  if (typeof mod.startRepl !== "function") throw new OpError("unsupported", "repl.ts does not export startRepl");
  await mod.startRepl(clientFromEnv());
  return 0;
}

// --- dispatch and exit mapping -------------------------------------------

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === "help" || command === "--help" || command === "-h") {
    out(USAGE + "\n");
    return command ? 0 : 2;
  }
  switch (command) {
    case "pair":
      return cmdPair(rest);
    case "init":
      return cmdInit(rest);
    case "doctor":
      return cmdDoctor(rest);
    case "status":
      return cmdStatus(rest);
    case "apps":
      return cmdApps(rest);
    case "launch":
      return cmdLaunch(rest);
    case "tree":
      return cmdTree(rest);
    case "find":
      return cmdFind(rest);
    case "click":
      return cmdClick(rest);
    case "type":
      return cmdType(rest);
    case "swipe":
      return cmdSwipe(rest);
    case "key":
      return cmdKey(rest);
    case "shot":
      return cmdShot(rest);
    case "watch":
      return cmdWatch(rest);
    case "run":
      return cmdRun(rest);
    case "flow":
      return cmdFlow(rest);
    case "shell":
      return cmdShell(rest);
    default:
      throw new UsageError(`unknown command ${JSON.stringify(command)}`);
  }
}

function bridgeExit(err: BridgeError): number {
  if (err.code === "unauthorized") {
    log("ax: unauthorized: the bridge rejected the token");
    log("hint: copy the token shown in axbridge and run `ax pair <token>` (or set AX_TOKEN)");
    return 3;
  }
  if (err.code === "unreachable" || err.code === "no_bridge") {
    if (/timed? ?out|timeout/i.test(err.message)) {
      log(`ax: timeout: ${err.message}`);
      return 4;
    }
    log(`ax: unreachable: ${err.message}`);
    return 3;
  }
  log(`ax: ${err.code}: ${err.message}`);
  return 1;
}

function fatal(err: unknown): number {
  if (err instanceof UsageError) {
    log(`ax: ${err.message}`);
    log();
    log(USAGE);
    return 2;
  }
  if (err instanceof OpError) {
    log(`ax: ${err.code}: ${err.message}`);
    return err.code === "timeout" ? 4 : 1;
  }
  if (err instanceof BridgeError) return bridgeExit(err);
  log(`ax: ${err instanceof Error ? err.message : String(err)}`);
  return 1;
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    process.exitCode = fatal(err);
  });
