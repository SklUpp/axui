#!/usr/bin/env bun
// Deterministic, read-only device benchmark for the ax CLI.
//
// Eighteen scripted tasks drive a real Android system through `ax` (src/cli.ts):
// open Settings, visit pages, navigate back, type into the bridge app's own
// self-test field, swipe a list, click a keyed node from `ax inspect`, wait for a
// label, and exercise hostile debug fixtures (nested scroll, zero-size trap,
// covering sheet, guard dialog). Four more drive the test app's Compose,
// ambiguity, WebView, and dialog fixtures. Every pass/fail decision comes from
// CLI JSON output — never a screenshot.
//
// Usage:
//   bun bench/run.ts --list             task ids/titles (no device needed)
//   bun bench/run.ts                    compact table on stdout
//   bun bench/run.ts --json             one JSON summary on stdout, progress on stderr
//   bun bench/run.ts --json --out P     also write the summary to P
//
// Exit codes: 0 all tasks passed, 1 at least one failed, 2 usage, 3 bridge unreachable.

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const CLI = join(ROOT, "src", "cli.ts");
const DEFAULT_URL = "http://127.0.0.1:9318";
const BRIDGE_PKG = "dev.axui.bridge";
const TESTAPP_PKG = "dev.axui.testapp";
const SETTINGS_PKG = "com.android.settings";
const TASK_TIMEOUT_MS = 30_000;
const ROOT_MARKER = "^(Network & internet|Connected devices|Apps)$";
const TOP_ENTRY = "Network & internet";
// AOSP renders the label with U+2011 NON-BREAKING HYPHEN; accept any dash form.
const WIFI_LABEL = "Wi[\u2010\u2011\u2013\u2014-]Fi";
const WIFI_MARKER = `^${WIFI_LABEL}$`;
const NETWORK_LABEL = "^Network & internet$";
const ABOUT_DEVICE_LABEL = "^About (phone|emulated device|emulator|device)$";
const ABOUT_PAGE_MARKER = "^(Android version|Device name|Model)$";
const DISPLAY_MARKER = "^(Brightness level|Night [Ll]ight)$";

type Json = unknown;

interface AxResult {
  code: number;
  stdout: string;
  stderr: string;
  ms: number;
  timedOut: boolean;
}

interface UiNode {
  key: string;
  text: string;
  desc: string;
  label: string;
  pkg?: string;
  bounds?: [number, number, number, number];
  scrollable?: boolean;
  children: UiNode[];
}

interface BenchCondition {
  text?: string;
  textMatches?: string;
  desc?: string;
  pkg?: string;
}

interface TreeInfo {
  pkg: string;
  activity: string;
  screen: { width: number; height: number };
  hash?: string;
  root: UiNode;
}

interface WindowInfo {
  id: number;
  typeName: string;
  active: boolean;
  focused: boolean;
  pkg: string;
  title: string;
}

interface WindowsInfo {
  activeId: number;
  windows: WindowInfo[];
}

interface ScreenInfo {
  pkg: string;
  nodes: Array<{ key: string; label: string; text: string; desc: string }>;
}

interface AmbiguousDoc {
  code?: string;
  candidates?: Array<{
    key?: string;
    sid?: string;
    text?: string;
    desc?: string;
    bounds?: [number, number, number, number];
    score?: number;
  }>;
  observed?: { pkg?: string };
  steps?: Array<{ action?: string; ok?: boolean }>;
}

interface Task {
  id: string;
  title: string;
  run(ctx: Ctx): Promise<void>;
  verify(ctx: Ctx): Promise<void>;
}

interface TaskReport {
  id: string;
  title: string;
  ok: boolean;
  durationMs: number;
  steps: string[];
  error?: string;
  diagnostics?: string;
}

class CheckError extends Error {}

function fail(message: string): never {
  throw new CheckError(message);
}

function assert(condition: Json, message: string): asserts condition {
  if (!condition) fail(message);
}

function log(message = ""): void {
  process.stderr.write(message + "\n");
}

async function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  await promise;
}

// --- spawn / environment ---------------------------------------------------

async function spawnAx(env: Record<string, string>, args: string[], timeoutMs: number): Promise<AxResult> {
  const started = Date.now();
  let timedOut = false;
  const proc = Bun.spawn([process.execPath, CLI, ...args], {
    cwd: ROOT,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill("SIGKILL");
    } catch {
      // already gone
    }
  }, Math.max(1, timeoutMs));
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const code = await proc.exited;
  clearTimeout(timer);
  return { code, stdout, stderr, ms: Date.now() - started, timedOut };
}

function readTokenFromDevice(): string | null {
  try {
    const proc = Bun.spawnSync(
      ["adb", "shell", "run-as", BRIDGE_PKG, "cat", "shared_prefs/axbridge.xml"],
      { stdout: "pipe", stderr: "pipe", timeout: 5000 },
    );
    if (proc.exitCode !== 0) return null;
    const xml = new TextDecoder().decode(proc.stdout);
    const match = xml.replace(/\r/g, "").match(/name="token">([0-9a-f]{16})</);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

interface EnvSetup {
  env: Record<string, string>;
  tempDir: string | null;
}

function setupEnv(): EnvSetup {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  env.AX_URL = process.env.AX_URL ?? DEFAULT_URL;
  const token = process.env.AX_TOKEN ?? "";
  env.AX_TOKEN = token || (readTokenFromDevice() ?? "");
  let tempDir: string | null = null;
  if (!process.env.AX_CONFIG_DIR) {
    tempDir = mkdtempSync(join(tmpdir(), "axbench-"));
    env.AX_CONFIG_DIR = tempDir;
  }
  return { env, tempDir };
}

interface DeviceProbe {
  overlay: string | null;
  foreground: string | null;
}

function adbText(args: string[]): string | null {
  try {
    const proc = Bun.spawnSync(["adb", ...args], { stdout: "pipe", stderr: "pipe", timeout: 3000 });
    if (proc.exitCode !== 0) return null;
    const text = new TextDecoder().decode(proc.stdout).trim();
    return text || null;
  } catch {
    return null;
  }
}

/** Best-effort device state for CI artifacts: overlay appop and foreground-service markers. */
function probeDevice(): DeviceProbe {
  const overlay = adbText(["shell", "appops", "get", BRIDGE_PKG, "SYSTEM_ALERT_WINDOW"]);
  const services = adbText(["shell", "dumpsys", "activity", "services", BRIDGE_PKG]);
  const matches = services
    ?.split("\n")
    .map((line) => line.trim())
    .filter((line) => /isForeground|foregroundId/.test(line));
  return {
    overlay,
    foreground: matches && matches.length > 0 ? matches.join(" | ") : null,
  };
}

// --- context and CLI helpers ----------------------------------------------

class Ctx {
  steps: string[] = [];
  state: Record<string, Json> = {};
  deadline = 0;

  constructor(readonly env: Record<string, string>) {}

  remaining(): number {
    return Math.max(0, this.deadline - Date.now());
  }

  step(name: string): void {
    this.steps.push(name);
  }

  viewport: { width: number; height: number } | null = null;

  async screenSize(): Promise<{ width: number; height: number }> {
    if (this.viewport) return this.viewport;
    const current = await tree(this);
    const width = current.screen?.width ?? 0;
    const height = current.screen?.height ?? 0;
    if (!(width > 0 && height > 0)) fail("tree did not report a screen size");
    this.viewport = { width, height };
    return this.viewport;
  }

  /** Finger swipe: "up" reveals content below, "down" reveals content above. */
  async swipe(direction: "up" | "down", ms = 250): Promise<void> {
    const { width, height } = await this.screenSize();
    const x = String(Math.round(width / 2));
    const near = Math.round(height * 0.75);
    const far = Math.round(height * 0.35);
    const [fromY, toY] = direction === "up" ? [near, far] : [far, near];
    await this.ax(
      ["act", "swipe", "--from", `${x},${fromY}`, "--to", `${x},${toY}`, "--ms", String(ms)],
      { timeoutMs: 8000 },
    );
  }

  private callTimeout(asked: number): number {
    const left = this.remaining() - 300;
    if (left <= 0) fail(`task budget exhausted before ${asked}ms call`);
    return Math.max(100, Math.min(asked, left));
  }

  async ax(args: string[], opts: { timeoutMs?: number; ok?: number[] } = {}): Promise<AxResult> {
    const allowed = opts.ok ?? [0];
    const timeoutMs = this.callTimeout(opts.timeoutMs ?? 10_000);
    const result = await spawnAx(this.env, args, timeoutMs);
    const label = `ax ${args.join(" ")}`;
    const detail = (result.stderr || result.stdout).trim().split("\n").slice(-3).join(" | ");
    if (result.timedOut) {
      this.steps.push(`${label} (timed out)`);
      fail(`${label} timed out after ${timeoutMs}ms`);
    }
    if (!allowed.includes(result.code)) {
      this.steps.push(`${label} -> exit ${result.code}`);
      fail(`${label} exited ${result.code}${detail ? `: ${detail}` : ""}`);
    }
    this.steps.push(`${label} -> ${result.code}`);
    return result;
  }

  async axJson<T = Json>(args: string[], opts: { timeoutMs?: number; ok?: number[] } = {}): Promise<T> {
    const result = await this.ax(args, opts);
    try {
      return JSON.parse(result.stdout) as T;
    } catch {
      fail(`ax ${args.join(" ")} returned non-JSON stdout: ${result.stdout.slice(0, 200)}`);
    }
  }
}

async function tree(ctx: Ctx, all = false): Promise<TreeInfo> {
  const args = ["inspect", "--full", "--json"];
  if (all) args.splice(2, 0, "--all");
  return ctx.axJson<TreeInfo>(args, { timeoutMs: 8000 });
}

/** Waits for a label in the full tree, including nodes the default visible-only dump omits. */
async function waitFoundAll(ctx: Ctx, label: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const current = await tree(ctx, true);
    if (labelsOf(current.root).has(label)) return true;
    if (Date.now() >= deadline) return false;
    await sleep(200);
  }
}

async function screen(ctx: Ctx): Promise<ScreenInfo> {
  return ctx.axJson<ScreenInfo>(["inspect", "--json"], { timeoutMs: 8000 });
}

/** Parses the bench's small selector-flag vocabulary into AND conditions. */
function benchSelector(args: string[]): BenchCondition[] {
  const selector: BenchCondition[] = [];
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    const value = args[index + 1];
    if (value === undefined) fail(`selector flag ${flag} needs a value`);
    if (flag === "--text") selector.push({ text: value });
    else if (flag === "--text-regex") selector.push({ textMatches: value });
    else if (flag === "--desc") selector.push({ desc: value });
    else if (flag === "--pkg") selector.push({ pkg: value });
    else fail(`unsupported bench selector ${flag}`);
    index++;
  }
  return selector;
}

function nodeMatches(node: UiNode, selector: BenchCondition[]): boolean {
  return selector.every((condition) => {
    if (condition.text !== undefined && node.text !== condition.text) return false;
    if (condition.textMatches !== undefined && !new RegExp(condition.textMatches, "i").test(node.text)) return false;
    if (condition.desc !== undefined && node.desc !== condition.desc) return false;
    if (condition.pkg !== undefined && node.pkg !== condition.pkg) return false;
    return true;
  });
}

async function findNodes(ctx: Ctx, selectorArgs: string[]): Promise<UiNode[]> {
  const selector = benchSelector(selectorArgs);
  const current = await tree(ctx);
  const found: UiNode[] = [];
  const walk = (node: UiNode): void => {
    if (nodeMatches(node, selector)) found.push(node);
    for (const child of node.children ?? []) walk(child);
  };
  walk(current.root);
  return found;
}

async function findExists(ctx: Ctx, selectorArgs: string[]): Promise<boolean> {
  return (await findNodes(ctx, selectorArgs)).length > 0;
}

async function waitFound(ctx: Ctx, selectorArgs: string[], timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await findExists(ctx, selectorArgs)) return true;
    if (Date.now() >= deadline) return false;
    await sleep(200);
  }
}

async function waitGone(ctx: Ctx, selectorArgs: string[], timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (!(await findExists(ctx, selectorArgs))) return true;
    if (Date.now() >= deadline) return false;
    await sleep(150);
  }
}

async function clickText(ctx: Ctx, labelRegex: string): Promise<void> {
  const nodes = await findNodes(ctx, ["--text-regex", labelRegex]);
  if (nodes.length === 0) {
    const current = await tree(ctx);
    fail(`no node matched ${labelRegex}; ${describeTree(current).slice(0, 600)}`);
  }
  const node = nodes[0];
  if (!node) fail(`no node matched ${labelRegex}`);
  await ctx.ax(["act", "click", "--node", node.key, "--json"], { timeoutMs: 8000 });
}

function labelsOf(node: UiNode): Set<string> {
  const seen = new Set<string>();
  const walk = (current: UiNode): void => {
    if (current.text) seen.add(current.text);
    if (current.desc) seen.add(current.desc);
    for (const child of current.children ?? []) walk(child);
  };
  walk(node);
  return seen;
}

function sameLabels(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) if (!b.has(item)) return false;
  return true;
}

function describeTree(current: TreeInfo): string {
  const labels = [...labelsOf(current.root)].slice(0, 15);
  return `pkg=${current.pkg}; labels=${JSON.stringify(labels)}`;
}

function describeWindows(current: WindowsInfo): string {
  const rows = current.windows.map(
    (w) => `${w.id}/${w.typeName}/${w.active}/${w.focused}/${w.pkg || "-"}/${w.title || "-"}`,
  );
  return `windows activeId=${current.activeId} [${rows.join(", ")}]`;
}

interface FailureDiagnostics {
  text: string;
  bridgeWindow: boolean;
}

/** Best-effort failure snapshot; fresh bounded spawns so an exhausted task budget cannot block it. */
async function captureDiagnostics(ctx: Ctx): Promise<FailureDiagnostics | undefined> {
  const [treeResult, windowsResult] = await Promise.all([
    spawnAx(ctx.env, ["inspect", "--full", "--json"], 3000).catch(() => null),
    spawnAx(ctx.env, ["inspect", "--windows", "--json"], 3000).catch(() => null),
  ]);
  const parts: string[] = [];
  let bridgeWindow = false;
  if (treeResult) {
    if (treeResult.timedOut) parts.push("tree timed out");
    else if (treeResult.code !== 0) parts.push(`tree exited ${treeResult.code}`);
    else {
      try {
        parts.push(describeTree(JSON.parse(treeResult.stdout) as TreeInfo));
      } catch {
        // malformed tree is not worth failing diagnostics over
      }
    }
  }
  if (windowsResult) {
    if (windowsResult.timedOut) parts.push("windows timed out");
    else if (windowsResult.code !== 0) parts.push(`windows exited ${windowsResult.code}`);
    else {
      try {
        const parsed = JSON.parse(windowsResult.stdout) as WindowsInfo;
        parts.push(describeWindows(parsed));
        bridgeWindow = parsed.windows.some((window) => window.pkg === BRIDGE_PKG);
      } catch {
        // malformed window list is not worth failing diagnostics over
      }
    }
  }
  if (parts.length === 0) return undefined;
  return { text: parts.join("; "), bridgeWindow };
}

// --- navigation helpers ----------------------------------------------------

/** Leave any Settings sub-screen, relaunch Settings, and land on the root list. */
async function resetToSettingsRoot(ctx: Ctx): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const current = await tree(ctx);
    if (current.pkg !== SETTINGS_PKG) break;
    await ctx.ax(["act", "key", "--name", "back"], { timeoutMs: 5000 });
  }
  await ctx.ax(["open", SETTINGS_PKG, "--timeout", "15000"], { timeoutMs: 18000 });
  assert(await waitFound(ctx, ["--pkg", SETTINGS_PKG], 8000), "Settings did not become the active app");
  // Settings can restore the previous scroll offset, so climb to the top first.
  // The first root entry is the stop signal; swipes stay bounded at 4.
  for (let attempt = 0; attempt < 4; attempt++) {
    if (await findExists(ctx, ["--text", TOP_ENTRY])) return;
    await ctx.swipe("down");
  }
  // At the top the marker may still be below the fold; look down as a fallback.
  for (let attempt = 0; attempt < 3; attempt++) {
    if (await findExists(ctx, ["--text-regex", ROOT_MARKER])) return;
    await ctx.swipe("up");
  }
  fail("Settings root list did not show a known entry");
}

/** Open a Settings root entry by its text regex, scrolling down if needed. */
async function openSettingsEntry(ctx: Ctx, labelRegex: string, markerRegex: string): Promise<void> {
  await resetToSettingsRoot(ctx);
  let found = await findExists(ctx, ["--text-regex", labelRegex]);
  for (let attempt = 0; attempt < 4 && !found; attempt++) {
    await ctx.swipe("up");
    found = await findExists(ctx, ["--text-regex", labelRegex]);
  }
  assert(found, `Settings entry ${JSON.stringify(labelRegex)} was not found`);
  await clickText(ctx, labelRegex);
  assert(await waitFound(ctx, ["--text-regex", markerRegex], 8000), `${labelRegex} did not open (${markerRegex})`);
}

async function launchBridge(ctx: Ctx, expectTop = true): Promise<void> {
  const name = "Open accessibility settings";
  const args = ["open", BRIDGE_PKG, "--timeout", "7000"];
  let result = await ctx.ax(args, { timeoutMs: 9000, ok: [0, 4] });
  if (result.code === 4) {
    // Settings' accessibility page sometimes swallows the launch; go home and retry once.
    ctx.step("bridge launch timed out; pressing home and retrying");
    await ctx.ax(["act", "key", "--name", "home"], { timeoutMs: 5000 });
    await sleep(400);
    result = await ctx.ax(args, { timeoutMs: 9000, ok: [0, 4] });
  }
  if (result.code !== 0) {
    const info = await captureDiagnostics(ctx);
    const present = info?.bridgeWindow ? "yes" : "no";
    fail(`ax open ${BRIDGE_PKG} exited ${result.code} twice (bridge window present: ${present}; ${info?.text ?? "no tree/windows"})`);
  }
  if (!expectTop) {
    const active = await waitFound(ctx, ["--pkg", BRIDGE_PKG], 5000);
    if (!active) {
      const info = await captureDiagnostics(ctx);
      fail(`bridge app package is not active; ${info?.text ?? "no tree/windows"}`);
    }
    // `ax open` returns once the package is active; give a reused singleTop
    // activity a moment to deliver onNewIntent (fixture result reset).
    await sleep(250);
    return;
  }
  const shown = await waitFound(ctx, ["--text", name], 5000);
  if (!shown) {
    const info = await captureDiagnostics(ctx);
    fail(`bridge app did not show ${JSON.stringify(name)}; ${info?.text ?? "no tree/windows"}`);
  }
}

/** Launch the test app and return to its menu; fixture screens then start from idle state. */
async function launchTestappMenu(ctx: Ctx): Promise<void> {
  const args = ["open", TESTAPP_PKG, "--timeout", "10000"];
  let result = await ctx.ax(args, { timeoutMs: 12000, ok: [0, 4] });
  if (result.code === 4) {
    ctx.step("test app launch timed out; pressing home and retrying");
    await ctx.ax(["act", "key", "--name", "home"], { timeoutMs: 5000 });
    await sleep(400);
    result = await ctx.ax(args, { timeoutMs: 12000, ok: [0, 4] });
  }
  if (result.code !== 0) {
    const info = await captureDiagnostics(ctx);
    fail(`ax open ${TESTAPP_PKG} exited ${result.code} twice; ${info?.text ?? "no tree/windows"}`);
  }
  assert(await waitFound(ctx, ["--pkg", TESTAPP_PKG], 6000), "test app did not become active");
  await sleep(300);
  for (let attempt = 0; attempt < 4; attempt++) {
    if (await findExists(ctx, ["--text", "ax test app"])) return;
    if ((await tree(ctx)).pkg !== TESTAPP_PKG) break;
    await ctx.ax(["act", "key", "--name", "back"], { timeoutMs: 5000 });
    await sleep(250);
  }
  fail("test app did not return to its menu");
}

async function openTestappFixture(ctx: Ctx, label: string): Promise<void> {
  await launchTestappMenu(ctx);
  await clickText(ctx, `^${label}$`);
  assert(
    await waitFound(ctx, ["--pkg", TESTAPP_PKG], 5000),
    `test app left the foreground after opening ${JSON.stringify(label)}`,
  );
}

// --- fixture helpers -------------------------------------------------------

type ScrollDirection = "up" | "down";

function allNodes(root: UiNode): UiNode[] {
  const found: UiNode[] = [];
  const walk = (node: UiNode): void => {
    found.push(node);
    for (const child of node.children ?? []) walk(child);
  };
  walk(root);
  return found;
}

/** Scroll the page itself through the outer scrollable node, not an edge gesture. */
async function pageScroll(ctx: Ctx, direction: ScrollDirection): Promise<boolean> {
  const current = await tree(ctx);
  const scroll = allNodes(current.root)
    .filter((node) => node.scrollable === true && node.bounds !== undefined)
    .sort((a, b) => {
      const ab = a.bounds!;
      const bb = b.bounds!;
      return (
        Math.max(0, bb[2] - bb[0]) * Math.max(0, bb[3] - bb[1]) -
        Math.max(0, ab[2] - ab[0]) * Math.max(0, ab[3] - ab[1])
      );
    })[0];
  assert(scroll, "page has no scrollable container");
  const beforeHash = current.hash ?? "";
  const beforeLabels = labelsOf(current.root);
  const result = await ctx.ax(
    ["act", "scroll", "--node", scroll.key, "--direction", direction, "--json"],
    { timeoutMs: 8000, ok: [0, 1, 4, 5] },
  );
  if (result.code !== 0) return false;
  const after = await tree(ctx);
  const changed =
    (beforeHash !== "" && after.hash !== undefined && beforeHash !== after.hash) ||
    !sameLabels(beforeLabels, labelsOf(after.root));
  assert(changed, `page scroll ${direction} reported success but the tree did not change`);
  return true;
}

/** Scroll the page in both directions until `label` is visible. */
async function revealFixture(ctx: Ctx, label: string): Promise<void> {
  const phases: Array<[ScrollDirection, number]> = [["down", 8], ["up", 10], ["down", 8]];
  let scrolls = 0;
  for (const [direction, count] of phases) {
    for (let attempt = 0; attempt < count && scrolls < 18; attempt++) {
      if (await findExists(ctx, ["--text", label])) return;
      if (!(await pageScroll(ctx, direction))) break;
      scrolls++;
    }
  }
  if (await findExists(ctx, ["--text", label])) return;
  fail(`fixture label ${JSON.stringify(label)} was not reachable by scrolling`);
}

/** Expand the collapsed "Test fixtures" section exactly once. */
async function ensureFixtures(ctx: Ctx): Promise<void> {
  const phases: Array<[ScrollDirection, number]> = [["down", 8], ["up", 10], ["down", 8]];
  let scrolls = 0;
  for (const [direction, count] of phases) {
    for (let attempt = 0; attempt < count && scrolls < 18; attempt++) {
      const toggles = await findNodes(ctx, ["--text-regex", "^(Show|Hide) test fixtures$"]);
      if (toggles.some((node) => node.text === "Hide test fixtures")) return;
      if (toggles.some((node) => node.text === "Show test fixtures")) {
        await clickText(ctx, "^Show test fixtures$");
        await sleep(300);
        return;
      }
      // Any section marker means the section is already expanded.
      if (
        await findExists(ctx, [
          "--text-regex",
          "^(Fixture nested area|Zero-size hit area|Dialog guard area|Covering sheet area)$",
        ])
      ) {
        return;
      }
      if (!(await pageScroll(ctx, direction))) break;
      scrolls++;
    }
  }
  fail("could not reach the 'Test fixtures' toggle");
}

/** Swipe inside the smallest scrollable ancestor of `anchor`. */
async function swipeWithin(ctx: Ctx, anchor: UiNode, direction: "up" | "left"): Promise<void> {
  const anchorBounds = anchor.bounds;
  assert(anchorBounds, `anchor ${JSON.stringify(anchor.text || anchor.desc)} has no bounds`);
  const targetBounds = anchorBounds;
  const current = await tree(ctx);
  const scroll = allNodes(current.root)
    .filter((node) => {
      const b = node.bounds;
      return (
        node.scrollable === true &&
        b !== undefined &&
        b[0] <= targetBounds[0] &&
        b[1] <= targetBounds[1] &&
        b[2] >= targetBounds[2] &&
        b[3] >= targetBounds[3]
      );
    })
    .sort((a, b) => {
      const ab = a.bounds!;
      const bb = b.bounds!;
      return (
        Math.max(0, ab[2] - ab[0]) * Math.max(0, ab[3] - ab[1]) -
        Math.max(0, bb[2] - bb[0]) * Math.max(0, bb[3] - bb[1])
      );
    })[0];
  assert(scroll, `no scrollable ancestor around ${JSON.stringify(anchor.text || anchor.desc)}`);
  const bounds = scroll.bounds;
  assert(bounds, `scrollable ancestor around ${JSON.stringify(anchor.text || anchor.desc)} has no bounds`);
  const x0 = bounds[0];
  const y0 = bounds[1];
  const x1 = bounds[2];
  const y1 = bounds[3];
  if (direction === "up") {
    const x = Math.round((x0 + x1) / 2);
    const fromY = Math.round(y0 + (y1 - y0) * 0.8);
    const toY = Math.round(y0 + (y1 - y0) * 0.2);
    await ctx.ax(["act", "swipe", "--from", `${x},${fromY}`, "--to", `${x},${toY}`, "--ms", "250"], {
      timeoutMs: 8000,
    });
  } else {
    const y = Math.round((y0 + y1) / 2);
    const fromX = Math.round(x0 + (x1 - x0) * 0.85);
    const toX = Math.round(x0 + (x1 - x0) * 0.15);
    await ctx.ax(["act", "swipe", "--from", `${fromX},${y}`, "--to", `${toX},${y}`, "--ms", "250"], {
      timeoutMs: 8000,
    });
  }
}

/** Nearest scrollable node containing the anchor bounds. */
async function scrollerAround(ctx: Ctx, text: string): Promise<UiNode> {
  const current = await tree(ctx);
  const nodes = allNodes(current.root);
  const anchor = nodes.find((node) => node.text === text);
  assert(anchor && anchor.bounds, `nested anchor ${JSON.stringify(text)} is not visible`);
  const bounds = anchor.bounds!;
  const scroll = nodes
    .filter((node) => {
      const b = node.bounds;
      return node.scrollable === true && b !== undefined && b[0] <= bounds[0] && b[1] <= bounds[1] && b[2] >= bounds[2] && b[3] >= bounds[3];
    })
    .sort((a, b) => {
      const ab = a.bounds!;
      const bb = b.bounds!;
      return (ab[2] - ab[0]) * (ab[3] - ab[1]) - (bb[2] - bb[0]) * (bb[3] - bb[1]);
    })[0];
  assert(scroll && scroll.key, `no scrollable ancestor around ${JSON.stringify(text)}`);
  return scroll;
}

async function scrollNode(ctx: Ctx, node: UiNode, direction: string): Promise<void> {
  assert(node.key, "scrollable node has no key");
  await ctx.ax(["act", "scroll", "--node", node.key, "--direction", direction, "--json"], { timeoutMs: 8000 });
}

/** Inner vertical scroll until the horizontal list is on screen. */
async function revealNestedRow(ctx: Ctx): Promise<void> {
  const items = "^Nested item [0-9]+$";
  for (let attempt = 0; attempt < 8; attempt++) {
    // The pane animates its scroll; wait for the layout instead of racing it.
    if (await waitFound(ctx, ["--text-regex", items], 500)) return;
    const rows = await findNodes(ctx, ["--text-regex", "^Nested row [0-9]+$"]);
    assert(rows.length > 0, "nested fixture rows are not visible");
    const scroller = await scrollerAround(ctx, rows[rows.length - 1]!.text!);
    try {
      await scrollNode(ctx, scroller, "down");
    } catch {
      // At the edge a further scroll fails; visibility decides below.
    }
  }
  if (await waitFound(ctx, ["--text-regex", items], 1000)) return;
  const current = await tree(ctx);
  const nestedDiag = allNodes(current.root)
    .filter((node) => (node.text ?? "").startsWith("Nested") || node.scrollable === true)
    .map((node) => `${node.text || node.desc || "?"}@${JSON.stringify(node.bounds)}${node.scrollable ? "S" : ""}`)
    .join(" ");
  fail(`inner vertical scroll did not reveal the horizontal list; ${describeTree(current).slice(0, 400)}; ${nestedDiag.slice(0, 700)}`);
}

/** Inner horizontal scroll until the marker is visible, then click it. */
async function revealAndClickNestedTarget(ctx: Ctx): Promise<void> {
  for (let attempt = 0; attempt < 8; attempt++) {
    if (await waitFound(ctx, ["--text", "Nested target"], 400)) {
      await clickText(ctx, "^Nested target$");
      return;
    }
    const items = await findNodes(ctx, ["--text-regex", "^Nested item [0-9]+$"]);
    assert(items.length > 0, "horizontal nested list shows no visible items");
    const scroller = await scrollerAround(ctx, items[0]!.text!);
    try {
      await scrollNode(ctx, scroller, "right");
    } catch {
      // At the edge a further scroll fails; visibility decides below.
    }
  }
  if (await waitFound(ctx, ["--text", "Nested target"], 1000)) {
    await clickText(ctx, "^Nested target$");
    return;
  }
  fail("horizontal scroll did not reach 'Nested target'");
}

/** Poll until the covering sheet is present and the covered button is gone from the tree. */
async function waitCoveringSheet(ctx: Ctx, timeoutMs: number): Promise<WindowsInfo> {
  const deadline = Date.now() + timeoutMs;
  let windows: WindowsInfo = { activeId: -1, windows: [] };
  for (;;) {
    windows = await ctx.axJson<WindowsInfo>(["inspect", "--windows", "--json"], { timeoutMs: 8000 });
    const titled = windows.windows.some(
      (window) => window.pkg === BRIDGE_PKG && window.title.includes("Fixture sheet"),
    );
    const coverInTree = await findExists(ctx, ["--text", "Covering fixture sheet"]);
    const coveredHidden = !(await findExists(ctx, ["--text", "Covered action"]));
    if ((titled || coverInTree) && coveredHidden) return windows;
    if (Date.now() >= deadline) break;
    await sleep(200);
  }
  fail(`covering sheet was not detected within ${timeoutMs}ms; ${describeWindows(windows)}`);
}

/** Wait until the test app owns at least `minimum` accessibility windows (base + dialog). */
async function waitTestappWindows(ctx: Ctx, minimum: number, timeoutMs: number): Promise<WindowsInfo> {
  const deadline = Date.now() + timeoutMs;
  let windows: WindowsInfo = { activeId: -1, windows: [] };
  for (;;) {
    windows = await ctx.axJson<WindowsInfo>(["inspect", "--windows", "--json"], { timeoutMs: 8000 });
    const own = windows.windows.filter((window) => window.pkg === TESTAPP_PKG).length;
    if (own >= minimum) return windows;
    if (Date.now() >= deadline) break;
    await sleep(200);
  }
  fail(`test app did not expose ${minimum} accessibility windows; ${describeWindows(windows)}`);
}

/** Click the center of a node's reported bounds, exercising hit-testing. */
async function clickNodeCenter(ctx: Ctx, node: UiNode): Promise<void> {
  const bounds = node.bounds;
  assert(bounds, `node ${JSON.stringify(node.text || node.desc)} has no bounds`);
  const x = Math.round((bounds[0] + bounds[2]) / 2);
  const y = Math.round((bounds[1] + bounds[3]) / 2);
  await ctx.ax(["act", "click", "--at", `${x},${y}`, "--json"], { timeoutMs: 8000 });
}

// --- tasks ----------------------------------------------------------------

const TASKS: Task[] = [
  {
    id: "settings-open",
    title: "Open Settings and see its node tree",
    async run(ctx) {
      await ctx.ax(["open", SETTINGS_PKG, "--timeout", "15000"], { timeoutMs: 18000 });
      assert(await waitFound(ctx, ["--pkg", SETTINGS_PKG], 8000), "Settings did not become active");
    },
    async verify(ctx) {
      const current = await tree(ctx);
      assert(current.pkg === SETTINGS_PKG, `foreground package is ${current.pkg}, expected Settings`);
      assert(labelsOf(current.root).size >= 3, "Settings tree has fewer than 3 text/desc labels");
    },
  },
  {
    id: "wifi-page",
    title: "Open Network & internet and find Wi-Fi",
    async run(ctx) {
      await openSettingsEntry(ctx, NETWORK_LABEL, WIFI_MARKER);
    },
    async verify(ctx) {
      assert(await waitFound(ctx, ["--text-regex", WIFI_LABEL], 5000), "Wi-Fi label did not appear");
      const current = await tree(ctx);
      assert(current.pkg === SETTINGS_PKG, `foreground package is ${current.pkg}, expected Settings`);
    },
  },
  {
    id: "back-navigation",
    title: "Navigate into a page and back to the Settings root",
    async run(ctx) {
      await openSettingsEntry(ctx, NETWORK_LABEL, WIFI_MARKER);
      await ctx.ax(["act", "key", "--name", "back"], { timeoutMs: 5000 });
      assert(await waitFound(ctx, ["--text-regex", ROOT_MARKER], 6000), "Settings root did not return after back");
    },
    async verify(ctx) {
      const current = await tree(ctx);
      assert(current.pkg === SETTINGS_PKG, `foreground package is ${current.pkg}, expected Settings`);
      assert(
        await findExists(ctx, ["--text-regex", ROOT_MARKER]),
        "Settings root entries are not visible after back navigation",
      );
    },
  },
  {
    id: "about-phone",
    title: "Open About phone/device and read model information",
    async run(ctx) {
      await resetToSettingsRoot(ctx);
      let found = await findExists(ctx, ["--text-regex", ABOUT_DEVICE_LABEL]);
      for (let attempt = 0; attempt < 4 && !found; attempt++) {
        await ctx.swipe("up");
        found = await findExists(ctx, ["--text-regex", ABOUT_DEVICE_LABEL]);
      }
      assert(found, `Settings entry ${JSON.stringify(ABOUT_DEVICE_LABEL)} was not found`);
      await clickText(ctx, ABOUT_DEVICE_LABEL);
      let seen = false;
      for (let attempt = 0; attempt < 4 && !seen; attempt++) {
        seen = await waitFound(ctx, ["--text-regex", ABOUT_PAGE_MARKER], attempt === 0 ? 4000 : 2500);
        if (seen) break;
        if (attempt < 3) await ctx.swipe("up");
      }
      if (!seen) {
        const info = await captureDiagnostics(ctx);
        fail(`About page shows none of ${ABOUT_PAGE_MARKER}; ${info?.text ?? "no tree/windows"}`);
      }
    },
    async verify(ctx) {
      const current = await tree(ctx);
      assert(current.pkg === SETTINGS_PKG, `foreground package is ${current.pkg}, expected Settings`);
      assert(
        await findExists(ctx, ["--text-regex", ABOUT_PAGE_MARKER]),
        `About device showed none of ${ABOUT_PAGE_MARKER}; ${describeTree(current)}`,
      );
    },
  },
  {
    id: "display-settings",
    title: "Open Display settings",
    async run(ctx) {
      await openSettingsEntry(ctx, "^Display$", DISPLAY_MARKER);
    },
    async verify(ctx) {
      const current = await tree(ctx);
      assert(current.pkg === SETTINGS_PKG, `foreground package is ${current.pkg}, expected Settings`);
      assert(
        await findExists(ctx, ["--text-regex", DISPLAY_MARKER]),
        "Display settings did not show a known row",
      );
    },
  },
  {
    id: "accessibility-settings",
    title: "Open accessibility settings from the bridge app button",
    async run(ctx) {
      await launchBridge(ctx);
      await clickText(ctx, "^Open accessibility settings$");
      assert(await waitFound(ctx, ["--pkg", SETTINGS_PKG], 8000), "accessibility settings did not open");
      assert(
        await waitFound(ctx, ["--text-regex", "(Accessibility|Downloaded apps|Installed services|TalkBack)"], 8000),
        "accessibility settings page did not render its entries",
      );
    },
    async verify(ctx) {
      const current = await tree(ctx);
      assert(current.pkg === SETTINGS_PKG, `foreground package is ${current.pkg}, expected Settings`);
    },
  },
  {
    id: "selftest-type",
    title: "Type into the bridge self-test field and read it back",
    async run(ctx) {
      await launchBridge(ctx);
      assert(await waitFound(ctx, ["--desc", "selftest-input"], 5000), "self-test input is missing");
      const text = `bench-${Date.now().toString(36)}`;
      ctx.state.text = text;
      await ctx.ax(["act", "type", "--desc", "selftest-input", "--value", text, "--clear"], { timeoutMs: 8000 });
      assert(
        await waitFound(ctx, ["--desc", "selftest-input", "--text-regex", text], 5000),
        "typed text did not appear in the tree",
      );
    },
    async verify(ctx) {
      const text = String(ctx.state.text ?? "");
      assert(text.length > 0, "typed text was not recorded");
      const nodes = await findNodes(ctx, ["--desc", "selftest-input"]);
      assert(nodes.length > 0, "self-test input disappeared");
      assert(nodes[0]?.text === text, `input text is ${JSON.stringify(nodes[0]?.text)}, expected ${JSON.stringify(text)}`);
    },
  },
  {
    id: "swipe-list",
    title: "Swipe a Settings list and observe the tree change",
    async run(ctx) {
      await resetToSettingsRoot(ctx);
      const before = labelsOf((await tree(ctx)).root);
      await ctx.swipe("up");
      let changed = false;
      const deadline = Date.now() + 6000;
      while (Date.now() < deadline) {
        const after = labelsOf((await tree(ctx)).root);
        if (!sameLabels(before, after)) {
          changed = true;
          break;
        }
        await sleep(250);
      }
      ctx.state.changed = changed;
      assert(changed, "swipe did not change the visible tree");
    },
    async verify(ctx) {
      assert(ctx.state.changed === true, "swipe run recorded no tree change");
      const current = await tree(ctx);
      assert(current.pkg === SETTINGS_PKG, `foreground package is ${current.pkg}, expected Settings`);
    },
  },
  {
    id: "screen-key-click",
    title: "Find a node by key from ax inspect and click it",
    async run(ctx) {
      await launchBridge(ctx);
      const map = await screen(ctx);
      const node = map.nodes.find((candidate) => candidate.label === "Open accessibility settings");
      assert(node, "screen map has no node labelled 'Open accessibility settings'");
      ctx.state.key = node.key;
      const clicked = await ctx.axJson<{ ok?: boolean; action?: string }>(
        ["act", "click", "--node", node.key, "--json"],
        { timeoutMs: 8000 },
      );
      assert(clicked.ok === true, "click by screen key did not report ok:true");
      assert(clicked.action === "click", `click action is ${JSON.stringify(clicked.action)}`);
      assert(await waitFound(ctx, ["--pkg", SETTINGS_PKG], 8000), "clicking the keyed node did not open Settings");
    },
    async verify(ctx) {
      assert(typeof ctx.state.key === "string", "no screen key was recorded");
      const current = await tree(ctx);
      assert(current.pkg === SETTINGS_PKG, `foreground package is ${current.pkg}, expected Settings`);
    },
  },
  {
    id: "wait-label",
    title: "Wait for a known label with a timeout",
    async run(ctx) {
      await launchBridge(ctx);
      const found = await waitFound(ctx, ["--text", "Open accessibility settings"], 8000);
      ctx.state.found = found;
      assert(found, "wait did not find 'Open accessibility settings'");
    },
    async verify(ctx) {
      assert(ctx.state.found === true, "wait run recorded found:false");
      const current = await tree(ctx);
      assert(current.pkg === BRIDGE_PKG, `foreground package is ${current.pkg}, expected the bridge app`);
      assert(
        await findExists(ctx, ["--text", "Open accessibility settings"]),
        "the waited-for label is no longer on screen",
      );
    },
  },
  {
    id: "nested-scroll",
    title: "Scroll a nested fixture in both axes and click its marker",
    async run(ctx) {
      await launchBridge(ctx, false);
      await ensureFixtures(ctx);
      // The label above the inner pane anchors the page; then scroll the page
      // until the inner rows are actually inside the viewport. A label inside
      // the inner ScrollView can sit at the parent's bottom edge, leaving most
      // of the pane clipped and inner swipes ineffective.
      await revealFixture(ctx, "Fixture nested area");
      let rowVisible = false;
      for (let attempt = 0; attempt < 4 && !rowVisible; attempt++) {
        rowVisible = await findExists(ctx, ["--text-regex", "^Nested row 1$"]);
        if (!rowVisible) await ctx.swipe("up");
      }
      assert(rowVisible, "nested fixture rows did not enter the viewport");
      await revealNestedRow(ctx);
      await revealAndClickNestedTarget(ctx);
    },
    async verify(ctx) {
      assert(
        await findExists(ctx, ["--text", "Nested result: clicked"]),
        "nested marker click was not recorded",
      );
    },
  },
  {
    id: "zero-size-click",
    title: "Ignore a 1x1 clickable trap and click the real target",
    async run(ctx) {
      await launchBridge(ctx, false);
      await ensureFixtures(ctx);
      await revealFixture(ctx, "Zero result: idle");
      const targets = await findNodes(ctx, ["--text", "Zero-size real target"]);
      assert(targets.length > 0, "'Zero-size real target' is not visible");
      const target = targets[0];
      assert(target, "'Zero-size real target' is not visible");
      await clickNodeCenter(ctx, target);
    },
    async verify(ctx) {
      assert(
        await findExists(ctx, ["--text", "Zero result: real clicked"]),
        "the real zero-size fixture target did not record a click",
      );
      assert(
        await findExists(ctx, ["--text", "Zero trap: idle"]),
        "the 1x1 trap was clicked instead of the real target",
      );
    },
  },
  {
    id: "overlay-sheet",
    title: "Detect a covering sheet, use its control, then the covered button",
    async run(ctx) {
      await launchBridge(ctx, false);
      await ensureFixtures(ctx);
      await revealFixture(ctx, "Covered action");
      // The overlay fixture is last in the page; settle at the bottom.
      for (let attempt = 0; attempt < 3; attempt++) {
        if (!(await pageScroll(ctx, "down"))) break;
      }
      assert(await findExists(ctx, ["--text", "Covered action"]), "'Covered action' left the viewport at the page bottom");
      await clickText(ctx, "^Open covering sheet$");
      await waitCoveringSheet(ctx, 5000);
      await clickText(ctx, "^Sheet control$");
      assert(
        await waitFound(ctx, ["--text", "Overlay result: sheet handled"], 5000),
        "the sheet control did not record its click",
      );
      assert(
        await waitFound(ctx, ["--text", "Covered action"], 5000),
        "the covered button did not return after dismissing the sheet",
      );
      await clickText(ctx, "^Covered action$");
    },
    async verify(ctx) {
      assert(
        await findExists(ctx, ["--text", "Overlay result: covered clicked"]),
        "the covered button did not record its click after the sheet was dismissed",
      );
    },
  },
  {
    id: "dialog-guard",
    title: "Dismiss a guard dialog and finish the scenario",
    async run(ctx) {
      await launchBridge(ctx, false);
      await ensureFixtures(ctx);
      await revealFixture(ctx, "Guard continue");
      await clickText(ctx, "^Guard trigger$");
      assert(await waitFound(ctx, ["--text", "Fixture guard"], 5000), "guard dialog did not appear");
      await clickText(ctx, "^Got it$");
      assert(
        await waitFound(ctx, ["--text", "Guard result: cleared"], 5000),
        "dismissing the guard dialog did not record a cleared result",
      );
      await clickText(ctx, "^Guard continue$");
    },
    async verify(ctx) {
      assert(
        await findExists(ctx, ["--text", "Guard result: done"]),
        "the guard scenario did not finish after dismissing the dialog",
      );
    },
  },
  {
    id: "ambiguous-ok",
    title: "Reject duplicate OK buttons and expose candidate identities",
    async run(ctx) {
      await openTestappFixture(ctx, "Ambiguity fixture");
      assert(await waitFound(ctx, ["--text", "Section A"], 6000), "ambiguity fixture did not render Section A");
      assert(await waitFound(ctx, ["--text", "Section B"], 6000), "ambiguity fixture did not render Section B");
      const dupes = await findNodes(ctx, ["--text", "OK"]);
      assert(dupes.length >= 2, `ambiguity fixture exposes ${dupes.length} OK node(s), expected at least 2`);
      const result = await ctx.axJson<AmbiguousDoc>(
        ["auto", "click OK", "--json", "--no-lock", "--max-scroll", "0", "--timeout", "8000"],
        { timeoutMs: 12000, ok: [1] },
      );
      assert(result.code === "ambiguous", `auto click OK reported code ${JSON.stringify(result.code)}`);
      const candidates = result.candidates ?? [];
      assert(candidates.length >= 2, `ambiguity exposed ${candidates.length} candidate(s)`);
      const keys = new Set(candidates.map((candidate) => candidate.key ?? ""));
      assert(keys.size === candidates.length && !keys.has(""), "ambiguous candidates share a tree path");
      const sids = new Set(candidates.map((candidate) => candidate.sid ?? ""));
      assert(sids.size === candidates.length && !sids.has(""), "ambiguous candidates share an accessibility id");
      assert(
        candidates.every((candidate) => (candidate.text ?? "").includes("OK")),
        "an ambiguity candidate is not an OK button",
      );
      assert(
        result.observed?.pkg === TESTAPP_PKG,
        `ambiguity observed package ${JSON.stringify(result.observed?.pkg)}`,
      );
      const clicked = (result.steps ?? []).filter((step) => step.action === "click" && step.ok === true);
      assert(clicked.length === 0, "an ambiguous goal reported a successful click");
      ctx.state.candidates = candidates.length;
    },
    async verify(ctx) {
      assert((ctx.state.candidates as number) >= 2, "run recorded fewer than two candidates");
      const current = await tree(ctx);
      assert(current.pkg === TESTAPP_PKG, `foreground package is ${current.pkg}, expected the test app`);
      assert(await findExists(ctx, ["--text", "Section A"]), "ambiguity fixture lost Section A");
      assert(await findExists(ctx, ["--text", "Section B"]), "ambiguity fixture lost Section B");
      const dupes = await findNodes(ctx, ["--text", "OK"]);
      assert(dupes.length >= 2, "ambiguity fixture no longer shows both OK buttons");
    },
  },
  {
    id: "compose-lazy-reveal",
    title: "Scroll a Compose LazyColumn until a far item is composed",
    async run(ctx) {
      await openTestappFixture(ctx, "Compose fixture");
      assert(await waitFound(ctx, ["--text", "Compose item 1"], 6000), "Compose LazyColumn did not render");
      assert(
        !(await findExists(ctx, ["--text", "Compose target 27"])),
        "Compose target 27 was composed before any scroll",
      );
      let revealed = false;
      for (let attempt = 0; attempt < 12 && !revealed; attempt++) {
        revealed = await findExists(ctx, ["--text", "Compose target 27"]);
        if (revealed) break;
        const items = await findNodes(ctx, ["--text-regex", "^Compose item [0-9]+$"]);
        assert(items.length > 0, "Compose LazyColumn shows no visible items");
        const anchor = items[items.length - 1]?.text ?? "";
        assert(anchor.length > 0, "Compose list item has no text");
        const scroller = await scrollerAround(ctx, anchor);
        try {
          await scrollNode(ctx, scroller, "down");
        } catch {
          // At the edge a further scroll fails; visibility decides below.
        }
      }
      revealed = revealed || (await findExists(ctx, ["--text", "Compose target 27"]));
      ctx.state.revealed = revealed;
      assert(revealed, "scrolling the Compose LazyColumn did not compose 'Compose target 27'");
    },
    async verify(ctx) {
      assert(ctx.state.revealed === true, "run did not record the target item");
      const current = await tree(ctx);
      assert(current.pkg === TESTAPP_PKG, `foreground package is ${current.pkg}, expected the test app`);
      assert(await findExists(ctx, ["--text", "Compose target 27"]), "Compose target 27 left the tree after reveal");
    },
  },
  {
    id: "webview-semantics",
    title: "Read WebView text from the accessibility tree without OCR",
    async run(ctx) {
      await openTestappFixture(ctx, "WebView fixture");
      assert(
        await waitFoundAll(ctx, "Web fixture page", 20000),
        "WebView heading did not reach the accessibility tree",
      );
      const labels = [...labelsOf((await tree(ctx, true)).root)];
      assert(labels.includes("Web submit"), "WebView button label is missing");
      assert(
        labels.includes("Web note field") || labels.includes("Web note"),
        "WebView input label is missing",
      );
      assert(labels.some((label) => /Waiting/.test(label)), "WebView status text is missing");
    },
    async verify(ctx) {
      const labels = [...labelsOf((await tree(ctx, true)).root)];
      assert(labels.includes("Web fixture page"), "WebView heading is no longer in the tree");
      assert(labels.includes("Web submit"), "WebView button label is no longer in the tree");
      assert(labels.some((label) => /Waiting/.test(label)), "WebView status text is no longer in the tree");
    },
  },
  {
    id: "testapp-dialog",
    title: "Dismiss a dialog that is a separate window above the test app",
    async run(ctx) {
      await openTestappFixture(ctx, "Dialog fixture");
      assert(await waitFound(ctx, ["--text", "Show guard"], 6000), "dialog fixture did not render");
      await clickText(ctx, "^Show guard$");
      assert(await waitFound(ctx, ["--text", "Test guard"], 6000), "guard dialog did not appear");
      assert(await findExists(ctx, ["--text", "Got it"]), "guard dialog confirm button is missing");
      const windows = await waitTestappWindows(ctx, 1, 5000);
      const screen = (await tree(ctx)).screen;
      const dialogWindow = windows.windows.find((window) =>
        window.pkg === TESTAPP_PKG
        && (window.active === true || window.focused === true)
        && (window.bounds[2] - window.bounds[0]) * (window.bounds[3] - window.bounds[1])
          < screen.width * screen.height * 0.9
      );
      assert(dialogWindow !== undefined, `guard dialog is not a separate window above the app; ${describeWindows(windows)}`);
      ctx.state.dialogWindow = true;
      await clickText(ctx, "^Got it$");
      assert(await waitGone(ctx, ["--text", "Test guard"], 6000), "'Got it' did not dismiss the guard dialog");
      assert(await findExists(ctx, ["--text", "Show guard"]), "dialog fixture did not return after dismissal");
    },
    async verify(ctx) {
      assert(ctx.state.dialogWindow === true, "run did not observe the dialog as a separate window");
      const current = await tree(ctx);
      assert(current.pkg === TESTAPP_PKG, `foreground package is ${current.pkg}, expected the test app`);
      assert(!(await findExists(ctx, ["--text", "Test guard"])), "the guard dialog is still present");
      assert(await findExists(ctx, ["--text", "Show guard"]), "the dialog fixture control is missing");
    },
  },
];

// --- runner ---------------------------------------------------------------

function withTimeout<T>(work: () => Promise<T>, ms: number): Promise<T> {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  const timer = setTimeout(() => reject(new Error(`task timed out after ${ms}ms`)), ms);
  work().then(
    (value) => {
      clearTimeout(timer);
      resolve(value);
    },
    (error) => {
      clearTimeout(timer);
      reject(error);
    },
  );
  return promise;
}

async function preflight(ctx: Ctx): Promise<string | null> {
  const result = await spawnAx(ctx.env, ["status"], Math.min(8000, ctx.remaining()));
  if (result.timedOut) return "ax status timed out";
  if (result.code === 0) return null;
  const detail = (result.stderr || result.stdout).trim().split("\n").slice(-3).join(" | ");
  return `ax status exited ${result.code}${detail ? `: ${detail}` : ""}`;
}

function table(report: { tasks: TaskReport[]; durationMs: number }): string {
  const rows = report.tasks.map((task) => {
    const status = task.ok ? "PASS" : "FAIL";
    return `${status.padEnd(4)}  ${String(task.durationMs).padStart(6)}ms  ${task.id.padEnd(20)}  ${task.title}`;
  });
  return rows.join("\n") + `\n${report.tasks.filter((task) => task.ok).length}/${report.tasks.length} tasks passed in ${report.durationMs}ms`;
}

interface Options {
  list: boolean;
  json: boolean;
  out: string | null;
}

const USAGE = `usage: bun bench/run.ts [--list] [--json] [--out PATH]

  --list       print task ids and titles, exit 0 without touching a device
  --json       write one JSON summary to stdout (progress goes to stderr)
  --out PATH   also write the JSON summary to PATH`;

function writeSummary(options: Options, summary: unknown): void {
  if (!options.out) return;
  const target = resolve(options.out);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(summary, null, 2) + "\n");
}

function parseArgs(argv: string[]): Options {
  const options: Options = { list: false, json: false, out: null };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index] ?? "";
    if (arg === "--list") options.list = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--out") {
      const value = argv[++index];
      if (!value) throw new Error("--out needs a path");
      options.out = value;
    } else if (arg.startsWith("--out=")) {
      const value = arg.slice("--out=".length);
      if (!value) throw new Error("--out needs a path");
      options.out = value;
    } else if (arg === "--help" || arg === "-h") {
      process.stdout.write(USAGE + "\n");
      process.exit(0);
    } else {
      throw new Error(`unknown argument ${JSON.stringify(arg)}`);
    }
  }
  return options;
}

async function main(): Promise<number> {
  let options: Options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    log(`bench: ${error instanceof Error ? error.message : String(error)}`);
    log(USAGE);
    return 2;
  }

  if (options.list) {
    for (const task of TASKS) process.stdout.write(`${task.id}\t${task.title}\n`);
    return 0;
  }

  const setup = setupEnv();
  const ctx = new Ctx(setup.env);
  ctx.deadline = Date.now() + TASK_TIMEOUT_MS;
  const startedAt = new Date().toISOString();
  const started = Date.now();

  try {
    const device = probeDevice();
    log(`bench: device overlay: ${device.overlay ?? "n/a"}`);
    log(`bench: device foreground: ${device.foreground ?? "n/a"}`);

    const unreachable = await withTimeout(() => preflight(ctx), 10_000).catch((error: unknown) =>
      error instanceof Error ? error.message : String(error),
    );
    if (unreachable) {
      const detail = `bridge unreachable at ${ctx.env.AX_URL}: ${unreachable}`;
      const summary = {
        ok: false,
        reachable: false,
        url: ctx.env.AX_URL,
        device,
        startedAt,
        durationMs: Date.now() - started,
        total: 0,
        passed: 0,
        failed: 0,
        error: detail,
        tasks: [],
      };
      writeSummary(options, summary);
      log(`bench: ${detail}`);
      if (options.json) process.stdout.write(JSON.stringify(summary) + "\n");
      return 3;
    }

    const reports: TaskReport[] = [];
    for (let index = 0; index < TASKS.length; index++) {
      const task = TASKS[index]!;
      ctx.steps = [];
      ctx.state = {};
      ctx.deadline = Date.now() + TASK_TIMEOUT_MS;
      log(`[${index + 1}/${TASKS.length}] ${task.id}: ${task.title}`);
      const taskStarted = Date.now();
      let error: string | undefined;
      let diagnostics: string | undefined;
      try {
        await withTimeout(async () => {
          await task.run(ctx);
          await task.verify(ctx);
        }, TASK_TIMEOUT_MS);
      } catch (failure) {
        error = failure instanceof Error ? failure.message : String(failure);
        if (failure instanceof CheckError && !error.startsWith("task timed out")) {
          error = `check failed: ${error}`;
        }
        diagnostics = (await captureDiagnostics(ctx))?.text;
      }
      const report: TaskReport = {
        id: task.id,
        title: task.title,
        ok: error === undefined,
        durationMs: Date.now() - taskStarted,
        steps: [...ctx.steps],
        ...(error === undefined ? {} : { error }),
        ...(diagnostics === undefined ? {} : { diagnostics }),
      };
      reports.push(report);
      if (report.ok) log(`    PASS (${report.durationMs}ms)`);
      else log(`    FAIL ${error} (${report.durationMs}ms)${diagnostics ? `\n      ${diagnostics}` : ""}`);
    }

    const durationMs = Date.now() - started;
    const passed = reports.filter((report) => report.ok).length;
    const summary = {
      ok: passed === reports.length,
      reachable: true,
      url: ctx.env.AX_URL,
      device,
      startedAt,
      durationMs,
      total: reports.length,
      passed,
      failed: reports.length - passed,
      tasks: reports,
    };

    writeSummary(options, summary);
    if (options.json) process.stdout.write(JSON.stringify(summary) + "\n");
    else process.stdout.write(table(summary) + "\n");
    return summary.ok ? 0 : 1;
  } finally {
    if (setup.tempDir) {
      try {
        rmSync(setup.tempDir, { recursive: true, force: true });
      } catch {
        // best effort
      }
    }
  }
}

process.exitCode = await main();
