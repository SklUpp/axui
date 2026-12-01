#!/usr/bin/env bun
// Deterministic, read-only device benchmark for the ax CLI.
//
// Ten scripted tasks drive a real Android system through `ax` (src/cli.ts): open
// Settings, visit pages, navigate back, type into the bridge app's own self-test
// field, swipe a list, click a keyed node from `ax inspect`, and wait for a label.
// Every pass/fail decision comes from CLI JSON output — never a screenshot.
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
const SETTINGS_PKG = "com.android.settings";
const TASK_TIMEOUT_MS = 20_000;
const ROOT_MARKER = "^(Network & internet|Connected devices|Apps)$";
const TOP_ENTRY = "Network & internet";
// AOSP renders the label with U+2011 NON-BREAKING HYPHEN; accept any dash form.
const WIFI_LABEL = "Wi[\u2010\u2011\u2013\u2014-]Fi";
const WIFI_MARKER = `^${WIFI_LABEL}$`;
const NETWORK_LABEL = "^Network & internet$";
const ABOUT_DEVICE_LABEL = "^About (phone|emulated device|device)$";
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

async function tree(ctx: Ctx): Promise<TreeInfo> {
  return ctx.axJson<TreeInfo>(["inspect", "--full", "--json"], { timeoutMs: 8000 });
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
    if (condition.textMatches !== undefined && !new RegExp(condition.textMatches).test(node.text)) return false;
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

async function clickText(ctx: Ctx, labelRegex: string): Promise<void> {
  const nodes = await findNodes(ctx, ["--text-regex", labelRegex]);
  assert(nodes.length > 0, `no node matched ${labelRegex}`);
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

async function launchBridge(ctx: Ctx): Promise<void> {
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
  const shown = await waitFound(ctx, ["--text", name], 5000);
  if (!shown) {
    const info = await captureDiagnostics(ctx);
    fail(`bridge app did not show ${JSON.stringify(name)}; ${info?.text ?? "no tree/windows"}`);
  }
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
