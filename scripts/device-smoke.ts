#!/usr/bin/env bun
/* Live on-device smoke suite against a running axbridge accessibility service.
 * Usage: bun scripts/device-smoke.ts
 * Exit: 0 pass, 1 check failed, 3 bridge unreachable/not ready.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const MCP = join(import.meta.dir, "..", "src", "mcp-bin.ts");
const TEST_APP = "dev.axui.testapp";
const TERMUX_PKG = "com.termux";

interface CmdResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function run(cmd: string[], env: Record<string, string | undefined>, stdin?: string): Promise<CmdResult> {
  const proc = Bun.spawn(cmd, {
    env,
    stdin: stdin === undefined ? "ignore" : new Response(stdin),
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

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(msg);
}

const graphDir = mkdtempSync(join(tmpdir(), "axui-device-smoke-"));
const env: Record<string, string | undefined> = { ...process.env, AX_GRAPH_DIR: graphDir };

try {
  console.log("== bridge status & doctor");
  const status = await run(["bun", CLI, "status", "--json"], env);
  if (status.code === 3) {
    console.error("device-smoke: bridge not ready; enable axbridge first");
    process.exit(3);
  }
  assert(status.code === 0, `status failed (${status.code}): ${status.stderr}`);
  const statusDoc = JSON.parse(status.stdout) as Record<string, unknown>;
  assert(statusDoc.ok === true, `status ok=false: ${status.stdout}`);
  console.log(`status  ok version=${String(statusDoc.version)} apk=${String(statusDoc.appVersion ?? "n/a")}`);

  const doctor = await run(["bun", CLI, "doctor"], env);
  assert(doctor.code === 0, `doctor failed (${doctor.code}): ${doctor.stderr}`);

  const apps = await run(["bun", CLI, "apps", "--json"], env);
  assert(apps.code === 0, `apps failed: ${apps.stderr}`);
  const appsDoc = JSON.parse(apps.stdout) as Array<{ pkg: string }>;
  const hasTestApp = appsDoc.some((a) => a.pkg === TEST_APP);
  assert(hasTestApp, `${TEST_APP} is not installed on this device`);

  async function ensureHome(): Promise<void> {
    await run(["bun", CLI, "open", TEST_APP, "--json"], env);
    for (let i = 0; i < 4; i++) {
      const check = await run(["bun", CLI, "inspect", "--query", "Compose fixture", "--json"], env);
      if (check.code === 0) {
        const doc = JSON.parse(check.stdout) as { pkg?: string; matches?: unknown[] };
        if (doc.pkg === TEST_APP && Array.isArray(doc.matches) && doc.matches.length > 0) return;
      }
      await run(["bun", CLI, "act", "key", "back"], env);
      await run(["bun", CLI, "open", TEST_APP, "--json"], env);
    }
    throw new Error("could not return dev.axui.testapp to home screen");
  }

  console.log("== testapp Compose fixture (--visual) + Nested scroll");
  await ensureHome();
  const sampleEmail = `smoke${Date.now() % 10000}@example.com`;
  const compose = await run(
    [
      "bun",
      CLI,
      "auto",
      `open ${TEST_APP}; click Compose fixture; type ${sampleEmail} into Email; click Custom checkbox control`,
      "--visual",
      "--json",
    ],
    env,
  );
  assert(compose.code === 0, `Compose --visual failed: ${compose.stdout}\n${compose.stderr}`);
  const composeDoc = JSON.parse(compose.stdout) as { ok: boolean; steps: Array<{ warnings?: string[] }> };
  assert(composeDoc.ok === true, "Compose --visual returned ok=false");
  assert(
    composeDoc.steps.some((s) => s.warnings?.some((w) => w.includes("visual bounds diff"))),
    "expected visual bounds diff verification on Custom checkbox control",
  );

  await ensureHome();
  const scrollRes = await run(
    ["bun", CLI, "auto", `open ${TEST_APP}; click Nested scroll fixture; scroll down`, "--json"],
    env,
  );
  assert(scrollRes.code === 0, `Nested scroll failed: ${scrollRes.stdout}\n${scrollRes.stderr}`);
  await ensureHome();

  console.log("== graph screens, export, and path --emit-flow");
  const screens = await run(["bun", CLI, "graph", "screens", "--app", TEST_APP, "--json"], env);
  assert(screens.code === 0, `graph screens failed: ${screens.stderr}`);
  const screensDoc = JSON.parse(screens.stdout) as { screens: Array<{ id: string }> };
  assert(screensDoc.screens.length >= 2, `expected >= 2 graph screens, got ${screensDoc.screens.length}`);

  const mmd = await run(["bun", CLI, "graph", "export", "--app", TEST_APP, "--format", "mermaid", "--json"], env);
  assert(mmd.code === 0, `graph export failed: ${mmd.stderr}`);
  const mmdDoc = JSON.parse(mmd.stdout) as { content: string };
  assert(mmdDoc.content.includes("flowchart LR"), "mermaid export missing header");

  const startId = screensDoc.screens[0]!.id;
  const targetId = screensDoc.screens[screensDoc.screens.length - 1]!.id;
  const pathRes = await run(
    ["bun", CLI, "graph", "path", targetId, "--from", startId, "--app", TEST_APP, "--emit-flow", "--json"],
    env,
  );
  if (pathRes.code === 0) {
    const pathDoc = JSON.parse(pathRes.stdout) as { ok: boolean; flow?: { steps?: unknown[] } };
    assert(pathDoc.ok && Array.isArray(pathDoc.flow?.steps), "graph path --emit-flow missing flow.steps");
  }

  console.log("== MCP handshake");
  const mcpReq =
    [
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "device-smoke", version: "0" } },
      }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    ].join("\n") + "\n";
  const mcp = await run(["bun", MCP], env, mcpReq);
  assert(mcp.code === 0, `ax-mcp failed: ${mcp.stderr}`);
  const listLine = mcp.stdout.trim().split("\n").find((line) => line.includes('"id":2'));
  assert(listLine !== undefined, "missing MCP tools/list response");
  const toolsDoc = JSON.parse(listLine!) as { result: { tools: Array<{ name: string }> } };
  assert(toolsDoc.result.tools.length === 8, `expected 8 MCP tools, got ${toolsDoc.result.tools.length}`);

  console.log("device-smoke: PASS");
} catch (err) {
  console.error(`device-smoke: FAIL: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  await run(["bun", CLI, "open", TERMUX_PKG, "--json"], env).catch(() => {});
  rmSync(graphDir, { recursive: true, force: true });
}
