import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { startFakeBridge, type FakeBridge } from "./fake-device.ts";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const BASE_ENV = process.env as Record<string, string | undefined>;

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

function envFor(bridge: FakeBridge): Record<string, string | undefined> {
  return {
    ...BASE_ENV,
    AX_URL: bridge.url,
    AX_TOKEN: bridge.token,
    AX_CONFIG_DIR: mkdtempSync(join(tmpdir(), "axui-do-")),
  };
}

function obj(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("expected an object");
  return value as Record<string, unknown>;
}

function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error("expected an array");
  return value;
}

async function runCli(args: string[], env: Record<string, string | undefined>): Promise<CliResult> {
  const proc = Bun.spawn([process.execPath, CLI, ...args], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

const bridges: FakeBridge[] = [];

async function bridge(opts: { emptyHash?: boolean; uiDelayMs?: number } = {}): Promise<FakeBridge> {
  const fake = startFakeBridge(opts);
  bridges.push(fake);
  const deadline = Date.now() + 2000;
  for (;;) {
    try {
      const res = await fetch(fake.url + "/health", { headers: { "x-ax-token": fake.token } });
      if (res.ok) return fake;
    } catch {
      // not bound yet
    }
    if (Date.now() >= deadline) throw new Error(`fake bridge at ${fake.url} did not start`);
    // Real loopback socket readiness cannot be driven by fake timers.
    await Bun.sleep(10);
  }
}

afterEach(() => {
  for (const fake of bridges.splice(0)) fake.stop();
});

describe("ax auto", () => {
  test("open, type, and click a goal string with Russian aliases", async () => {
    const fake = await bridge();
    const result = await runCli(
      ["auto", "open com.example.app; введи bob в username; нажми Login", "--json"],
      envFor(fake),
    );
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    const doc = obj(JSON.parse(result.stdout));
    expect(doc.ok).toBe(true);
    expect(list(doc.steps)).toHaveLength(3);
    for (const step of list(doc.steps).map(obj)) expect(step.verified).toBe(true);
    expect<string>(fake.state.screen).toBe("welcome");
    expect(fake.state.fields.username).toBe("bob");
  });

  test("--explore opens one hidden drawer", async () => {
    const fake = await bridge();
    fake.state.screen = "drawer";
    const result = await runCli(["auto", "нажми Wi-Fi", "--explore", "--json"], envFor(fake));
    expect(result.code).toBe(0);
    expect<string>(fake.state.screen).toBe("welcome");
    const doc = obj(JSON.parse(result.stdout));
    expect(obj(list(doc.steps)[0]).warnings).toContain(
      'opened hidden container "More options" to find "Wi-Fi"',
    );
  });

  test("resolves app labels and rejects ambiguous labels", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const opened = await runCli(["auto", "open Settings", "--json"], env);
    expect(opened.code).toBe(0);
    expect(fake.state.pkg).toBe("com.android.settings");

    const ambiguous = await runCli(["auto", "open e", "--json"], env);
    expect(ambiguous.code).toBe(2);
    expect(`${ambiguous.stdout}${ambiguous.stderr}`).toContain("ambiguous");
  });

  test("scrolls to find a target that is initially absent", async () => {
    const fake = await bridge();
    const result = await runCli(["auto", "click Hidden action", "--json", "--max-scroll", "3"], envFor(fake));
    expect(result.code).toBe(0);
    const doc = obj(JSON.parse(result.stdout));
    const steps = list(doc.steps).map(obj);
    expect(steps[0]?.verified).toBe(true);
    expect(list(steps[0]?.warnings).join(" ")).toContain("scrolled");
    expect<string>(fake.state.screen).toBe("welcome");
  });

  test("dry-run plans without mutating and reports the flow", async () => {
    const fake = await bridge();
    const result = await runCli(
      ["auto", "open com.example.app; click Login", "--dry-run", "--json"],
      envFor(fake),
    );
    expect(result.code).toBe(0);
    const doc = obj(JSON.parse(result.stdout));
    expect(doc.ok).toBe(true);
    const steps = list(doc.steps).map(obj);
    expect(steps).toHaveLength(2);
    expect(steps[0]?.verified).toBe(false);
    expect(list(steps[0]?.warnings).join(" ")).toContain("launch not executed");
    expect(fake.state.screen).toBe("login");
    expect(fake.state.lastAction).toBeNull();
    const flow = obj(doc.flow);
    expect(list(flow.steps).length).toBeGreaterThan(0);
  });

  test("keeps the audit flow only with --keep", async () => {
    const fake = await bridge();
    const result = await runCli(
      ["auto", "open com.example.app", "--dry-run", "--keep", "--json"],
      envFor(fake),
    );
    expect(result.code).toBe(0);
    const doc = obj(JSON.parse(result.stdout));
    const kept = String(doc.flowPath ?? "");
    expect(kept).not.toBe("");
    expect(existsSync(kept)).toBe(true);
    rmSync(dirname(kept), { recursive: true, force: true });
  });

  test("max-actions and max-scroll limits fail with a clear message", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const limited = await runCli(["auto", "open com.example.app; click Login", "--max-actions", "1", "--json"], env);
    expect(limited.code).toBe(1);
    expect(limited.stdout).toContain("max-actions");

    const notFound = await runCli(
      ["auto", "click definitely-absent", "--max-scroll", "0", "--json"],
      env,
    );
    expect(notFound.code).toBe(1);
    expect(notFound.stdout).toContain("not found");
  });

  test("--shot-on-fail writes a temp PNG only when the run fails", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    const failed = await runCli(
      ["auto", "click definitely-absent", "--max-scroll", "0", "--shot-on-fail", "--json"],
      env,
    );
    expect(failed.code).toBe(1);
    const doc = obj(JSON.parse(failed.stdout));
    const shotPath = String(doc.shotPath ?? "");
    expect(shotPath).not.toBe("");
    expect(existsSync(shotPath)).toBe(true);
    rmSync(dirname(shotPath), { recursive: true, force: true });

    const ok = await runCli(["auto", "open com.example.app", "--shot-on-fail", "--json"], env);
    expect(ok.code).toBe(0);
    expect(obj(JSON.parse(ok.stdout)).shotPath).toBeUndefined();
  });

  test("wait <ms> is a pause, not a text target", async () => {
    const fake = await bridge();
    const result = await runCli(["auto", "wait 100", "--json"], envFor(fake));
    expect(result.code).toBe(0);
    expect(list(JSON.parse(result.stdout).steps).map((step) => obj(step).action)).toEqual(["sleep"]);
  });

  test("wait polls for the timeout without scrolling", async () => {
    const fake = await bridge();
    const started = Date.now();
    const result = await runCli(
      ["auto", "wait Hidden action", "--timeout", "500", "--json"],
      envFor(fake),
    );
    const elapsed = Date.now() - started;
    expect(result.code).toBe(4);
    expect(result.stdout).toContain("timeout");
    expect(elapsed).toBeGreaterThanOrEqual(450);
    expect(fake.state.swipes).toBe(0);
  });

  test("retries a unique alternate selector after a no-op click", async () => {
    const fake = await bridge();
    fake.state.clickFailures = 1;
    const result = await runCli(
      ["auto", "open com.example.app; введи bob в username; click Login", "--json"],
      envFor(fake),
    );
    expect(result.code).toBe(0);
    const doc = obj(JSON.parse(result.stdout));
    const steps = list(doc.steps).map(obj);
    const click = steps[steps.length - 1];
    expect(click?.selector).toEqual([{ cls: "android.widget.Button", text: "Login" }]);
    expect(String(list(click?.warnings).join(" "))).toContain("attempt 1 did not change");
  });

  test("identical duplicate targets are ambiguous by default", async () => {
    const fake = await bridge();
    fake.state.screen = "dupes";
    fake.state.clickFailures = 1;
    const result = await runCli(["auto", "click Ghost", "--json"], envFor(fake));
    expect(result.code).toBe(1);
    const doc = obj(JSON.parse(result.stdout));
    expect(doc.code).toBe("ambiguous");
    expect(list(doc.candidates)).toHaveLength(2);
    const clickSteps = list(obj(doc.flow).steps).map(obj).filter((step) => step.click !== undefined);
    expect(clickSteps).toHaveLength(0);
  });

  test("empty hash snapshots detect text and checked mutations", async () => {
    const fake = await bridge({ emptyHash: true });
    fake.state.screen = "row";
    const result = await runCli(["auto", "click Rename; click Feature", "--json"], envFor(fake));
    expect(result.code).toBe(0);
    const doc = obj(JSON.parse(result.stdout));
    for (const step of list(doc.steps).map(obj)) expect(step.verified).toBe(true);
    expect(fake.state.renamed).toBe(true);
    expect(fake.state.featureOn).toBe(true);
  });

  test("type without text is a usage error", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    for (const goal of ["type into username", "type hello", "type hello into", "введи привет"]) {
      const result = await runCli(["auto", goal], env);
      expect(result.code).toBe(2);
      expect(`${result.stdout}${result.stderr}`).toContain("type needs");
    }
  });

  test("waits for a delayed fragment transition after a click", async () => {
    const fake = await bridge({ uiDelayMs: 300 });
    const result = await runCli(
      ["auto", "open com.example.app; type bob into username; click Login", "--json"],
      envFor(fake),
    );
    expect(result.code).toBe(0);
    const doc = obj(JSON.parse(result.stdout));
    const steps = list(doc.steps).map(obj);
    const click = steps[steps.length - 1];
    expect(click?.verified).toBe(true);
    const clickSteps = list(obj(doc.flow).steps).map(obj).filter((step) => step.click !== undefined);
    expect(clickSteps).toHaveLength(1);
  });

  test("prefers the larger clickable row over a header with the same label", async () => {
    const fake = await bridge();
    fake.state.screen = "headerrow";
    const result = await runCli(["auto", "click Wi-Fi", "--json"], envFor(fake));
    expect(result.code).toBe(0);
    const doc = obj(JSON.parse(result.stdout));
    const steps = list(doc.steps).map(obj);
    expect(steps).toHaveLength(1);
    expect(steps[0]?.selector).toEqual([{ id: "wifi-row" }]);
    const clickSteps = list(obj(doc.flow).steps).map(obj).filter((step) => step.click !== undefined);
    expect(clickSteps).toHaveLength(1);
    const warnings = String(list(steps[0]?.warnings).join(" "));
    expect(warnings).toContain("bounds=");
    expect(warnings).toContain("sid=");
    expect(warnings).toContain("wifi-header");
  });

  test("quoted targets keep semicolons and quoted text keeps 'into'", async () => {
    const fake = await bridge();
    const env = envFor(fake);
    fake.state.screen = "dupes";
    const clicked = await runCli(["auto", 'click "Save; draft"', "--json"], env);
    expect(clicked.code).toBe(0);
    expect<string>(fake.state.screen).toBe("welcome");

    fake.state.screen = "login";
    const typed = await runCli(
      ["auto", 'open com.example.app; type "a into b" into username; click Login', "--json"],
      env,
    );
    expect(typed.code).toBe(0);
    expect(fake.state.fields.username).toBe("a into b");
  });

  test("falls back to sid and target-presence checks when the tree hash is empty", async () => {
    const fake = await bridge({ emptyHash: true });
    const result = await runCli(["auto", "click Hidden action", "--json"], envFor(fake));
    expect(result.code).toBe(0);
    expect<string>(fake.state.screen).toBe("welcome");
  });

  test("unsupported goal segments are usage errors", async () => {
    const fake = await bridge();
    const result = await runCli(["auto", "teleport home"], envFor(fake));
    expect(result.code).toBe(2);
    expect(`${result.stdout}${result.stderr}`).toContain("unsupported goal segment");
  });

  test("--lock unlocks after a successful run", async () => {
    const fake = await bridge();
    const result = await runCli(
      ["auto", "open com.example.app; type bob into username", "--lock", "--json"],
      envFor(fake),
    );
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("lock: input locked");
    expect(result.stderr).toContain("lock: input unlocked");
    expect(fake.state.lock).toBeNull();
    expect(fake.state.fields.username).toBe("bob");
  });

  test("--lock unlocks after a forced failure", async () => {
    const fake = await bridge();
    const result = await runCli(["auto", "click Missing", "--lock", "--json"], envFor(fake));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("lock: input locked");
    expect(result.stderr).toContain("lock: input unlocked");
    expect(fake.state.lock).toBeNull();
  });

  test("--lock scrolls to find through the node and unlocks", async () => {
    const fake = await bridge();
    const result = await runCli(["auto", "click Hidden action", "--lock", "--json"], envFor(fake));
    expect(result.code).toBe(0);
    const doc = obj(JSON.parse(result.stdout));
    expect(doc.ok).toBe(true);
    expect<string>(fake.state.screen).toBe("welcome");
    expect(fake.state.swipes).toBeGreaterThan(0);
    expect(fake.state.lock).toBeNull();
    const warnings = [
      ...list(doc.warnings ?? []),
      ...list(doc.steps).map((step) => String(list(obj(step).warnings ?? []).join(" "))),
    ].join(" ");
    expect(warnings).toContain("node-scrolled");
  });

  test("explicit swipe fails fast while locked", async () => {
    const fake = await bridge();
    const result = await runCli(["auto", "swipe up", "--lock", "--json"], envFor(fake));
    expect(result.code).toBe(1);
    const doc = obj(JSON.parse(result.stdout));
    expect(list(doc.errors ?? []).join(" ")).toContain("gestures are unavailable while input is locked");
    expect(fake.state.swipes).toBe(0);
    expect(fake.state.lock).toBeNull();
  });

  test("scroll goal uses the node while locked", async () => {
    const fake = await bridge();
    const result = await runCli(["auto", "scroll down", "--lock", "--json"], envFor(fake));
    expect(result.code).toBe(0);
    expect(fake.state.swipes).toBeGreaterThan(0);
    expect(fake.state.lock).toBeNull();
  });

  test("--dry-run never locks", async () => {
    const fake = await bridge();
    const result = await runCli(["auto", "click Login", "--dry-run", "--lock", "--json"], envFor(fake));
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("lock: skipped during --dry-run");
    expect(fake.state.lock).toBeNull();
  });
});
