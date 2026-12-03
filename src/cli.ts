#!/usr/bin/env bun
// ax — Termux CLI for the axbridge accessibility bridge. Protocol: docs/PROTOCOL.md.
// Human output goes to stderr; machine output (--json) goes to stdout.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  type Flag,
  type ParsedArgv,
} from "./args.ts";
import { BridgeClient, BridgeError, clientFromEnv } from "./client.ts";
import { DEFAULT_URL, configPath, loadConfig, readConfig, saveConfig } from "./config.ts";
import { defaultApkPath, loadApkIndex, translatePhrase } from "./apk.ts";
import { runConnect, runDoctor } from "./doctor.ts";
import {
  OpError,
  act,
  appsFromValue,
  batch,
  checkResult,
  clickXY,
  clipboard,
  currentApp,
  disableBridge,
  dumpTree,
  expectOf,
  findByGid,
  findBySid,
  gesture,
  idle,
  inputLock,
  launchApp,
  pressKey,
  screenshot,
  scrollUntil,
  sleep,
  swipe,
  treeQuery,
  typeText,
  waitForSelector,
  windows,
  withLock,
  type ClickedResult,
  type CropRect,
} from "./ops.ts";
import { diffTrees, nodeLabel, renderTree } from "./render.ts";
import { analyzeScreen, renderAnalyze } from "./analyze.ts";
import { doPublic, runDo, summarizeDo, type DoResult, type UntilCondition } from "./do.ts";
import { AmbiguousError, candidateViews, failureShotFile, resolveCandidates } from "./recover.ts";
import { SCHEMA, canonicalCode, exitCodeFor } from "./schema.ts";
import {
  buildGraph,
  exportGraphDot,
  exportGraphMermaid,
  findInGraph,
  listGraphs,
  listScreens,
  loadGraphByKeys,
  pathToFlow,
  pruneGraphs,
  resolveAppVersion,
  shortestPath,
  showScreen,
} from "./graph.ts";
import { buildScreen, renderScreen, toBriefNode } from "./screen.ts";
import { sanitizeDeviceText } from "./safety.ts";
import { AxSelect, shorthandSelector, treeContainsText } from "./select.ts";
import type {
  ActAction,
  ActArgs,
  ActResult,
  ActVerify,
  BatchStep,
  BatchStepResult,
  Bounds,
  Clicked,
  Condition,
  Event,
  Flow,
  FlowStep,
  GraphFile,
  KeyName,
  LockState,
  ScrollDirection,
  ScrollUntilArgs,
  Selector,
  TreeInfo,
  UiNode,
} from "./types.ts";

const USAGE_HEADER = "ax — control an Android app through the axbridge accessibility service";

const USAGE_FOOTER = `Act targets: --node <tree key> | --sid <sid> | --gid G | --text S | --desc S | --id S | --cls S | --at x,y
Act actions: click long type swipe key scroll check uncheck imeEnter paste copy cut focus wait gesture
  type: --value S [--clear]; key: --name K
  scroll: --direction up|down|left|right
  swipe: --direction up|down|left|right | --from x,y --to x,y
  gesture: --path "x,y;x,y;..." [--ms N]
  wait: target selector or --gid (waits until it appears)
Act verify: --gone <key> --gone-gid G --appear S --verify-pkg P [--timeout 5000]; failure exits 5
Key names: back home recents notifications quickSettings powerDialog splitScreen volumeUp volumeDown
Exit codes: 0 ok, 1 device/op error, 2 usage, 3 bridge unreachable/service off, 4 timeout, 5 assertion failed`;

/** Rendered from SCHEMA so `ax help` cannot drift from the command catalog. */
function renderUsage(): string {
  const lines = [USAGE_HEADER, ""];
  for (const command of SCHEMA.commands) {
    lines.push(`  ${command.usage.split("\n").join("\n  ")}`);
    lines.push(`    ${command.summary}`);
  }
  lines.push("", USAGE_FOOTER);
  return lines.join("\n");
}

const USAGE = renderUsage();

async function cmdApk(rest: string[]): Promise<number> {
  const parsed = splitArgv(rest);
  assertCommandFlags("apk", parsed.flags);
  const [sub, pkg, text] = parsed.positionals;
  if (sub === undefined || pkg === undefined) {
    throw new UsageError("usage: ax apk index <pkg> [--apk PATH] | ax apk translate <pkg> <text>");
  }
  const opts = {
    ...(flagValue(parsed.flags, "apk") === undefined ? {} : { apk: flagValue(parsed.flags, "apk") }),
    ...(flagValue(parsed.flags, "adb") === undefined ? {} : { adb: flagValue(parsed.flags, "adb") }),
    refresh: hasFlag(parsed.flags, "refresh"),
  };
  if (sub === "index") {
    const index = loadApkIndex(pkg, opts);
    if (hasFlag(parsed.flags, "json")) {
      out(JSON.stringify({
        ok: true,
        pkg: index.pkg,
        versionCode: index.versionCode,
        versionName: index.versionName,
        apkPath: index.apkPath,
        resources: index.resources.length,
        index: defaultApkPath(pkg).replace(/base\.apk$/, "index.json"),
      }) + "\n");
    } else {
      log(`indexed ${index.pkg} ${index.versionName} (${index.versionCode}), ${index.resources.length} string resources`);
      log(defaultApkPath(pkg).replace(/base\.apk$/, "index.json"));
    }
    return 0;
  }
  if (sub === "translate") {
    if (text === undefined) throw new UsageError("usage: ax apk translate <pkg> <text>");
    const index = loadApkIndex(pkg, opts);
    const candidates = translatePhrase(index, text);
    if (hasFlag(parsed.flags, "json")) {
      out(JSON.stringify({ ok: true, pkg: index.pkg, text, candidates }) + "\n");
    } else if (candidates.length === 0) {
      log(`no resource string matched ${JSON.stringify(text)}`);
    } else {
      for (const candidate of candidates) log(`${candidate.text}\t(${candidate.locale || "default"}, ${candidate.name})`);
    }
    return 0;
  }
  throw new UsageError(`unknown apk subcommand: ${sub}`);
}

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

function out(text: string): void {
  process.stdout.write(text);
}

function log(message = ""): void {
  process.stderr.write(message + "\n");
}

// Set from raw argv so fatal() can emit a JSON error document. Tokens after
// `--` belong to `ax script`'s script, not to the CLI.
let jsonOutput = false;

/** True when a JSON-capable command actually parsed `--json` or `--brief`. */
function wantsJsonOutput(argv: string[]): boolean {
  const command = argv[0];
  const entry = SCHEMA.commands.find((candidate) => candidate.name === command);
  if (!entry || !entry.flags.some((flag) => flag.name === "json" || flag.name === "brief")) return false;
  try {
    const { flags } = splitArgv(argv.slice(1));
    return flags.some((flag) => flag.name === "json" || flag.name === "brief");
  } catch {
    return false;
  }
}

/** Flags the catalog declares for `command`; a missing command is a coding error. */
function schemaFlagNames(command: string): readonly string[] {
  const entry = SCHEMA.commands.find((candidate) => candidate.name === command);
  if (!entry) throw new Error(`schema has no ${JSON.stringify(command)} command`);
  return entry.flags.map((flag) => flag.name);
}

/** Rejects flags the catalog does not declare; `allowed` narrows a subcommand. */
function assertCommandFlags(command: string, flags: Flag[], allowed?: readonly string[]): void {
  assertFlags(flags, allowed ?? schemaFlagNames(command));
}

function noExtra(command: string, parsed: ParsedArgv): void {
  assertCommandFlags(command, parsed.flags);
  if (parsed.positionals.length > 0) throw new UsageError(`unexpected argument ${parsed.positionals[0]}`);
}

// --- commands -------------------------------------------------------------

async function cmdPair(rest: string[]): Promise<number> {
  const parsed = splitArgv(rest);
  assertCommandFlags("pair", parsed.flags);
  if (parsed.positionals.length !== 1) throw new UsageError("pair needs exactly one token");
  const token = parsed.positionals[0].trim().toLowerCase();
  if (!/^[0-9a-f]{16}$/.test(token)) {
    throw new UsageError("pair token must be 16 hexadecimal characters (copy it from axbridge)");
  }
  saveConfig({ token });
  log(`token saved to ${configPath()}`);
  return 0;
}

async function cmdInit(rest: string[]): Promise<number> {
  const parsed = splitArgv(rest);
  assertCommandFlags("init", parsed.flags);
  if (parsed.positionals.length > 0) throw new UsageError(`unexpected argument ${parsed.positionals[0]}`);
  const force = hasFlag(parsed.flags, "force");
  let file: Record<string, unknown> = {};
  try {
    const raw: unknown = JSON.parse(readFileSync(configPath(), "utf8"));
    if (raw && typeof raw === "object") file = raw as Record<string, unknown>;
  } catch {
    // Missing or malformed config: nothing to protect.
  }
  const token = typeof file.token === "string" ? file.token : "";
  if (token !== "" && !force) {
    throw new UsageError(`config at ${configPath()} already has a token; use --force to replace it`);
  }
  saveConfig({ url: DEFAULT_URL, token: "" });
  log(`config created at ${configPath()}`);
  return 0;
}

const MAX_GRAPH_AGE_MS = 3650 * 86_400_000;

const GRAPH_FLAG_TOKENS = new Set(
  (SCHEMA.commands.find((command) => command.name === "graph")?.flags ?? []).map((flag) => `--${flag.name}`),
);
GRAPH_FLAG_TOKENS.add("--help");
GRAPH_FLAG_TOKENS.add("-h");

/** `--older-than` is milliseconds bare, or suffixed Nd/Nh/Nm/Nms. */
function graphAgeMs(raw: string): number {
  const match = /^(\d+(?:\.\d+)?)(ms|d|h|m)?$/i.exec(raw.trim());
  if (!match) throw new UsageError("--older-than expects milliseconds or Nd/Nh/Nm/Nms");
  const factor = { ms: 1, d: 86_400_000, h: 3_600_000, m: 60_000 }[
    (match[2]?.toLowerCase() ?? "ms") as "ms" | "d" | "h" | "m"
  ];
  const ms = Number(match[1]) * factor;
  if (!Number.isFinite(ms) || ms > MAX_GRAPH_AGE_MS || !Number.isSafeInteger(Math.round(ms))) {
    throw new UsageError("--older-than is too large (max 3650d)");
  }
  return Math.round(ms);
}

/** Non-empty flag value; blank values and swallowed flags are usage errors. */
function graphFlag(parsed: ParsedArgv, name: string): string | undefined {
  const value = flagValue(parsed.flags, name);
  if (value === undefined) return undefined;
  if (value.trim() === "" || GRAPH_FLAG_TOKENS.has(value.split("=")[0] ?? value)) {
    throw new UsageError(`--${name} needs a value`);
  }
  return value;
}

interface GraphKeys {
  device: string;
  pkg: string;
  /** Device key resolved from the live bridge; only then is a version trusted. */
  liveDevice?: string;
}

/** Reads a graph, resolving appVersion only for a device discovered live. */
async function loadGraphForRead(keys: GraphKeys): Promise<GraphFile> {
  let appVersion: string | undefined;
  if (keys.liveDevice !== undefined && keys.liveDevice === keys.device) {
    try {
      appVersion = await resolveAppVersion(clientFromEnv(), keys.pkg, { timeoutMs: 600 });
    } catch {
      appVersion = undefined;
    }
  }
  return loadGraphByKeys(keys.device, keys.pkg, appVersion === undefined ? {} : { appVersion });
}

/** Device key from a live bridge; auth/timeouts propagate, offline returns undefined. */
async function resolveLiveGraphDevice(client: BridgeClient): Promise<string | undefined> {
  let health;
  try {
    health = await client.health(600);
  } catch (err) {
    if (err instanceof BridgeError) {
      const code = canonicalCode(err.code);
      if (code === "unauthorized") throw err;
      if (code === "unreachable" || code === "no_bridge") {
        if (exitCodeFor(err.code, err.message) !== 4 && !/timed?\s*out|timeout/i.test(err.message)) return undefined;
      }
    }
    throw err;
  }
  const agent = health.agent;
  const brand = typeof agent.brand === "string" && agent.brand !== "" ? agent.brand : agent.manufacturer;
  const model = typeof agent.model === "string" ? agent.model : "";
  const sdk = typeof agent.sdk === "number" && Number.isFinite(agent.sdk) ? `sdk${agent.sdk}` : "";
  const key = [brand, model, sdk].filter((part) => typeof part === "string" && part !== "").join("-");
  const cleaned = key.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "");
  return cleaned === "" ? undefined : cleaned.slice(0, 80).replace(/[-.]+$/g, "") || undefined;
}

/**
 * Resolves `(device, pkg)` offline from flags and recorded graphs, contacting
 * the bridge only when the device or foreground app is not derivable locally.
 */
async function resolveGraphKeys(parsed: ParsedArgv): Promise<GraphKeys> {
  const app = graphFlag(parsed, "app");
  const deviceFlag = graphFlag(parsed, "device");
  // Both supplied: never touch the bridge, so explicit offline reads stay offline.
  if (app !== undefined && deviceFlag !== undefined) return { device: deviceFlag, pkg: app };
  const entries = listGraphs();
  if (app !== undefined) {
    const candidates = entries
      .filter((entry) => entry.pkg === app)
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const latest = candidates[0];
    if (latest !== undefined) {
      let live: string | undefined;
      try {
        live = await resolveLiveGraphDevice(clientFromEnv());
      } catch {
        live = undefined;
      }
      const matched = live === undefined ? undefined : candidates.find((entry) => entry.device === live);
      return matched !== undefined
        ? { device: matched.device, pkg: app, liveDevice: live }
        : { device: latest.device, pkg: app };
    }
    const live = await resolveLiveGraphDevice(clientFromEnv());
    const device = live ?? "default";
    return live === undefined ? { device, pkg: app } : { device, pkg: app, liveDevice: live };
  }
  if (deviceFlag !== undefined) {
    const forDevice = entries.filter((entry) => entry.device === deviceFlag);
    const only = forDevice[0];
    if (only !== undefined && forDevice.length === 1) return { device: deviceFlag, pkg: only.pkg };
  }
  const client = clientFromEnv();
  const pkg = (await currentApp(client)).pkg;
  if (deviceFlag !== undefined) return { device: deviceFlag, pkg };
  const live = await resolveLiveGraphDevice(client);
  const device = live ?? "default";
  return live === undefined ? { device, pkg } : { device, pkg, liveDevice: live };
}

async function cmdGraph(rest: string[]): Promise<number> {
  const parsed = splitArgv(rest);
  assertCommandFlags("graph", parsed.flags);
  const sub = parsed.positionals[0];
  const json = hasFlag(parsed.flags, "json");
  const accept = (allowed: readonly string[]): void => {
    for (const flag of parsed.flags) {
      if (!allowed.includes(flag.name)) {
        throw new UsageError(`graph ${sub} does not accept --${flag.name}`);
      }
    }
  };
  const noExtra = (maxPositionals: number): void => {
    const extra = parsed.positionals[maxPositionals + 1];
    if (extra !== undefined) throw new UsageError(`unexpected argument ${extra}`);
  };
  const READ_FLAGS = ["app", "device", "json"] as const;

  if (sub === "screens") {
    accept(READ_FLAGS);
    noExtra(0);
    const keys = await resolveGraphKeys(parsed);
    const { device, pkg } = keys;
    const graph = await loadGraphForRead(keys);
    const screens = listScreens(graph);
    if (json) out(JSON.stringify({ ok: true, device, pkg, screens }) + "\n");
    else if (screens.length === 0) {
      log(`no screens for ${sanitizeDeviceText(pkg)} on ${sanitizeDeviceText(device)}`);
    } else {
      for (const screen of screens) {
        const activity = screen.activity === "" ? "-" : sanitizeDeviceText(screen.activity);
        log(`${sanitizeDeviceText(screen.id)}  ${activity}  nodes=${screen.nodes.length}  labels=${screen.labels.length}  seen=${screen.seen}`);
      }
    }
    return 0;
  }

  if (sub === "show") {
    accept(READ_FLAGS);
    noExtra(1);
    const screenId = parsed.positionals[1];
    if (screenId === undefined) throw new UsageError("graph show needs a screen id");
    const keys = await resolveGraphKeys(parsed);
    const { device, pkg } = keys;
    const screen = showScreen(await loadGraphForRead(keys), screenId);
    if (screen === undefined) {
      throw new OpError("not_found", `no screen ${sanitizeDeviceText(screenId)} for ${sanitizeDeviceText(pkg)} on ${sanitizeDeviceText(device)}`);
    }
    if (json) out(JSON.stringify({ ok: true, device, pkg, screen }) + "\n");
    else {
      const activity = screen.activity === "" ? "-" : sanitizeDeviceText(screen.activity);
      log(`${sanitizeDeviceText(screen.id)}  ${activity}  fingerprint=${sanitizeDeviceText(screen.fingerprint)}`);
      for (const node of screen.nodes) {
        const id = node.id === "" ? "" : ` id=${sanitizeDeviceText(node.id)}`;
        const label = node.label === undefined ? "" : ` ${sanitizeDeviceText(node.label)}`;
        const depth = Math.max(0, Math.min(20, Math.trunc(node.depth)));
        log(`${"  ".repeat(depth)}${sanitizeDeviceText(node.role)} ${sanitizeDeviceText(node.gid)}${id}${label}`);
      }
    }
    return 0;
  }

  if (sub === "find") {
    accept(READ_FLAGS);
    noExtra(1);
    const query = parsed.positionals[1];
    if (query === undefined || query.trim() === "") throw new UsageError("graph find needs a query");
    const keys = await resolveGraphKeys(parsed);
    const { device, pkg } = keys;
    const hits = findInGraph(await loadGraphForRead(keys), query);
    if (json) out(JSON.stringify({ ok: true, device, pkg, hits }) + "\n");
    else if (hits.length === 0) log(`no matches for ${JSON.stringify(query)} in ${sanitizeDeviceText(pkg)}`);
    else {
      for (const hit of hits) {
        const node = hit.node;
        const match = node === undefined
          ? "(screen)"
          : `${sanitizeDeviceText(node.role)} ${sanitizeDeviceText(node.gid)}${node.id === "" ? "" : ` id=${sanitizeDeviceText(node.id)}`}${node.label === undefined ? "" : ` ${sanitizeDeviceText(node.label)}`}`;
        log(`${sanitizeDeviceText(hit.screenId)}  ${sanitizeDeviceText(hit.matched)}  ${match}`);
      }
    }
    return 0;
  }

  if (sub === "path") {
    accept(["app", "device", "from", "emit-flow", "json"]);
    noExtra(1);
    const target = parsed.positionals[1];
    if (target === undefined || target.trim() === "") throw new UsageError("graph path needs a target screen id or query");
    const from = graphFlag(parsed, "from");
    if (from === undefined) throw new UsageError("graph path needs --from <screen-id>");
    const emitFlow = hasFlag(parsed.flags, "emit-flow");
    const keys = await resolveGraphKeys(parsed);
    const { device, pkg } = keys;
    const graph = await loadGraphForRead(keys);
    if (showScreen(graph, from) === undefined) {
      throw new OpError("not_found", `no screen ${sanitizeDeviceText(from)} for ${sanitizeDeviceText(pkg)} on ${sanitizeDeviceText(device)}`);
    }
    const steps = shortestPath(graph, from, target);
    const message = `no verified path from ${sanitizeDeviceText(from)} to ${JSON.stringify(target)}`;
    if (steps === null) {
      if (json) {
        out(JSON.stringify({ ok: false, code: "not_found", error: message, found: false }) + "\n");
        return 1;
      }
      throw new OpError("not_found", message);
    }
    const flow = emitFlow ? pathToFlow(graph, steps) : undefined;
    if (json) {
      out(JSON.stringify({ ok: true, found: true, device, pkg, from, target, steps, ...(flow ? { flow } : {}) }) + "\n");
    } else if (emitFlow && flow) {
      out(JSON.stringify(flow, null, 2) + "\n");
    } else if (steps.length === 0) {
      log(`already at ${sanitizeDeviceText(from)}`);
    } else {
      steps.forEach((step, index) => {
        const guards = step.guards.length === 0
          ? ""
          : `  guards=${step.guards.map(sanitizeDeviceText).join(",")}`;
        log(`${index + 1}. ${step.action.kind} ${sanitizeDeviceText(step.from)} -> ${sanitizeDeviceText(step.to)}${guards}`);
      });
    }
    return 0;
  }

  if (sub === "export") {
    accept(["app", "device", "format", "o", "output", "json"]);
    noExtra(0);
    const format = (flagValue(parsed.flags, "format") ?? "mermaid").toLowerCase();
    if (format !== "mermaid" && format !== "dot") {
      throw new UsageError(`--format expects mermaid or dot, got ${JSON.stringify(format)}`);
    }
    const outPath = flagValue(parsed.flags, "output") ?? flagValue(parsed.flags, "o");
    if (outPath === "") throw new UsageError("--output needs a path");
    const keys = await resolveGraphKeys(parsed);
    const { device, pkg } = keys;
    const graph = await loadGraphForRead(keys);
    const content = format === "dot" ? exportGraphDot(graph) : exportGraphMermaid(graph);
    if (outPath !== undefined) writeFileSync(outPath, content, "utf8");
    if (json) out(JSON.stringify({ ok: true, device, pkg, format, ...(outPath ? { path: outPath } : {}), content }) + "\n");
    else if (outPath !== undefined) log(`wrote ${outPath}`);
    else out(content);
    return 0;
  }
  if (sub === "prune") {
    accept(["app", "device", "older-than", "json"]);
    noExtra(0);
    const older = flagValue(parsed.flags, "older-than");
    if (older === "") throw new UsageError("--older-than needs a value");
    const deviceKey = graphFlag(parsed, "device");
    const pkg = graphFlag(parsed, "app");
    const result = pruneGraphs({
      ...(deviceKey === undefined ? {} : { deviceKey }),
      ...(pkg === undefined ? {} : { pkg }),
      ...(older === undefined ? {} : { olderThanMs: graphAgeMs(older) }),
    });
    const errors = result.errors ?? [];
    if (json) {
      out(JSON.stringify({
        ...result,
        ok: errors.length === 0,
        ...(errors.length === 0 ? {} : { code: "internal", error: errors.join("; ") }),
      }) + "\n");
    } else {
      log(`pruned ${result.files} graph(s): ${result.removedScreens} screens, ${result.removedEdges} edges, ${result.removedFiles} file(s)`);
      for (const error of errors) log(`  ${sanitizeDeviceText(error)}`);
    }
    return errors.length === 0 ? 0 : 1;
  }

  if (sub === "build") {
    accept(["app", "device", "max-screens", "max-actions", "timeout", "allow-toggles", "persist-labels", "json"]);
    noExtra(1);
    const appFlag = graphFlag(parsed, "app");
    const positional = parsed.positionals[1];
    if (positional !== undefined && appFlag !== undefined && positional !== appFlag) {
      throw new UsageError("graph build: positional app and --app disagree");
    }
    const app = positional ?? appFlag;
    const deviceKey = graphFlag(parsed, "device");
    const maxScreens = intFlag(parsed.flags, "max-screens", 20) ?? 20;
    if (maxScreens < 1) throw new UsageError("--max-screens must be >= 1");
    const maxActions = intFlag(parsed.flags, "max-actions", 60) ?? 60;
    if (maxActions < 1) throw new UsageError("--max-actions must be >= 1");
    const timeoutMs = intFlag(parsed.flags, "timeout", 60000) ?? 60000;
    if (timeoutMs < 1) throw new UsageError("--timeout must be >= 1");
    const warnings: string[] = [];
    const result = await buildGraph(clientFromEnv(), {
      ...(app === undefined ? {} : { app }),
      ...(deviceKey === undefined ? {} : { deviceKey }),
      maxScreens,
      maxActions,
      timeoutMs,
      allowToggles: hasFlag(parsed.flags, "allow-toggles"),
      persistLabels: hasFlag(parsed.flags, "persist-labels"),
      onWarn: (message) => warnings.push(message),
    });
    if (!result.saved) {
      result.failures.push({ reason: "graph file was not written" });
      for (const warning of warnings) result.failures.push({ reason: warning });
    }
    if (json) out(JSON.stringify({ ok: result.saved, ...result }) + "\n");
    else {
      log(`built ${sanitizeDeviceText(result.pkg) || "(unknown)"}: ${result.screens} screens, ${result.edges} edges, ${result.skipped} skipped`);
      for (const failure of result.failures) {
        const target = failure.label === undefined ? "" : ` ${sanitizeDeviceText(failure.label)}`;
        log(`  ${sanitizeDeviceText(failure.reason)}${target}`);
      }
      if (!result.saved) log("graph: not saved");
    }
    return result.saved ? 0 : 1;
  }

  if (sub === undefined) throw new UsageError("graph needs screens, show, find, path, export, prune, or build");
  throw new UsageError(`graph expects screens, show, find, path, export, prune, or build, got ${JSON.stringify(sub)}`);
}

async function cmdConnect(rest: string[]): Promise<number> {
  const parsed = splitArgv(rest);
  assertCommandFlags("connect", parsed.flags);
  if (parsed.positionals.length > 0) throw new UsageError(`unexpected argument ${parsed.positionals[0]}`);
  const url = flagValue(parsed.flags, "url");
  const adbSerial = flagValue(parsed.flags, "adb");
  const installPath = flagValue(parsed.flags, "install");
  const result = await runConnect(readConfig(), {
    ...(url === undefined ? {} : { url }),
    ...(adbSerial === undefined ? {} : { adbSerial }),
    ...(installPath === undefined ? {} : { installPath }),
    enableService: hasFlag(parsed.flags, "enable-service"),
  });
  if (hasFlag(parsed.flags, "json")) {
    out(JSON.stringify({ ok: true, ...result }) + "\n");
  } else {
    const device = result.device === undefined ? "" : ` ${result.device}`;
    log(`connected ${result.url} (${result.via}${device})`);
  }
  return 0;
}

async function cmdDoctor(rest: string[]): Promise<number> {
  const parsed = splitArgv(rest);
  assertCommandFlags("doctor", parsed.flags);
  if (parsed.positionals.length > 0) throw new UsageError("doctor takes no arguments");
  const lines: string[] = [];
  const result = await runDoctor(clientFromEnv(), loadConfig(), { line: (message) => lines.push(message) }, {
    fixCommands: hasFlag(parsed.flags, "fix-commands"),
  });
  for (const line of lines) log(line);
  if (hasFlag(parsed.flags, "json")) {
    const doc: Record<string, unknown> = { ok: result.code === 0, exitCode: result.code, checks: lines };
    if (hasFlag(parsed.flags, "fix-commands")) doc.fixCommands = result.fixCommands;
    out(JSON.stringify(doc) + "\n");
  }
  return result.code;
}

async function cmdStatus(rest: string[]): Promise<number> {
  const parsed = splitArgv(rest);
  assertCommandFlags("status", parsed.flags);
  if (parsed.positionals.length > 0) throw new UsageError("status takes no arguments");
  const health = await clientFromEnv().health();
  const agent = health.agent;
  const apkTag = typeof health.appVersion === "string" && health.appVersion !== "" ? `  apk ${health.appVersion}` : "";
  log(`server   ${health.version}${apkTag}  uptime ${Math.floor(health.uptimeMs / 1000)}s`);
  log(`service  ${agent.connected && agent.ready ? "ready" : "not ready"}`);
  log(`package  ${agent.pkg || "(none)"}`);
  log(`device   sdk ${agent.sdk}  ${agent.model || "(unknown)"}`);
  const overlay = typeof health.overlay === "boolean" ? (health.overlay ? "granted" : "not granted") : "unknown";
  const foreground = typeof health.foreground === "boolean" ? (health.foreground ? "on" : "off") : "unknown";
  log(`overlay  ${overlay}  foreground ${foreground}`);
  const notifications = health.notifications;
  if (notifications && typeof notifications === "object") {
    const importance = typeof notifications.importanceName === "string"
      ? notifications.importanceName
      : "unknown";
    const channel = notifications.channel === false ? "missing" : importance;
    log(`notify   ${notifications.enabled ? "enabled" : "disabled"} channel=${channel}`);
  }
  const code = agent.connected && agent.ready ? 0 : 3;
  if (hasFlag(parsed.flags, "json")) {
    out(
      JSON.stringify({
        ok: code === 0,
        version: health.version,
        ...(typeof health.appVersion === "string" && health.appVersion !== "" ? { appVersion: health.appVersion } : {}),
        ...(typeof health.appVersionCode === "number" ? { appVersionCode: health.appVersionCode } : {}),
        uptimeMs: health.uptimeMs,
        service: { connected: agent.connected, ready: agent.ready },
        package: agent.pkg,
        device: { sdk: agent.sdk, model: agent.model },
        overlay: typeof health.overlay === "boolean" ? health.overlay : null,
        foreground: typeof health.foreground === "boolean" ? health.foreground : null,
        notifications: notifications ?? null,
      }) + "\n",
    );
  }
  return code;
}

async function cmdDisable(rest: string[]): Promise<number> {
  const parsed = splitArgv(rest);
  assertCommandFlags("disable", parsed.flags);
  if (parsed.positionals.length > 0) throw new UsageError("disable takes no arguments");
  const json = hasFlag(parsed.flags, "json");
  const client = clientFromEnv();
  const started = Date.now();
  let pkg = "";
  try {
    await disableBridge(client);
  } catch (err) {
    // Only a transport failure means the bridge was already off; a rejected
    // token is a real error, not proof that automation stopped.
    if (
      err instanceof BridgeError &&
      err.code === "unreachable" &&
      !/timed? ?out|timeout|abort/i.test(err.message)
    ) {
      const ms = Date.now() - started;
      if (json) out(JSON.stringify({ ok: true, off: true, ms }) + "\n");
      else log("bridge already off");
      return 0;
    }
    if (err instanceof BridgeError && err.code === "unauthorized") {
      if (json) {
        out(JSON.stringify({ ok: false, off: false, code: "unauthorized", error: err.message }) + "\n");
      } else {
        log("ax: unauthorized: the bridge rejected the token");
        log("hint: copy the token shown in axbridge and run `ax pair <token>` (or set AX_TOKEN)");
      }
      return 3;
    }
    throw err;
  }
  // The response is flushed before the device closes the port; poll /health in
  // short probes so one HTTP timeout cannot consume the whole 3 s budget.
  const deadline = Date.now() + 3000;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    try {
      const health = await client.health(Math.min(remaining, 750));
      if (health.agent.pkg) pkg = health.agent.pkg;
    } catch (err) {
      if (
        err instanceof BridgeError &&
        err.code === "unreachable" &&
        !/timed? ?out|timeout|abort/i.test(err.message)
      ) {
        const ms = Date.now() - started;
        if (json) out(JSON.stringify({ ok: true, off: true, ...(pkg ? { pkg } : {}), ms }) + "\n");
        else log(`bridge off${pkg ? ` (was ${pkg})` : ""} after ${ms}ms`);
        return 0;
      }
      // Still answering (e.g. 401) or a timeout: not proof of shutdown.
      if (err instanceof BridgeError) break;
      throw err;
    }
    const pause = Math.min(100, Math.max(0, deadline - Date.now()));
    if (pause > 0) await sleep(pause);
  }
  const ms = Date.now() - started;
  if (json) out(JSON.stringify({ ok: false, off: false, ...(pkg ? { pkg } : {}), ms }) + "\n");
  else log("bridge still reachable after 3s");
  return 1;
}

function describeLock(state: LockState): string {
  if (!state.locked) return "input not locked";
  const seconds = state.expiresAt === undefined
    ? "?"
    : String(Math.max(0, Math.round((state.expiresAt - Date.now()) / 1000)));
  return `input locked (${state.overlay ?? "overlay"} overlay), auto-unlocks in ${seconds}s`;
}

/** stderr note used by `do/flow --lock`; also reports an unlock failure. */
function lockNotes(): {
  onLocked: (state: LockState) => void;
  onUnlocked: () => void;
  onUnlockError: (err: unknown) => void;
} {
  return {
    onLocked: (state) => log(`lock: ${describeLock(state)}`),
    onUnlocked: () => log("lock: input unlocked"),
    onUnlockError: (err) => log(`lock: unlock failed: ${err instanceof Error ? err.message : String(err)}`),
  };
}

async function cmdLock(rest: string[]): Promise<number> {
  const parsed = splitArgv(rest);
  assertCommandFlags("lock", parsed.flags);
  if (parsed.positionals.length > 1) throw new UsageError(`unexpected argument ${parsed.positionals[1]}`);
  const action = parsed.positionals[0];
  let on: boolean | undefined;
  if (action === undefined) {
    on = undefined;
  } else if (action === "on") {
    on = true;
  } else if (action === "off") {
    on = false;
  } else {
    throw new UsageError(`lock expects on or off, got ${JSON.stringify(action)}`);
  }
  const message = flagValue(parsed.flags, "message");
  if (message !== undefined && on !== true) throw new UsageError("--message only applies to `lock on`");
  const timeoutMs = intFlag(parsed.flags, "timeout");
  if (timeoutMs !== undefined && (timeoutMs < 1 || timeoutMs > 600_000)) {
    throw new UsageError("--timeout must be in 1..600000");
  }
  const state = await inputLock(clientFromEnv(), {
    ...(on === undefined ? {} : { on }),
    ...(message === undefined ? {} : { message }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
  if (hasFlag(parsed.flags, "json")) {
    out(JSON.stringify(state) + "\n");
  } else {
    log(describeLock(state));
  }
  return 0;
}

async function cmdApps(rest: string[]): Promise<number> {
  const parsed = splitArgv(rest);
  assertCommandFlags("apps", parsed.flags);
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

async function cmdOpen(rest: string[]): Promise<number> {
  const parsed = splitArgv(rest);
  assertCommandFlags("open", parsed.flags);
  const uri = flagValue(parsed.flags, "uri");
  if (uri === "") throw new UsageError("--uri needs a URL");
  if (uri !== undefined && parsed.positionals.length > 0) {
    throw new UsageError("open takes either a package/label or --uri, not both");
  }
  if (uri === undefined && parsed.positionals.length !== 1) {
    throw new UsageError("launch needs exactly one package, label, or URI");
  }
  const timeoutMs = Math.min(numberFlag(parsed.flags, "timeout", 20000) ?? 20000, 58000);
  if (timeoutMs < 0) throw new UsageError("--timeout must be non-negative");
  const target = uri ?? parsed.positionals[0];
  const result = await launchApp(clientFromEnv(), uri === undefined ? target : undefined, {
    timeoutMs,
    ...(uri === undefined ? {} : { uri }),
  });
  const action = uri === undefined ? "launch" : "launchUri";
  if (hasFlag(parsed.flags, "json")) {
    out(JSON.stringify({ ok: true, action, pkg: result.pkg, ms: result.ms }) + "\n");
  } else {
    log(`launched ${result.pkg} in ${result.ms}ms`);
  }
  return 0;
}

async function cmdInspect(rest: string[]): Promise<number> {
  const parsed = splitArgv(rest);
  assertCommandFlags("inspect", parsed.flags);
  if (parsed.positionals.length > 0) throw new UsageError(`unexpected argument ${parsed.positionals[0]}`);
  const json = hasFlag(parsed.flags, "json");
  const all = hasFlag(parsed.flags, "all");
  const brief = hasFlag(parsed.flags, "brief");
  const depth = intFlag(parsed.flags, "depth");
  const max = intFlag(parsed.flags, "max", 80) ?? 80;
  const query = flagValue(parsed.flags, "query");
  const full = hasFlag(parsed.flags, "full");
  if (!full && (depth !== undefined || hasFlag(parsed.flags, "interactive") || flagValue(parsed.flags, "since") !== undefined)) {
    throw new UsageError("--depth, --interactive, and --since require --full");
  }
  if (query !== undefined && query.trim() === "") throw new UsageError("--query needs a non-empty word");
  const client = clientFromEnv();

  let idleResult: { stable: boolean; hash: string; waitedMs: number } | undefined;
  if (hasFlag(parsed.flags, "wait-idle")) {
    idleResult = await idle(client);
    if (!idleResult.stable) {
      if (json) out(JSON.stringify({ ok: false, stable: false, hash: idleResult.hash, waitedMs: idleResult.waitedMs }) + "\n");
      else log(`unstable (hash ${idleResult.hash}, ${idleResult.waitedMs}ms)`);
      return 4;
    }
  }
  let windowList: { activeId: number; windows: unknown[] } | undefined;
  if (hasFlag(parsed.flags, "windows")) {
    const result = await windows(client);
    windowList = { activeId: result.activeId, windows: result.windows };
  }

  if (query !== undefined) {
    const { result } = await analyzeScreen(client, { query, depth, all });
    const payload: Record<string, unknown> = { ...result };
    if (windowList) {
      payload.windows = windowList.windows;
      payload.activeId = windowList.activeId;
    }
    if (json) out(JSON.stringify(payload) + "\n");
    else log(renderAnalyze(result).trimEnd());
    return 0;
  }

  if (full) {
    const since = flagValue(parsed.flags, "since");
    let tree: TreeInfo | undefined;
    if (since !== undefined) {
      const result = await treeQuery(client, {
        depth,
        visibleOnly: !all,
        interactiveOnly: hasFlag(parsed.flags, "interactive"),
        since,
      });
      if (result.unchanged) {
        if (json) out(JSON.stringify({ unchanged: true, hash: result.hash }) + "\n");
        else log(`unchanged (hash ${result.hash})`);
        return 0;
      }
      tree = result.tree;
    } else {
      tree = await dumpTree(client, {
        depth,
        visibleOnly: !all,
        interactiveOnly: hasFlag(parsed.flags, "interactive"),
      });
    }
    if (!tree) throw new OpError("bad_response", "tree op returned no tree");
    if (!json && tree.delta) {
      log(`delta since ${tree.delta.prevHash}: +${tree.delta.added.length} -${tree.delta.removed.length}`);
    }
    if (json || brief) {
      const payload: Record<string, unknown> = { ...tree };
      if (windowList) {
        payload.windows = windowList.windows;
        payload.activeId = windowList.activeId;
      }
      out(JSON.stringify(payload, null, 2) + "\n");
    } else {
      log(renderTree(tree).trimEnd());
    }
    return 0;
  }

  const tree = await dumpTree(client, {
    visibleOnly: !all,
    interactiveOnly: hasFlag(parsed.flags, "interactive"),
  });
  const screen = buildScreen(tree, { all: all || brief, max: brief ? Number.MAX_SAFE_INTEGER : max });
  const doc: Record<string, unknown> = { ...screen, hash: tree.hash };
  if (idleResult) {
    doc.stable = idleResult.stable;
    doc.waitedMs = idleResult.waitedMs;
  }
  if (windowList) {
    doc.windows = windowList.windows;
    doc.activeId = windowList.activeId;
  }
  if (json || brief) {
    out(JSON.stringify(doc) + "\n");
  } else {
    log(`${tree.pkg || "(none)"} ${tree.activity || ""}`.trimEnd());
    for (const window of windowList?.windows ?? []) {
      const w = window as { id: number; typeName: string; active: boolean; pkg: string; title: string };
      log(`${w.id} ${w.typeName} ${w.active ? "active" : "-"} ${w.pkg || "-"} ${w.title || "-"}`);
    }
    log(renderScreen(screen).trimEnd());
  }
  return 0;
}

async function cmdBatch(rest: string[]): Promise<number> {
  type CliBatchStep = { op: string; args?: Record<string, unknown> };
  const parsed = splitArgv(rest);
  assertFlags(parsed.flags, ["json"]);
  if (parsed.positionals.length !== 1) throw new UsageError("batch needs one JSON argument or -");
  const input = parsed.positionals[0] === "-" ? readFileSync(0, "utf8") : parsed.positionals[0];
  let body: unknown;
  try {
    body = JSON.parse(input);
  } catch {
    throw new UsageError("batch input is not valid JSON");
  }
  let rawSteps: unknown;
  let continueOnError = false;
  let timeoutMs: number | undefined;
  if (Array.isArray(body)) {
    rawSteps = body;
  } else if (body && typeof body === "object") {
    const rec = body as Record<string, unknown>;
    rawSteps = rec.steps;
    continueOnError = rec.continueOnError === true;
    if (typeof rec.timeoutMs === "number") timeoutMs = rec.timeoutMs;
  }
  if (!Array.isArray(rawSteps)) throw new UsageError("batch needs a steps array");
  if (rawSteps.length < 1 || rawSteps.length > 50) throw new UsageError("batch needs 1..50 steps");
  const steps: CliBatchStep[] = rawSteps.map((raw, index) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new UsageError(`step ${index + 1} must be an object`);
    }
    const rec = raw as Record<string, unknown>;
    // `action` is the do/flow spelling; accept it here too.
    const op = typeof rec.op === "string" ? rec.op : rec.action;
    if (typeof op !== "string" || op === "") {
      throw new UsageError(`step ${index + 1} needs an op (or action)`);
    }
    const args = rec.args ?? rec.params;
    if (args !== undefined && (!args || typeof args !== "object" || Array.isArray(args))) {
      throw new UsageError(`step ${index + 1} args must be an object`);
    }
    if (op === "wait") {
      const waitArgs = (args ?? {}) as Record<string, unknown>;
      const ms = waitArgs.ms ?? waitArgs.timeoutMs ?? 1000;
      if (typeof ms !== "number" || !Number.isInteger(ms) || ms < 0 || ms > 60000) {
        throw new UsageError(`step ${index + 1} wait.ms must be an integer in 0..60000`);
      }
      return { op: "wait", args: { ms } };
    }
    return { op, args: args as Record<string, unknown> | undefined };
  });

  // The device batch has no sleep op: execute local wait steps between device groups.
  const hasWait = steps.some((step) => step.op === "wait");
  let result;
  if (!hasWait) {
    result = await batch(clientFromEnv(), { steps: steps as BatchStep[], continueOnError, timeoutMs });
  } else {
    const client = clientFromEnv();
    const started = Date.now();
    const totalMs = timeoutMs ?? 15000;
    const deadline = started + totalMs;
    const results: BatchStepResult[] = [];
    let failed = false;
    let timedOut = false;
    for (let index = 0; index < steps.length;) {
      const step = steps[index];
      if (!step) break;
      if (step.op === "wait") {
        const ms = Number(step.args?.ms ?? 0);
        const remaining = Math.max(0, deadline - Date.now());
        const delay = Math.min(ms, remaining);
        await sleep(delay);
        results.push({ op: "wait", ok: true, ms: delay });
        index++;
        if (Date.now() >= deadline) {
          timedOut = true;
          break;
        }
        continue;
      }
      let end = index;
      while (end < steps.length && steps[end]?.op !== "wait") end++;
      if (Date.now() >= deadline) {
        timedOut = true;
        break;
      }
      const remaining = Math.max(1, deadline - Date.now());
      const group = await batch(client, {
        steps: steps.slice(index, end) as BatchStep[],
        continueOnError,
        timeoutMs: remaining,
      });
      results.push(...group.results);
      if (!group.ok) failed = true;
      if (group.timedOut) {
        timedOut = true;
        break;
      }
      if (failed && !continueOnError) break;
      index = end;
    }
    result = {
      results,
      ok: !failed && !timedOut && results.every((step) => step.ok),
      ms: Date.now() - started,
      ...(timedOut ? { timedOut: true } : {}),
    };
  }
  if (hasFlag(parsed.flags, "json")) {
    out(JSON.stringify(result) + "\n");
  } else {
    result.results.forEach((step, index) => {
      if (step.ok) {
        log(`${index + 1} ${step.op} ok (${step.ms}ms)`);
      } else {
        log(`${index + 1} ${step.op} fail ${step.code ?? ""} ${step.error ?? ""}`.trimEnd());
      }
    });
    log(`batch ${result.ok ? "ok" : "failed"}${result.timedOut ? " (timed out)" : ""}`);
  }
  return result.ok ? 0 : result.timedOut ? 4 : 1;
}

async function cmdSchema(rest: string[]): Promise<number> {
  const parsed = splitArgv(rest);
  assertCommandFlags("schema", parsed.flags);
  if (parsed.positionals.length > 0) throw new UsageError("schema takes no arguments");
  out(JSON.stringify(SCHEMA, null, 2) + "\n");
  return 0;
}

function treeHasNode(tree: TreeInfo, key: string, sid: string): boolean {
  const stack = [tree.root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    if ((key !== "" && node.key === key) || (sid !== "" && node.sid === sid)) return true;
    for (const child of node.children) stack.push(child);
  }
  return false;
}

async function cmdClipboard(rest: string[]): Promise<number> {
  const parsed = splitArgv(rest);
  assertCommandFlags("clipboard", parsed.flags);
  const mode = parsed.positionals[0] ?? "get";
  const client = clientFromEnv();
  let text: string;
  if (mode === "get") {
    if (parsed.positionals.length > 1) throw new UsageError("clipboard get takes no argument");
    text = await clipboard(client, { get: true });
    if (hasFlag(parsed.flags, "json")) out(JSON.stringify({ ok: true, text }) + "\n");
    else log(text);
  } else if (mode === "set") {
    const value = parsed.positionals[1];
    if (value === undefined || parsed.positionals.length > 2) throw new UsageError("clipboard set needs exactly one text argument");
    text = await clipboard(client, { set: value });
    if (hasFlag(parsed.flags, "json")) out(JSON.stringify({ ok: true, text }) + "\n");
    else log(`clipboard set (${text.length} chars)`);
  } else {
    throw new UsageError("clipboard expects get or set <text>");
  }
  return 0;
}

/** Parses "x,y;x,y;..." into integer screen points. */
function parseGesturePath(raw: string | undefined): [number, number][] {
  if (raw === undefined || raw.trim() === "") throw new UsageError("gesture needs --path \"x,y;x,y;...\"");
  const points: [number, number][] = [];
  for (const part of raw.split(";")) {
    const trimmed = part.trim();
    if (trimmed === "") continue;
    const pair = trimmed.split(",");
    if (pair.length !== 2) throw new UsageError(`gesture point ${JSON.stringify(trimmed)} must be x,y`);
    const x = Number(pair[0]);
    const y = Number(pair[1]);
    if (!Number.isInteger(x) || !Number.isInteger(y)) {
      throw new UsageError(`gesture point ${JSON.stringify(trimmed)} must use integer coordinates`);
    }
    points.push([x, y]);
  }
  if (points.length < 2) throw new UsageError("gesture needs at least two points");
  return points;
}

function eventBounds(value: unknown): Bounds | null {
  if (!Array.isArray(value) || value.length !== 4) return null;
  const nums = value.map((part) => (typeof part === "number" && Number.isFinite(part) ? Math.round(part) : NaN));
  if (nums.some((part) => Number.isNaN(part))) return null;
  return [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0, nums[3] ?? 0];
}

/** Click selector: strongest identity the event exposes, including text. */
function recordSelector(data: Record<string, unknown>): Selector {
  if (typeof data.text === "string" && data.text !== "") return [{ text: data.text }];
  return stableSelector(data);
}

/**
 * Text selector: never uses the edited value (it is not identity and would make
 * the step unreplayable); desc/id/bounds only, else the focused input.
 */
function textSelector(data: Record<string, unknown>): Selector {
  return stableSelector(data);
}

function stableSelector(data: Record<string, unknown>): Selector {
  if (typeof data.desc === "string" && data.desc !== "") return [{ desc: data.desc }];
  if (typeof data.id === "string" && data.id !== "") return [{ id: data.id }];
  const bounds = eventBounds(data.bounds);
  if (bounds) return [{ boundsInside: bounds }];
  return [];
}

function eventText(data: Record<string, unknown>): string {
  return typeof data.text === "string" ? data.text : "";
}

/** System windows that steal focus briefly but are not the recorded app. */
function transientApp(pkg: string, cls: string): boolean {
  if (pkg === "com.android.systemui") return true;
  if (/inputmethod|\.ime$/i.test(pkg)) return true;
  return /InputMethodService/i.test(cls);
}

function eventSignature(data: Record<string, unknown>): string {
  const id = typeof data.id === "string" ? data.id : "";
  const bounds = eventBounds(data.bounds);
  return id + "|" + (bounds ? bounds.join(",") : "");
}

/** Flow subcommands narrow the catalog's union; each set stays a subset of it. */
const FLOW_FLAGS = schemaFlagNames("flow");
const FLOW_BOOLEAN_FLAGS = new Set(
  (SCHEMA.commands.find((command) => command.name === "flow")?.flags ?? [])
    .filter((flag) => flag.type === "boolean")
    .map((flag) => flag.name),
);
const FLOW_RUN_FLAGS = FLOW_FLAGS.filter((name) => !["o", "output", "duration", "force"].includes(name));
const FLOW_RECORD_FLAGS = FLOW_FLAGS.filter((name) => ["o", "output", "duration", "json"].includes(name));
const FLOW_SCAFFOLD_FLAGS = FLOW_FLAGS.filter((name) => ["o", "output", "force", "json"].includes(name));

/** Builds a flow from recorded accessibility input events. */
async function cmdRecord(rest: string[]): Promise<number> {
  const parsed = splitArgv(rest);
  assertCommandFlags("flow", parsed.flags, FLOW_RECORD_FLAGS);
  if (parsed.positionals.length > 0) throw new UsageError("record takes no positional arguments");
  const file = flagValue(parsed.flags, "output") ?? flagValue(parsed.flags, "o");
  if (file === "") throw new UsageError("record: -o needs a file path");
  const requested = numberFlag(parsed.flags, "duration", 15000) ?? 15000;
  const duration = Math.min(120000, Math.max(500, Math.round(requested)));
  const client = clientFromEnv();
  const initial = await currentApp(client);

  // Cutoff comes from the device clock, never the client clock: fetch the
  // retained ring once, take its newest ts (0 when empty), then include only
  // events at/after that instant.
  const snapshot = await client.events(0, 0);
  let cutoff = 0;
  for (const event of snapshot.events) {
    if (event.ts > cutoff) cutoff = event.ts;
  }
  let since = snapshot.next;

  const steps: FlowStep[] = [];
  let lastStep = "";
  const push = (step: FlowStep): void => {
    const encoded = JSON.stringify(step);
    if (encoded === lastStep) return;
    lastStep = encoded;
    steps.push(step);
  };

  let currentPkg = initial.pkg;
  if (initial.pkg !== "") push({ launch: { app: initial.pkg } });

  let pending: { signature: string; text: string; sel: Selector } | null = null;
  const flushText = (): void => {
    if (!pending) return;
    const text = pending.text;
    push(pending.sel.length > 0 ? { type: { sel: pending.sel, text } } : { type: { text } });
    pending = null;
  };

  const handle = (event: Event): void => {
    if (event.kind === "app") {
      const pkg = event.data.pkg;
      const cls = typeof event.data.cls === "string" ? event.data.cls : "";
      if (typeof pkg === "string" && pkg !== "" && pkg !== currentPkg && !transientApp(pkg, cls)) {
        flushText();
        push({ launch: { app: pkg } });
        currentPkg = pkg;
      }
      return;
    }
    if (event.kind === "text") {
      if (event.data.editable === false) return;
      const signature = eventSignature(event.data);
      const text = eventText(event.data);
      if (pending && pending.signature === signature) {
        pending.text = text;
        pending.sel = textSelector(event.data);
      } else {
        flushText();
        pending = { signature, text, sel: textSelector(event.data) };
      }
      return;
    }
    if (event.kind === "click" || event.kind === "longClick") {
      flushText();
      // Editing targets are identified the same way as text events; clicking
      // by their current value would not replay once the text changes.
      const sel = event.data.editable === true ? textSelector(event.data) : recordSelector(event.data);
      if (sel.length === 0) return;
      push(event.kind === "longClick" ? { click: { sel, long: true } } : { click: { sel } });
    }
  };

  log(`recording for ${duration}ms...`);
  const deadline = Date.now() + duration;
  while (Date.now() < deadline) {
    const wait = Math.min(25000, Math.max(1, deadline - Date.now()));
    const page = await client.events(since, wait);
    since = page.next;
    for (const event of page.events) {
      if (event.ts < cutoff) continue;
      handle(event);
    }
  }
  flushText();

  const flow: Flow = { name: "recorded", steps };
  if (initial.pkg !== "") flow.app = initial.pkg;
  const body = JSON.stringify(flow, null, 2) + "\n";
  const json = hasFlag(parsed.flags, "json");
  if (file !== undefined) {
    writeFileSync(file, body);
    if (json) out(JSON.stringify({ ok: true, path: file, steps: steps.length }) + "\n");
    else log(`recorded ${steps.length} steps to ${file}`);
  } else {
    out(body);
    log(`recorded ${steps.length} steps (${duration}ms)`);
  }
  return 0;
}

interface DeviceActOptions {
  action: ActAction;
  key?: string;
  sid?: string;
  /** Structural id resolved against a fresh tree; re-resolved on stale/not_found. */
  gid?: string;
  first?: boolean;
  expect?: ActArgs["expect"];
  direction?: ScrollDirection;
  checked?: boolean;
  idempotencyKey?: string;
  /** Absent = no --gone check; empty string = check the acted key after acting. */
  gone?: string;
  /** No node with this structural id may remain after acting. */
  goneGid?: string;
  appear?: string;
  pkg?: string;
  timeoutMs: number;
  json: boolean;
}

/** Runs one device-side act and emits the shared result document. */
async function executeDeviceAct(opts: DeviceActOptions): Promise<number> {
  const client = clientFromEnv();
  const args: ActArgs = { action: opts.action };
  if (opts.key !== undefined) args.key = opts.key;
  if (opts.sid !== undefined) args.sid = opts.sid;
  if (opts.expect !== undefined) args.expect = opts.expect;
  if (opts.direction !== undefined) args.direction = opts.direction;
  if (opts.checked !== undefined) args.checked = opts.checked;
  if (opts.idempotencyKey !== undefined) args.idempotencyKey = opts.idempotencyKey;

  const verify: ActVerify = {};
  let verifyRequested = false;
  if (opts.gone !== undefined) {
    verifyRequested = true;
    if (opts.gone !== "") verify.goneKey = opts.gone;
  }
  if (opts.appear !== undefined) {
    verify.appearText = opts.appear;
    verifyRequested = true;
  }
  if (opts.pkg !== undefined) {
    verify.pkg = opts.pkg;
    verifyRequested = true;
  }
  if (verifyRequested) verify.timeoutMs = opts.timeoutMs;
  if (verifyRequested) args.verify = verify;

  let result: ActResult;
  if (opts.gid !== undefined) {
    const gidDeadline = Date.now() + opts.timeoutMs;
    for (;;) {
      const node = await resolveGidNode(
        client,
        opts.gid,
        Math.max(1, gidDeadline - Date.now()),
        "click",
        opts.first === true,
      );
      try {
        result = await act(client, { ...args, key: node.key, expect: expectOf(node) });
        break;
      } catch (err) {
        if (
          err instanceof OpError &&
          (err.code === "stale_key" || err.code === "not_found") &&
          Date.now() < gidDeadline
        ) {
          await sleep(120);
          continue;
        }
        throw err;
      }
    }
  } else {
    result = await act(client, args);
  }
  let verified = result.verified;
  // Bare --gone: the acted key is only known after acting, and key paths are
  // not identity, so check that the acted sid left the tree. This is an
  // additional condition, never a replacement for the device verdict.
  if (opts.gone !== undefined && verify.goneKey === undefined) {
    const deadline = Date.now() + opts.timeoutMs;
    let sidGone = false;
    for (;;) {
      const tree = await dumpTree(client);
      const present =
        result.acted.sid !== ""
          ? findBySid(tree, result.acted.sid) !== null
          : treeHasNode(tree, result.acted.key, "");
      if (!present) {
        sidGone = true;
        break;
      }
      if (Date.now() >= deadline) {
        sidGone = false;
        break;
      }
      await sleep(120);
    }
    verified = result.verified && sidGone;
  }
  if (opts.goneGid !== undefined) {
    const deadline = Date.now() + opts.timeoutMs;
    let gidGone = false;
    for (;;) {
      const tree = await dumpTree(client);
      if (findByGid(tree, opts.goneGid).length === 0) {
        gidGone = true;
        break;
      }
      if (Date.now() >= deadline) break;
      await sleep(120);
    }
    verified = verified && gidGone;
  }

  const asserted = (verifyRequested || opts.goneGid !== undefined) && !verified;
  if (opts.json) {
    out(
      JSON.stringify({
        ok: !asserted,
        ...(asserted ? { code: "assertion", error: "verification failed" } : {}),
        action: result.acted.action,
        key: result.acted.key,
        sid: result.acted.sid,
        text: result.acted.text,
        verified,
        deduped: result.deduped === true,
        observed: result.observed,
        ms: result.ms,
        acted: result.acted,
      }) + "\n",
    );
  } else {
    log(`acted ${result.acted.action} ${result.acted.key || result.acted.sid} ${JSON.stringify(result.acted.text)} verified=${verified}`);
  }
  return asserted ? 5 : 0;
}

const SCROLL_BY_DIRECTION: Readonly<Record<string, ScrollDirection>> = {
  up: "backward",
  down: "forward",
  left: "left",
  right: "right",
};

type RawFlag = { name: string; value: string | true };

function hasSelectorTarget(flags: RawFlag[]): boolean {
  return ["text", "desc", "id", "cls", "role"].some((name) => flagValue(flags, name) !== undefined);
}

function pairFlag(raw: string | undefined, name: string): [number, number] | undefined {
  if (raw === undefined) return undefined;
  const values = numberList(raw, name, 2);
  const [x, y] = values;
  if (x === undefined || y === undefined) throw new UsageError(`--${name} expects x,y`);
  return [x, y];
}

async function waitVerification(
  client: BridgeClient,
  opts: { gone?: string; goneGid?: string; appear?: string; pkg?: string },
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const tree = await dumpTree(client);
    let ok = true;
    if (opts.gone !== undefined && treeHasNode(tree, opts.gone, "")) ok = false;
    if (opts.goneGid !== undefined && findByGid(tree, opts.goneGid).length > 0) ok = false;
    if (opts.appear !== undefined && !treeContainsText(tree.root, opts.appear)) ok = false;
    if (opts.pkg !== undefined && tree.pkg !== opts.pkg) ok = false;
    if (ok) return true;
    if (Date.now() >= deadline) return false;
    await sleep(120);
  }
}

type Verification = { gone?: string; goneGid?: string; appear?: string; pkg?: string };

function selectorFromFlags(flags: RawFlag[]): Selector {
  const selector: Selector = [];
  for (const name of ["text", "desc", "id", "cls", "role"] as const) {
    const value = flagValue(flags, name);
    if (value === "") throw new UsageError(`--${name} needs a value`);
    if (value !== undefined) selector.push({ [name]: value });
  }
  return selector;
}

/**
 * Waits for a selector match, re-dumping every 120 ms. More than one match is
 * ambiguous unless `first`, matching `ax auto`/flow and MCP `ax_act`.
 */
async function resolveSelectorNode(
  client: BridgeClient,
  selector: Selector,
  timeoutMs: number,
  action: "click" | "long" | "type" | "scroll",
  first: boolean,
): Promise<UiNode> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const tree = await dumpTree(client);
    const matches = AxSelect.find(tree.root, selector, { limit: 2 });
    if (matches.length > 1 && !first) {
      const outcome = resolveCandidates(tree, {
        selector,
        action: action === "long" ? "long" : action === "type" ? "type" : "click",
      });
      throw new AmbiguousError(candidateViews(outcome.candidates, 3, tree), outcome.observed);
    }
    if (matches[0]) return matches[0].node;
    if (Date.now() >= deadline) throw new OpError("not_found", "no matching node");
    await sleep(120);
  }
}

/** gid is 12 lowercase hex; malformed values fail before any tree fetch. */
const GID_RE = /^[0-9a-f]{12}$/;

/**
 * Resolves a structural gid against fresh trees until timeoutMs. More than one
 * match is ambiguous unless `first`: identical siblings share a gid.
 */
async function resolveGidNode(
  client: BridgeClient,
  gid: string,
  timeoutMs: number,
  action: "click" | "long" | "type" | "wait",
  first: boolean,
): Promise<UiNode> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const tree = await dumpTree(client);
    const outcome = resolveCandidates(tree, { gid, action, first });
    if (outcome.candidates.length > 1 && !first) {
      throw new AmbiguousError(candidateViews(outcome.candidates, 3, tree), outcome.observed);
    }
    const candidate = outcome.candidate;
    if (candidate) return candidate.matchNode;
    if (Date.now() >= deadline) throw new OpError("not_found", `no node with gid ${gid}`);
    await sleep(120);
  }
}

/** Emits one action document; a failed verification is always ok:false + exit 5. */
async function emitAction(
  client: BridgeClient,
  json: boolean,
  action: string,
  base: Record<string, unknown>,
  verification: Verification,
  timeoutMs: number,
  human: string,
): Promise<number> {
  const requested =
    verification.gone !== undefined ||
    verification.goneGid !== undefined ||
    verification.appear !== undefined ||
    verification.pkg !== undefined;
  const verified = requested ? await waitVerification(client, verification, timeoutMs) : true;
  const asserted = requested && !verified;
  if (json) {
    const doc: Record<string, unknown> = {
      ok: !asserted,
      ...(asserted ? { code: "assertion", error: "verification failed" } : {}),
      action,
      ...base,
    };
    if (requested) doc.verified = verified;
    out(JSON.stringify(doc) + "\n");
  } else {
    log(human);
    if (asserted) log("assertion: verification failed");
  }
  return asserted ? 5 : 0;
}

async function cmdAct(rest: string[]): Promise<number> {
  const parsed = splitArgv(rest);
  assertCommandFlags("act", parsed.flags);
  const json = hasFlag(parsed.flags, "json");
  const jsonArg = json ? ["--json"] : [];
  const stepsRaw = flagValue(parsed.flags, "steps");
  if (stepsRaw !== undefined) {
    if (parsed.positionals.length > 0) throw new UsageError("act --steps takes no action");
    // Batch mode parses its own JSON; only --json applies, so reject the rest.
    assertCommandFlags("act", parsed.flags, ["steps", "json"]);
    const input =
      stepsRaw === "-"
        ? readFileSync(0, "utf8")
        : stepsRaw.startsWith("@")
          ? readFileSync(stepsRaw.slice(1), "utf8")
          : stepsRaw;
    return cmdBatch([...jsonArg, input]);
  }

  const action = parsed.positionals[0];
  if (action === undefined) throw new UsageError("act needs an action");
  const first = hasFlag(parsed.flags, "first");
  // `key` takes its name positionally (`ax act key back`); everything else takes no extra argument.
  if (parsed.positionals.length > 2 || (parsed.positionals.length === 2 && action !== "key")) {
    throw new UsageError(`unexpected argument ${parsed.positionals[2] ?? parsed.positionals[1]}`);
  }
  if (action !== "scrollUntil") {
    for (const name of ["max-scrolls", "text-contains", "desc-contains"] as const) {
      if (flagValue(parsed.flags, name) !== undefined) {
        throw new UsageError(`--${name} is only valid for scrollUntil`);
      }
    }
  }

  const nodeKey = flagValue(parsed.flags, "node");
  const sid = flagValue(parsed.flags, "sid");
  const gid = flagValue(parsed.flags, "gid");
  if (gid !== undefined && !GID_RE.test(gid)) {
    throw new UsageError("--gid must be 12 lowercase hex characters");
  }
  const atRaw = flagValue(parsed.flags, "at");
  const gone = flagValue(parsed.flags, "gone");
  const goneGid = flagValue(parsed.flags, "gone-gid");
  if (goneGid !== undefined && !GID_RE.test(goneGid)) {
    throw new UsageError("--gone-gid must be 12 lowercase hex characters");
  }
  const appear = flagValue(parsed.flags, "appear");
  const verifyPkg = flagValue(parsed.flags, "verify-pkg");
  const verification = {
    ...(gone === undefined ? {} : { gone }),
    ...(goneGid === undefined ? {} : { goneGid }),
    ...(appear === undefined ? {} : { appear }),
    ...(verifyPkg === undefined ? {} : { pkg: verifyPkg }),
  };
  const timeoutMs = Math.min(numberFlag(parsed.flags, "timeout", 5000) ?? 5000, 55000);
  if (timeoutMs < 0) throw new UsageError("--timeout must be non-negative");
  const client = clientFromEnv();

  const deviceAction: Readonly<Record<string, ActAction>> = {
    click: "click",
    long: "longClick",
    check: "check",
    uncheck: "check",
    imeEnter: "imeEnter",
    paste: "paste",
    copy: "copy",
    cut: "cut",
    focus: "focus",
  };
  if (gid !== undefined) {
    if (atRaw !== undefined) throw new UsageError("--gid cannot be combined with --at");
    if (nodeKey !== undefined || sid !== undefined || hasSelectorTarget(parsed.flags)) {
      throw new UsageError("--gid cannot be combined with --node, --sid, or selector flags");
    }
    if (action === "swipe" || action === "key" || action === "gesture") {
      throw new UsageError(`--gid is not valid for ${action}`);
    }
  }
  if (action === "scrollUntil") {
    if (gid !== undefined) throw new UsageError("--gid is not valid for scrollUntil");
    if (atRaw !== undefined) throw new UsageError("--at is not valid for scrollUntil");
    if (flagValue(parsed.flags, "cls") !== undefined) throw new UsageError("--cls is not valid for scrollUntil");
    if (flagValue(parsed.flags, "role") !== undefined) throw new UsageError("--role is not valid for scrollUntil");
    if (nodeKey !== undefined && sid !== undefined) {
      throw new UsageError("scrollUntil takes --node or --sid, not both");
    }
    const directionRaw = flagValue(parsed.flags, "direction") ?? "down";
    const direction = SCROLL_BY_DIRECTION[directionRaw];
    if (!direction) throw new UsageError("--direction expects up, down, left, or right");
    const maxScrolls = intFlag(parsed.flags, "max-scrolls", 5) ?? 5;
    if (maxScrolls < 1 || maxScrolls > 25) {
      throw new UsageError("--max-scrolls must be an integer from 1 to 25");
    }
    const args: ScrollUntilArgs = { direction, maxScrolls };
    if (nodeKey !== undefined) args.key = nodeKey;
    if (sid !== undefined) args.sid = sid;
    const predicates = [
      ["text", "text"],
      ["desc", "desc"],
      ["id", "id"],
      ["text-contains", "textContains"],
      ["desc-contains", "descContains"],
    ] as const;
    for (const [flag, field] of predicates) {
      const value = flagValue(parsed.flags, flag);
      if (value === "") throw new UsageError(`--${flag} needs a value`);
      if (value !== undefined) args[field] = value;
    }
    if (
      args.text === undefined &&
      args.desc === undefined &&
      args.id === undefined &&
      args.textContains === undefined &&
      args.descContains === undefined
    ) {
      throw new UsageError("scrollUntil needs at least one of --text, --desc, --id, --text-contains, --desc-contains");
    }
    const explicitTimeout = flagValue(parsed.flags, "timeout") !== undefined;
    const res = await scrollUntil(client, args, explicitTimeout ? { timeoutMs } : {});
    if (!res.found) {
      throw new OpError("not_found", `no match after ${res.scrolls} scrolls`);
    }
    return emitAction(
      client,
      json,
      "scrollUntil",
      { found: true, scrolls: res.scrolls, node: res.node, observed: res.observed },
      verification,
      timeoutMs,
      `scrollUntil found ${res.node?.key ?? "node"} after ${res.scrolls} scrolls`,
    );
  }

  const deviceAct = deviceAction[action];
  if (deviceAct !== undefined) {
    if (atRaw !== undefined) {
      if (action !== "click" && action !== "long") throw new UsageError(`--at is not valid for ${action}`);
      const xy = pairFlag(atRaw, "at");
      if (!xy) throw new UsageError("--at expects x,y");
      const result = await clickXY(client, xy[0], xy[1], { long: action === "long" });
      const clicked = result.clicked;
      if (!clicked) {
        if (json) throw new OpError("bad_response", "click op returned a malformed value");
        return emitAction(client, json, action, { ms: result.ms }, verification, timeoutMs, "clicked");
      }
      return emitAction(
        client,
        json,
        action,
        {
          key: clicked.key,
          text: clicked.text,
          bounds: clicked.bounds,
          byCoord: clicked.byCoord,
          ms: result.ms,
        },
        verification,
        timeoutMs,
        `clicked ${clicked.key} ${JSON.stringify(clicked.text)} at [${clicked.bounds.join(",")}]${clicked.byCoord ? " (coordinate)" : ""}`,
      );
    }
    let targetKey: string | undefined;
    let targetSid: string | undefined;
    let targetGid: string | undefined;
    let expect: ActArgs["expect"];
    if (nodeKey !== undefined) targetKey = nodeKey;
    else if (sid !== undefined) targetSid = sid;
    else if (gid !== undefined) targetGid = gid;
    else if (hasSelectorTarget(parsed.flags)) {
      const node = await resolveSelectorNode(client, selectorFromFlags(parsed.flags), timeoutMs, action === "long" ? "long" : "click", first);
      targetKey = node.key;
      expect = { text: node.text, id: node.id, cls: node.cls, bounds: node.bounds };
    } else throw new UsageError("act needs a target: --node, --sid, --gid, a selector, or --at");
    return executeDeviceAct({
      action: deviceAct,
      key: targetKey,
      sid: targetSid,
      gid: targetGid,
      first,
      expect,
      checked: action === "check" ? true : action === "uncheck" ? false : undefined,
      idempotencyKey: flagValue(parsed.flags, "idem"),
      gone,
      goneGid,
      appear,
      pkg: verifyPkg,
      timeoutMs,
      json,
    });
  }

  if (action === "scroll") {
    const directionRaw = flagValue(parsed.flags, "direction");
    if (directionRaw === undefined) throw new UsageError("scroll needs --direction up|down|left|right");
    const direction = SCROLL_BY_DIRECTION[directionRaw];
    if (!direction) throw new UsageError("--direction expects up, down, left, or right");
    let targetKey: string | undefined;
    let targetSid: string | undefined;
    let targetGid: string | undefined;
    let expect: ActArgs["expect"];
    if (nodeKey !== undefined) targetKey = nodeKey;
    else if (sid !== undefined) targetSid = sid;
    else if (gid !== undefined) targetGid = gid;
    else if (hasSelectorTarget(parsed.flags)) {
      const node = await resolveSelectorNode(client, selectorFromFlags(parsed.flags), timeoutMs, "scroll", first);
      targetKey = node.key;
      expect = { text: node.text, id: node.id, cls: node.cls, bounds: node.bounds };
    } else {
      // No explicit target: scroll the first visible scrollable node.
      let node: UiNode;
      try {
        node = await resolveSelectorNode(client, [{ scrollable: true }], timeoutMs, "scroll", true);
      } catch (err) {
        if (err instanceof OpError && err.code === "not_found") {
          throw new OpError("not_found", "no visible scrollable node; pass --node, --sid, --gid, or a selector");
        }
        throw err;
      }
      targetKey = node.key;
      expect = { text: node.text, id: node.id, cls: node.cls, bounds: node.bounds };
    }
    return executeDeviceAct({
      action: "scroll",
      direction,
      key: targetKey,
      sid: targetSid,
      gid: targetGid,
      first,
      expect,
      gone,
      goneGid,
      appear,
      pkg: verifyPkg,
      timeoutMs,
      json,
    });
  }

  if (action === "type") {
    const value = flagValue(parsed.flags, "value");
    if (value === undefined) throw new UsageError("type needs --value S");
    const selector = hasSelectorTarget(parsed.flags) ? selectorFromFlags(parsed.flags) : undefined;
    if (selector !== undefined && (nodeKey !== undefined || sid !== undefined || gid !== undefined)) {
      throw new UsageError("type takes --node/--sid/--gid or a selector, not both");
    }
    if (selector !== undefined) {
      // Preflight only: typeText re-resolves and re-checks editability itself.
      await resolveSelectorNode(client, selector, timeoutMs, "type", first);
    }
    let key = nodeKey;
    if (key === undefined && sid !== undefined) {
      const tree = await dumpTree(client);
      key = findBySid(tree, sid)?.key;
      if (key === undefined) throw new OpError("not_found", "no node with that sid");
    }
    if (key === undefined && gid !== undefined) {
      const node = await resolveGidNode(client, gid, timeoutMs, "type", first);
      key = node.key;
    }
    const result = await typeText(client, {
      ...(key === undefined ? {} : { key }),
      ...(selector === undefined ? {} : { selector }),
      text: value,
      clear: hasFlag(parsed.flags, "clear"),
      timeoutMs: timeoutMs,
    });
    const human = result.target === "focused" || result.key === null ? "typed into focused input" : `typed into ${result.key}`;
    return emitAction(
      client,
      json,
      "type",
      { key: result.key, text: value, ms: result.ms },
      verification,
      timeoutMs,
      human,
    );
  }

  if (action === "swipe") {
    const ms = numberFlag(parsed.flags, "ms", 300) ?? 300;
    let start = pairFlag(flagValue(parsed.flags, "from"), "from");
    let end = pairFlag(flagValue(parsed.flags, "to"), "to");
    if ((start === undefined) !== (end === undefined)) throw new UsageError("swipe needs both --from and --to");
    if (start === undefined || end === undefined) {
      const directionRaw = flagValue(parsed.flags, "direction");
      if (directionRaw === undefined) throw new UsageError("swipe needs --direction or --from/--to");
      if (!["up", "down", "left", "right"].includes(directionRaw)) {
        throw new UsageError("--direction expects up, down, left, or right");
      }
      const tree = await dumpTree(client);
      const cx = Math.round(tree.screen.width / 2);
      const cy = Math.round(tree.screen.height / 2);
      const dx = Math.round(tree.screen.width * 0.4);
      const dy = Math.round(tree.screen.height * 0.4);
      if (directionRaw === "up") {
        start = [cx, cy + dy];
        end = [cx, cy - dy];
      } else if (directionRaw === "down") {
        start = [cx, cy - dy];
        end = [cx, cy + dy];
      } else if (directionRaw === "left") {
        start = [cx + dx, cy];
        end = [cx - dx, cy];
      } else {
        start = [cx - dx, cy];
        end = [cx + dx, cy];
      }
    }
    const result = await swipe(client, start[0], start[1], end[0], end[1], ms);
    return emitAction(
      client,
      json,
      "swipe",
      { x1: start[0], y1: start[1], x2: end[0], y2: end[1], ms: result.ms },
      verification,
      timeoutMs,
      `swiped ${start[0]},${start[1]} -> ${end[0]},${end[1]} in ${ms}ms`,
    );
  }

  if (action === "key") {
    const name = flagValue(parsed.flags, "name") ?? parsed.positionals[1];
    if (name === undefined) throw new UsageError("key needs --name K or a positional key");
    const keyName = KEY_NAMES[name];
    if (!keyName) throw new UsageError(`unknown key ${JSON.stringify(name)}`);
    const result = await pressKey(client, keyName);
    return emitAction(
      client,
      json,
      "key",
      { name: result.name },
      verification,
      timeoutMs,
      `pressed ${keyName}`,
    );
  }

  if (action === "gesture") {
    const path = flagValue(parsed.flags, "path");
    if (path === undefined) throw new UsageError('gesture needs --path "x,y;x,y;..."');
    const points = parseGesturePath(path);
    const ms = numberFlag(parsed.flags, "ms", 400) ?? 400;
    if (!Number.isInteger(ms) || ms < 1 || ms > 10000) {
      throw new UsageError("--ms must be an integer from 1 to 10000");
    }
    const result = await gesture(client, points, ms);
    return emitAction(
      client,
      json,
      "gesture",
      { points, ms: result.ms },
      verification,
      timeoutMs,
      `gesture through ${points.length} points in ${ms}ms`,
    );
  }

  if (action === "wait") {
    if (gone !== undefined) {
      const started = Date.now();
      const deadline = started + timeoutMs;
      for (;;) {
        const tree = await dumpTree(client);
        if (!treeHasNode(tree, gone, "")) {
          const ms = Date.now() - started;
          return emitAction(client, json, "wait", { found: true, ms }, verification, timeoutMs, `gone after ${ms}ms`);
        }
        if (Date.now() >= deadline) {
          if (json) out(JSON.stringify({ ok: false, action: "wait", found: false, ms: Date.now() - started }) + "\n");
          else log(`timeout: node still present after ${timeoutMs}ms`);
          return 4;
        }
        await sleep(120);
      }
    }
    const selector = selectorFromFlags(parsed.flags);
    if (selector.length === 0 && appear !== undefined) selector.push({ text: appear });
    if (selector.length === 0 && gid !== undefined) {
      const started = Date.now();
      const node = await resolveGidNode(client, gid, timeoutMs, "wait", first);
      return emitAction(
        client,
        json,
        "wait",
        { found: true, ms: Date.now() - started, node: toBriefNode(node) },
        verification,
        timeoutMs,
        `found ${node.key} ${JSON.stringify(node.text || node.desc)}`,
      );
    }
    if (selector.length === 0) throw new UsageError("wait needs a target selector, --gid, or --gone");
    const result = await waitForSelector(client, selector, { timeoutMs: timeoutMs, intervalMs: 250 });
    if (!result.found) {
      if (json) out(JSON.stringify({ found: false, ms: result.ms }) + "\n");
      else log(`timeout: no match after ${result.ms}ms`);
      return 4;
    }
    return emitAction(
      client,
      json,
      "wait",
      {
        found: true,
        ms: result.ms,
        ...(result.node ? { node: toBriefNode(result.node) } : {}),
      },
      verification,
      timeoutMs,
      result.node ? `found ${result.node.key} ${JSON.stringify(result.node.text || result.node.desc)}` : "wait ok",
    );
  }

  throw new UsageError(`unknown act action ${JSON.stringify(action)}`);
}

async function cmdScreenshot(rest: string[]): Promise<number> {
  const parsed = splitArgv(rest);
  assertCommandFlags("screenshot", parsed.flags);
  if (parsed.positionals.length > 0) throw new UsageError("screenshot takes no positional arguments");
  const scaleRaw = flagValue(parsed.flags, "scale");
  let scale: number | undefined;
  if (scaleRaw !== undefined) {
    scale = Number(scaleRaw);
    if (!Number.isFinite(scale) || scale <= 0 || scale > 1) {
      throw new UsageError("--scale must be a number in (0,1]");
    }
  }
  const cropRaw = flagValue(parsed.flags, "crop");
  let crop: CropRect | undefined;
  if (cropRaw !== undefined) {
    const [x, y, width, height] = numberList(cropRaw, "crop", 4);
    if (![x, y, width, height].every((value) => Number.isInteger(value))) {
      throw new UsageError("--crop needs integer x,y,width,height");
    }
    if (x < 0 || y < 0 || width <= 0 || height <= 0) {
      throw new UsageError("--crop x,y must be >= 0 and width,height > 0");
    }
    crop = { x, y, width, height };
  }
  const file = flagValue(parsed.flags, "output") ?? flagValue(parsed.flags, "o") ?? `axshot-${Date.now()}.png`;
  const shot = await screenshot(clientFromEnv(), {
    ...(scale === undefined ? {} : { scale }),
    ...(crop === undefined ? {} : { crop }),
  });
  const bytes = Buffer.from(shot.png, "base64");
  writeFileSync(file, bytes);
  if (hasFlag(parsed.flags, "json")) {
    out(
      JSON.stringify({
        ok: true,
        action: "screenshot",
        path: file,
        bytes: bytes.length,
        width: shot.width,
        height: shot.height,
        scale: shot.scale,
        ...(shot.crop === undefined ? {} : { crop: shot.crop }),
      }) + "\n",
    );
  } else {
    out(file + "\n");
  }
  return 0;
}

async function cmdWatch(rest: string[]): Promise<number> {
  const parsed = splitArgv(rest);
  assertCommandFlags("watch", parsed.flags);
  if (parsed.positionals.length > 0) throw new UsageError("watch takes no positional arguments");
  const interval = numberFlag(parsed.flags, "interval", 400) ?? 400;
  if (interval < 0) throw new UsageError("--interval must be non-negative");
  const count = intFlag(parsed.flags, "count");
  if (count === 0) throw new UsageError("--count must be at least 1");
  const json = hasFlag(parsed.flags, "json");
  const client = clientFromEnv();

  // Start after the retained ring so a fresh watcher does not replay history.
  let since = 0;
  for (;;) {
    const page = await client.events(since, 0);
    since = page.next;
    if (page.events.length === 0) break;
  }
  let tree = await dumpTree(client);
  let changes = 0;
  const done = (): boolean => count !== undefined && changes >= count;
  // Stream bursts are coalesced briefly; `--interval` is the long-poll fallback cadence.
  const debounceMs = Math.min(interval, 50);

  /** Re-dumps after one event; returns true when --count is reached. */
  const apply = async (event: Event | null, gap: { oldest: number; next: number } | null): Promise<boolean> => {
    const before = tree;
    const next = await dumpTree(client);
    tree = next;
    if (gap !== null) {
      changes++;
      if (json) out(JSON.stringify({ ts: Date.now(), kind: "gap", gap }) + "\n");
      else log(`events lost; bridge retains ids from ${gap.oldest}`);
      return done();
    }
    if (event === null) return false;
    // Input events carry their own payload; they need no tree diff.
    if (event.kind !== "ui" && event.kind !== "app") {
      if (event.kind !== "configuration") {
        changes++;
        if (json) out(JSON.stringify({ ts: event.ts, kind: event.kind, event }) + "\n");
        else {
          const data = event.data;
          const label = data.text ?? data.desc ?? data.pkg ?? "";
          log(`${event.kind} ${String(label)}`.trim());
        }
        return done();
      }
    }
    if (event.kind === "configuration") {
      // Geometry changed: the previous tree and any `since` hash are invalid.
      changes++;
      if (json) {
        out(JSON.stringify({ ts: event.ts, kind: "configuration", event, configuration: event.data }) + "\n");
      } else {
        const data = event.data;
        const width = typeof data.width === "number" ? data.width : "?";
        const height = typeof data.height === "number" ? data.height : "?";
        log(`configuration ${width}x${height} rotation=${String(data.rotation)} density=${String(data.density)} fold=${String(data.fold)}`);
      }
      return done();
    }
    const diff = diffTrees(before, next);
    if (diff.added.length === 0 && diff.removed.length === 0 && diff.changed.length === 0) return false;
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
    return done();
  };

  const onSigint = (): void => {
    process.exit(0);
  };
  process.on("SIGINT", onSigint);
  try {
    log(`watching (since ${since}, interval ${interval}ms, stream)`);
    try {
      const onReconnect = (attempt: number): void => {
        log(`event stream disconnected; reconnecting (attempt ${attempt})`);
      };
      for await (const item of client.streamEvents(since, { onReconnect })) {
        if ("gap" in item) {
          since = item.next;
          if (await apply(null, item)) return 0;
          continue;
        }
        since = item.id;

        // Rate-limit bursts; this is not a per-poll delay.
        if (debounceMs > 0) await sleep(debounceMs);
        if (await apply(item, null)) return 0;
      }
      // An aborted stream is the only clean exit; fall back for anything else.
    } catch (err) {
      if (
        !(err instanceof BridgeError) ||
        (err.code !== "no_bridge" && err.code !== "unreachable" && err.code !== "bad_response")
      ) {
        throw err;
      }
      log(`event stream unavailable (${err.code}); using long-poll`);
      for (;;) {
        const page = await client.events(since, 25000);
        since = page.next;
        if (page.events.length === 0) {
          await sleep(interval);
          continue;
        }
        for (const event of page.events) {

          if (await apply(event, null)) return 0;
        }
      }
    }
    return 0;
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
  journal?: string;
  shotOnFail?: boolean;
  within?: Selector;
  app?: string;
  lock?: boolean;
  hud?: boolean;
  hudSignals?: boolean;
  allowPermissions?: boolean;
  timeoutMs?: number;
  graph?: boolean;
  persistLabels?: boolean;
}

interface FlowModule {
  runFlow(client: BridgeClient, file: string, opts: FlowOptions): Promise<number>;
}

interface ReplModule {
  startRepl(client: BridgeClient): Promise<void>;
}

interface McpModule {
  runMcp(): Promise<void>;
}

function moduleError(label: string, err: unknown): OpError {
  return new OpError("unsupported", `${label} is unavailable: ${err instanceof Error ? err.message : String(err)}`);
}

async function cmdScript(rest: string[]): Promise<number> {
  const parsed = splitArgv(rest);
  const json = hasFlag(parsed.flags, "json");
  assertCommandFlags("script", parsed.flags);
  const file = parsed.positionals[0];
  if (!file) throw new UsageError("script needs a script file");
  const args = parsed.positionals.slice(1);
  let mod: RunModule;
  try {
    mod = (await import("./run.ts")) as unknown as RunModule;
  } catch (err) {
    throw moduleError("ax script", err);
  }
  if (typeof mod.runScript !== "function") throw new OpError("unsupported", "run.ts does not export runScript");
  // `--json` turns script stdout into one machine-readable envelope.
  let captured = "";
  const stdoutWrite = process.stdout.write;
  const consoleSinks = ["log", "info", "debug"] as const;
  const savedConsole = consoleSinks.map((name) => console[name]);
  if (json) {
    process.stdout.write = ((chunk: unknown): boolean => {
      captured += String(chunk);
      return true;
    }) as typeof process.stdout.write;
    for (const name of consoleSinks) {
      console[name] = (...parts: unknown[]): void => {
        captured += parts.map((part) => (typeof part === "string" ? part : Bun.inspect(part))).join(" ") + "\n";
      };
    }
  }
  let code: number;
  try {
    code = await mod.runScript(clientFromEnv(), file, args);
  } finally {
    if (json) {
      process.stdout.write = stdoutWrite;
      consoleSinks.forEach((name, index) => {
        console[name] = savedConsole[index] as typeof console.log;
      });
    }
  }
  const exitCode = Number.isInteger(code) ? code : 0;
  if (json) out(JSON.stringify({ ok: exitCode === 0, exitCode, output: captured }) + "\n");
  return exitCode;
}

async function cmdFlow(rest: string[]): Promise<number> {
  const parsed = splitArgv(rest);
  assertCommandFlags("flow", parsed.flags);
  const sub = parsed.positionals[0];
  const selected = (allowed: readonly string[]): string[] => {
    const tokens: string[] = [];
    for (const flag of parsed.flags) {
      if (!allowed.includes(flag.name)) continue;
      if (flag.value === true) tokens.push(`--${flag.name}`);
      else if (FLOW_BOOLEAN_FLAGS.has(flag.name)) tokens.push(`--${flag.name}=${flag.value}`);
      else tokens.push(`--${flag.name}`, flag.value);
    }
    return tokens;
  };
  const accept = (allowed: readonly string[]): void => {
    for (const flag of parsed.flags) {
      if (!allowed.includes(flag.name)) {
        throw new UsageError(`flow ${sub} does not accept --${flag.name}`);
      }
    }
  };
  if (sub === "run") {
    accept(FLOW_RUN_FLAGS);
    if (parsed.positionals.length < 2) throw new UsageError("flow run needs a flow file");
    if (parsed.positionals.length > 2) throw new UsageError(`unexpected argument ${parsed.positionals[2]}`);
    const file = parsed.positionals[1];
    if (file === undefined) throw new UsageError("flow run needs a flow file");
    return cmdFlowRun([file, ...selected(FLOW_RUN_FLAGS)]);
  }
  if (sub === "record") {
    accept(FLOW_RECORD_FLAGS);
    if (parsed.positionals.length > 1) throw new UsageError(`unexpected argument ${parsed.positionals[1]}`);
    return cmdRecord(selected(FLOW_RECORD_FLAGS));
  }
  if (sub === "scaffold") {
    accept(FLOW_SCAFFOLD_FLAGS);
    if (parsed.positionals.length > 1) throw new UsageError(`unexpected argument ${parsed.positionals[1]}`);
    return cmdScaffold(selected(FLOW_SCAFFOLD_FLAGS));
  }
  if (sub === undefined) throw new UsageError("flow needs run, record, or scaffold");
  throw new UsageError(`flow expects run, record, or scaffold, got ${JSON.stringify(sub)}`);
}

async function cmdFlowRun(rest: string[]): Promise<number> {
  const parsed = splitArgv(rest);
  assertCommandFlags("flow", parsed.flags, FLOW_RUN_FLAGS);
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
  const client = clientFromEnv();
  const journal = flagValue(parsed.flags, "journal");
  if (journal === "") throw new UsageError("--journal needs a path");
  const withinRaw = flagValue(parsed.flags, "within");
  if (withinRaw === "") throw new UsageError("--within needs a selector");
  const app = flagValue(parsed.flags, "app");
  if (app === "") throw new UsageError("--app needs a package or label");
  const timeoutMs = intFlag(parsed.flags, "timeout");
  if (timeoutMs !== undefined && (timeoutMs < 1 || timeoutMs > 600_000)) {
    throw new UsageError("--timeout must be in 1..600000");
  }
  // Input lock is opt-in: --lock blocks user touches for the run.
  const lock = hasFlag(parsed.flags, "lock") && !hasFlag(parsed.flags, "no-lock");
  const hud = !hasFlag(parsed.flags, "no-hud") && hasFlag(parsed.flags, "hud");
  // Recording defaults on unless AX_GRAPH=0; --no-graph wins over --graph.
  const graphEnabled = hasFlag(parsed.flags, "no-graph")
    ? false
    : hasFlag(parsed.flags, "graph")
      ? true
      : process.env.AX_GRAPH !== "0";
  const opts = {
    json: hasFlag(parsed.flags, "json"),
    vars,
    ...(journal === undefined ? {} : { journal }),
    ...(withinRaw === undefined ? {} : { within: shorthandSelector([withinRaw]) }),
    shotOnFail: hasFlag(parsed.flags, "shot-on-fail"),
    ...(app === undefined ? {} : { app }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    lock,
    hud,
    hudSignals: hud,
    allowPermissions: hasFlag(parsed.flags, "allow-permissions"),
    ...(hasFlag(parsed.flags, "no-dismiss") ? { allowDismiss: false } : {}),
    graph: graphEnabled,
    ...(hasFlag(parsed.flags, "persist-labels") ? { persistLabels: true } : {}),
  };
  const code = lock
    ? await withLock(client, { ...lockNotes(), signals: !hud }, () => mod.runFlow(client, file, opts))
    : await mod.runFlow(client, file, opts);
  return Number.isInteger(code) ? code : 0;
}

/** Strongest selector available from the node's own fields. */
function scaffoldSelector(node: UiNode): Condition | null {
  if (node.text) return { text: node.text };
  if (node.desc) return { desc: node.desc };
  if (node.id) return { id: node.id };
  if (node.cls) return { cls: node.cls };
  return null;
}

async function cmdScaffold(rest: string[]): Promise<number> {
  const parsed = splitArgv(rest);
  assertCommandFlags("flow", parsed.flags, FLOW_SCAFFOLD_FLAGS);
  if (parsed.positionals.length > 0) throw new UsageError("scaffold takes no positional arguments");
  const file = flagValue(parsed.flags, "output") ?? flagValue(parsed.flags, "o");
  if (file === "") throw new UsageError("scaffold: -o needs a file path");
  const json = hasFlag(parsed.flags, "json");
  const tree = await dumpTree(clientFromEnv());
  const selectors: Condition[] = [];
  const seen = new Set<string>();
  const walk = (node: UiNode): void => {
    if (selectors.length < 8 && (node.clickable || node.longClickable || node.editable || node.scrollable)) {
      const selector = scaffoldSelector(node);
      if (selector) {
        const key = JSON.stringify(selector);
        if (!seen.has(key)) {
          seen.add(key);
          selectors.push(selector);
        }
      }
    }
    for (const child of node.children) walk(child);
  };
  walk(tree.root);
  const steps: Record<string, unknown>[] = [{ launch: { app: tree.pkg } }];
  for (const selector of selectors) {
    steps.push({ waitFor: { sel: [selector], timeoutMs: 5000 } });
  }
  steps.push({ log: "TODO" });
  const flow = { app: tree.pkg, steps };
  if (file) {
    if (existsSync(file) && !hasFlag(parsed.flags, "force")) {
      throw new UsageError(`scaffold: ${file} exists; pass --force to overwrite`);
    }
    writeFileSync(file, JSON.stringify(flow, null, 2) + "\n");
    if (json) out(JSON.stringify({ ok: true, path: file, steps: steps.length }) + "\n");
    else log(`scaffold: wrote ${file} (${selectors.length} waitFor placeholders from ${tree.pkg}); review before running`);
    return 0;
  }
  out(JSON.stringify(flow, null, 2) + "\n");
  if (!json) log(`scaffold: ${selectors.length} waitFor placeholders from ${tree.pkg}; review before running`);
  return 0;
}

async function cmdAuto(rest: string[]): Promise<number> {
  const parsed = splitArgv(rest);
  assertCommandFlags("auto", parsed.flags);
  const goal = parsed.positionals.join(" ").trim();
  if (goal === "") throw new UsageError('auto needs a goal, e.g. ax auto "open Settings; click Wi-Fi"');
  const timeoutMs = intFlag(parsed.flags, "timeout", 30000) ?? 30000;
  if (timeoutMs <= 0) throw new UsageError("--timeout must be positive");
  const maxScroll = intFlag(parsed.flags, "max-scroll", 5) ?? 5;
  if (maxScroll < 0) throw new UsageError("--max-scroll must be non-negative");
  const maxActions = intFlag(parsed.flags, "max-actions", 25) ?? 25;
  if (maxActions < 0) throw new UsageError("--max-actions must be non-negative");
  const maxRecover = intFlag(parsed.flags, "max-recover", 2) ?? 2;
  if (maxRecover < 0) throw new UsageError("--max-recover must be non-negative");
  const maxBack = intFlag(parsed.flags, "max-back", 2) ?? 2;
  if (maxBack < 0) throw new UsageError("--max-back must be non-negative");
  const untilRaw = flagValue(parsed.flags, "until");
  let until: UntilCondition | undefined;
  if (untilRaw !== undefined) {
    const trimmed = untilRaw.trim();
    if (trimmed === "") throw new UsageError("--until needs a selector or JSON");
    if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
      try {
        until = JSON.parse(trimmed) as UntilCondition;
      } catch {
        throw new UsageError("--until JSON is invalid");
      }
    } else {
      until = shorthandSelector([untilRaw]);
    }
  }
  const maxAttempts = intFlag(parsed.flags, "max-attempts");
  if (maxAttempts !== undefined && maxAttempts < 1) {
    throw new UsageError("--max-attempts must be an integer >= 1");
  }
  const withinRaw = flagValue(parsed.flags, "within");
  if (withinRaw === "") throw new UsageError("--within needs a selector");
  if (hasFlag(parsed.flags, "strict") && hasFlag(parsed.flags, "first")) {
    throw new UsageError("--strict and --first cannot be combined");
  }
  const within = withinRaw === undefined ? undefined : shorthandSelector([withinRaw]);
  const app = flagValue(parsed.flags, "app");
  if (app === "") throw new UsageError("--app needs a package or label");
  const journal = flagValue(parsed.flags, "journal");
  if (journal === "") throw new UsageError("--journal needs a path");
  const sid = flagValue(parsed.flags, "sid");
  const nodeKey = flagValue(parsed.flags, "node");
  const dryRun = hasFlag(parsed.flags, "dry-run");
  const emitFlow = hasFlag(parsed.flags, "emit-flow");
  const flowOut = flagValue(parsed.flags, "flow-out");
  if (flowOut === "") throw new UsageError("--flow-out needs a path");
  const visual = hasFlag(parsed.flags, "no-visual")
    ? false
    : hasFlag(parsed.flags, "visual")
      ? true
      : undefined;
  // Input lock is opt-in: --lock blocks user touches for the run.
  const lock = !dryRun && hasFlag(parsed.flags, "lock") && !hasFlag(parsed.flags, "no-lock");
  if (dryRun && hasFlag(parsed.flags, "lock")) log("lock: skipped during --dry-run");
  // The HUD is opt-in: a short run must not flash a second overlay.
  const hud = !dryRun && !hasFlag(parsed.flags, "no-hud") && hasFlag(parsed.flags, "hud");
  const client = clientFromEnv();
  // Recording defaults on unless AX_GRAPH=0; --no-graph wins over --graph.
  const graphEnabled = hasFlag(parsed.flags, "no-graph")
    ? false
    : hasFlag(parsed.flags, "graph")
      ? true
      : process.env.AX_GRAPH !== "0";
  const runOpts = {
    goal,
    dryRun,
    timeoutMs,
    maxScroll,
    maxActions,
    maxRecover,
    maxBack,
    keep: hasFlag(parsed.flags, "keep"),
    lock: lock && !dryRun,
    hud,
    hudSignals: hud,
    ...(app === undefined ? {} : { app }),
    ...(within === undefined ? {} : { within }),
    ...(until === undefined ? {} : { until }),
    ...(maxAttempts === undefined ? {} : { maxAttempts }),
    strict: !hasFlag(parsed.flags, "first"),
    first: hasFlag(parsed.flags, "first"),
    allowBack: !hasFlag(parsed.flags, "no-back"),
    allowDismiss: !hasFlag(parsed.flags, "no-dismiss"),
    allowPermissions: hasFlag(parsed.flags, "allow-permissions"),
    explore: !hasFlag(parsed.flags, "no-explore"),
    ...(journal === undefined ? {} : { journal }),
    shotOnFail: hasFlag(parsed.flags, "shot-on-fail"),
    ...(visual === undefined ? {} : { visual }),
    ...(sid === undefined ? {} : { sid }),
    ...(nodeKey === undefined ? {} : { node: nodeKey }),
    graph: graphEnabled,
    ...(hasFlag(parsed.flags, "persist-labels") ? { persistLabels: true } : {}),
  };
  const result = lock && !dryRun
    ? await withLock(client, { ...lockNotes(), signals: !hud }, () => runDo(client, runOpts))
    : await runDo(client, runOpts);
  if (result.code === "aborted" && hasFlag(parsed.flags, "json")) log("aborted by user");
  let shotPath: string | undefined;
  if (result.exitCode !== 0 && hasFlag(parsed.flags, "shot-on-fail")) {
    shotPath = await captureFailureShot(client);
  }
  let flowOutPath: string | undefined;
  if (flowOut !== undefined && (result.ok || dryRun)) {
    writeFileSync(flowOut, JSON.stringify(result.flow, null, 2) + "\n", "utf8");
    flowOutPath = flowOut;
  }
  if (hasFlag(parsed.flags, "json")) {
    out(
      JSON.stringify({
        ...doPublic(result),
        ...(result.code === undefined ? {} : { code: result.code }),
        ...(result.step === undefined ? {} : { step: result.step }),
        ...(result.candidates === undefined ? {} : { candidates: result.candidates }),
        ...(result.candidates === undefined ? {} : {
          untrusted: {
            provenance: "device-ui",
            fields: ["candidates", ...(result.observed === undefined ? [] : ["observed"])],
          },
        }),
        ...(result.observed === undefined ? {} : { observed: result.observed }),
        ...(result.attempts === undefined ? {} : { attempts: result.attempts }),
        exitCode: result.exitCode,
        flow: result.flow,
        ...(result.kept ? { flowPath: result.tempPath } : {}),
        ...(flowOutPath === undefined ? {} : { flowOut: flowOutPath }),
        ...(shotPath === undefined ? {} : { shotPath }),
      }) + "\n",
    );
  } else {
    log(summarizeDo(result));
    if (result.kept) log(`auto: flow ${result.tempPath} (kept)`);
    if (flowOutPath !== undefined) log(`auto: flow ${flowOutPath} (written)`);
    if (shotPath !== undefined) log(`auto: failure screenshot ${shotPath}`);
    if (emitFlow) out(JSON.stringify(result.flow, null, 2) + "\n");
  }
  return result.exitCode;
}

/** Best-effort failure capture; a screenshot error never masks the real failure. */
async function captureFailureShot(client: BridgeClient): Promise<string | undefined> {
  try {
    const shot = await screenshot(client);
    const path = failureShotFile();
    writeFileSync(path, Buffer.from(shot.png, "base64"));
    return path;
  } catch {
    return undefined;
  }
}

async function cmdShell(rest: string[]): Promise<number> {
  const parsed = splitArgv(rest);
  noExtra("shell", parsed);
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

async function cmdMcp(rest: string[]): Promise<number> {
  const parsed = splitArgv(rest);
  noExtra("mcp", parsed);
  let mod: McpModule;
  try {
    mod = (await import("./mcp.ts")) as unknown as McpModule;
  } catch (err) {
    throw moduleError("ax mcp", err);
  }
  if (typeof mod.runMcp !== "function") throw new OpError("unsupported", "mcp.ts does not export runMcp");
  await mod.runMcp();
  return 0;
}

// --- dispatch and exit mapping -------------------------------------------

async function main(argv: string[]): Promise<number> {
  jsonOutput = wantsJsonOutput(argv);
  const [command, ...rest] = argv;
  if (!command || command === "help" || command === "--help" || command === "-h") {
    out(USAGE + "\n");
    return command ? 0 : 2;
  }
  if (rest.includes("--help") || rest.includes("-h")) {
    const entry = SCHEMA.commands.find((item) => item.name === command);
    if (entry) {
      out(`${entry.usage}\n${entry.summary}\n`);
      return 0;
    }
  }
  switch (command) {
    case "pair":
      return cmdPair(rest);
    case "init":
      return cmdInit(rest);
    case "connect":
      return cmdConnect(rest);
    case "doctor":
      return cmdDoctor(rest);
    case "status":
      return cmdStatus(rest);
    case "inspect":
      return cmdInspect(rest);
    case "act":
      return cmdAct(rest);
    case "auto":
      return cmdAuto(rest);
    case "flow":
      return cmdFlow(rest);
    case "graph":
      return cmdGraph(rest);
    case "script":
      return cmdScript(rest);
    case "screenshot":
      return cmdScreenshot(rest);
    case "open":
      return cmdOpen(rest);
    case "apps":
      return cmdApps(rest);
    case "apk":
      return cmdApk(rest);
    case "lock":
      return cmdLock(rest);
    case "disable":
      return cmdDisable(rest);
    case "watch":
      return cmdWatch(rest);
    case "clipboard":
      return cmdClipboard(rest);
    case "shell":
      return cmdShell(rest);
    case "schema":
      return cmdSchema(rest);
    case "mcp":
      return cmdMcp(rest);
    default:
      throw new UsageError(`unknown command ${JSON.stringify(command)}`);
  }
}

function bridgeExit(err: BridgeError): number {
  const code = canonicalCode(err.code);
  const exit = exitCodeFor(err.code, err.message);
  if (code === "unauthorized") {
    log("ax: unauthorized: the bridge rejected the token");
    log("hint: copy the token shown in axbridge and run `ax pair <token>` (or set AX_TOKEN)");
  } else if (code === "unreachable" || code === "no_bridge") {
    if (exit === 4) log(`ax: timeout: ${err.message}`);
    else log(`ax: unreachable: ${err.message}`);
  } else if (code === "aborted") {
    log("ax: aborted by user");
  } else {
    log(`ax: ${code}: ${err.message}`);
  }
  return exit;
}

function fatal(err: unknown): number {
  let code: string;
  let exit: number;
  if (err instanceof UsageError) {
    log(`ax: ${err.message}`);
    log();
    log("usage: ax <command> [options]; run `ax help` for the full list.");
    code = "usage";
    exit = 2;
  } else if (err instanceof AmbiguousError) {
    log(`ax: ${err.message}`);
    code = canonicalCode(err.code);
    exit = exitCodeFor(err.code, err.message);
  } else if (err instanceof OpError) {
    code = canonicalCode(err.code);
    log(`ax: ${code}: ${err.message}`);
    exit = exitCodeFor(err.code, err.message);
  } else if (err instanceof BridgeError) {
    exit = bridgeExit(err);
    code = canonicalCode(err.code);
  } else {
    log(`ax: ${err instanceof Error ? err.message : String(err)}`);
    code = "internal";
    exit = 1;
  }
  if (jsonOutput) {
    const message = err instanceof Error ? err.message : String(err);
    const ambiguous = err instanceof AmbiguousError
      ? {
          candidates: err.candidates,
          observed: err.observed,
          untrusted: { provenance: "device-ui", fields: ["candidates", "observed"] },
        }
      : {};
    out(JSON.stringify({ ok: false, code, error: message, ...ambiguous }) + "\n");
  }
  return exit;
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    process.exitCode = fatal(err);
  });
