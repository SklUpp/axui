#!/usr/bin/env bun
/* Closed-loop integration check: real CLI + real runner + real flow engine against the
 * protocol-level fake bridge. Runs in CI and locally without a phone.
 * Exit 0 = every documented command behaved as documented.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeBridge } from "../tests/fake-device.ts";

const dir = mkdtempSync(join(tmpdir(), "axui-e2e-"));
const bridge = startFakeBridge();
const env = {
  ...process.env,
  AX_URL: bridge.url,
  AX_TOKEN: bridge.token,
  AX_CONFIG_DIR: join(dir, "cfg"),
  AX_GRAPH_DIR: join(dir, "graphs"),
};
let failures = 0;

const script = `const PKG = "com.example.app";
await launch(PKG);
await text("Sign in").waitFor(5000);
await id("username").setText("bob");
await text("Login").click();
await textContains("Welcome, bob").waitFor(5000);
await sleep(50);
log("login ok");
exit(0);
`;
writeFileSync(join(dir, "login.js"), script);
writeFileSync(
  join(dir, "login.json"),
  JSON.stringify({
    name: "login",
    steps: [
      { launch: { app: "com.example.app" } },
      { waitFor: { sel: [{ text: "Sign in" }], timeoutMs: 5000 } },
      { type: { sel: [{ id: "username" }], text: "flowuser" } },
      { click: { sel: [{ text: "Login" }] } },
      { assert: { sel: [{ textContains: "Welcome" }], exists: true, timeoutMs: 5000 } },
      { screenshot: { path: join(dir, "shot.png") } },
      { log: "done" },
    ],
  }),
);

async function cli(args: string[], extra: Record<string, string> = {}) {
  const p = Bun.spawn(["bun", "src/cli.ts", ...args], {
    env: { ...env, ...extra },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  return { out: out.trim(), err: err.trim(), code };
}

function check(name: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " :: " + detail : ""}`);
  if (!ok) failures++;
}

function json<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

const help = await cli(["--help"]);
check("help exits 0", help.code === 0 && help.out.includes("ax pair"), `code=${help.code}`);

const status = await cli(["status"]);
check("status ok", status.code === 0 && `${status.out}${status.err}`.includes("service"), `code=${status.code}`);

const tree = await cli(["inspect", "--full", "--json"]);
check("tree json", tree.code === 0 && json<{ pkg: string }>(tree.out)?.pkg === "com.example.app");

const find = await cli(["inspect", "--query", "Item", "--all", "--json"]);
check("inspect query --all", find.code === 0 && (json<{ matched: number }>(find.out)?.matched ?? -1) === 3);

const run = await cli(["script", join(dir, "login.js")]);
check("run script", run.code === 0 && `${run.out}${run.err}`.includes("login ok"), `code=${run.code}`);
const welcome = await cli(["inspect", "--query", "Welcome, bob", "--json"]);
check("run reached welcome", welcome.code === 0 && (json<{ matched: number }>(welcome.out)?.matched ?? 0) === 1);

const flow = await cli(["flow", "run", join(dir, "login.json"), "--json"]);
check("flow run", flow.code === 0 && flow.out.includes('"ok":true'), `code=${flow.code}`);
const shot = Bun.file(join(dir, "shot.png"));
check("flow screenshot file", (await shot.exists()) && (await shot.bytes())[0] === 0x89);

const launch = await cli(["open", "Settings"]);
const settings = await cli(["inspect", "--full", "--json"]);
check(
  "launch by label",
  launch.code === 0 && json<{ pkg: string }>(settings.out)?.pkg === "com.android.settings",
);

const watch = Bun.spawn(["bun", "src/cli.ts", "watch", "--json", "--count", "1"], {
  env,
  stdout: "pipe",
  stderr: "pipe",
});
await Bun.sleep(500);
await cli(["open", "com.example.app"]);
await Bun.sleep(200);
await cli(["act", "key", "--name", "home"]);
const watchOut = (await new Response(watch.stdout).text()).trim();
check(
  "watch jsonl",
  (await watch.exited) === 0 && watchOut.split("\n").some((line) => line.includes('"kind":"ui"')),
);
check("watch used the event stream", bridge.streamConnections > 0, `streams=${bridge.streamConnections}`);

const cliShot = await cli(["screenshot", "-o", join(dir, "cli-shot.png")]);
check("shot", cliShot.code === 0 && (await Bun.file(join(dir, "cli-shot.png")).exists()));

const doctor = await cli(["doctor"]);
check("doctor", doctor.code === 0, `code=${doctor.code}`);

const bad = await cli(["status"], { AX_TOKEN: "nope" });
check("unauthorized exit 3", bad.code === 3, `code=${bad.code}`);

const screenMap = await cli(["inspect", "--json"]);
const screenDoc = json<{ pkg: string; nodes: unknown[]; truncated: boolean }>(screenMap.out);
check(
  "screen json",
  screenMap.code === 0 && screenDoc?.pkg === "com.example.app" && (screenDoc?.nodes.length ?? 0) > 0,
  `code=${screenMap.code}`,
);

const analysisRes = await cli(["inspect", "--query", "Login", "--json"]);
const analysisDoc = json<{ matched: number; matches: { recommendedKind: string }[] }>(analysisRes.out);
check(
  "analyze query",
  analysisRes.code === 0 && (analysisDoc?.matched ?? 0) > 0 && analysisDoc?.matches[0]?.recommendedKind !== undefined,
  `code=${analysisRes.code}`,
);

const doDry = await cli(["auto", "open com.example.app; click Login", "--dry-run", "--json"]);
const doDryDoc = json<{ ok: boolean; steps: unknown[] }>(doDry.out);
check("do dry-run", doDry.code === 0 && doDryDoc?.ok === true && (doDryDoc?.steps.length ?? 0) === 2, `code=${doDry.code}`);
const flowOutPath = join(dir, "emitted-flow.json");
const doFlowOut = await cli([
  "auto",
  "open com.example.app; click Login",
  "--dry-run",
  "--no-visual",
  "--emit-flow",
  "--flow-out",
  flowOutPath,
  "--json",
]);
const doFlowOutDoc = json<{ ok?: boolean; flowOut?: string; flow?: { steps?: { click?: unknown }[] } }>(doFlowOut.out);
const emittedFlowFile = await Bun.file(flowOutPath).exists();
check(
  "auto --emit-flow --flow-out --no-visual",
  doFlowOut.code === 0 &&
    doFlowOutDoc?.ok === true &&
    doFlowOutDoc?.flowOut === flowOutPath &&
    (doFlowOutDoc?.flow?.steps?.length ?? 0) === 3 &&
    doFlowOutDoc?.flow?.steps?.[2]?.click !== undefined &&
    emittedFlowFile,
  `code=${doFlowOut.code} flowSteps=${doFlowOutDoc?.flow?.steps?.length ?? 0}`,
);

const doRun = await cli(["auto", "open com.example.app; введи eve в username; нажми Login", "--json"]);
const doRunDoc = json<{ ok: boolean; steps: { verified: boolean }[] }>(doRun.out);
check(
  "do run",
  doRun.code === 0 && doRunDoc?.ok === true && (doRunDoc?.steps.every((step) => step.verified) ?? false),
  `code=${doRun.code}`,
);

const graphScreens = await cli(["graph", "screens", "--app", "com.example.app", "--json"]);
const graphScreensDoc = json<{ screens?: { id: string }[] }>(graphScreens.out);
const recordedIds = (graphScreensDoc?.screens ?? []).map((entry) => entry.id);
check(
  "graph recorded screens from auto",
  graphScreens.code === 0 && recordedIds.length >= 2,
  `code=${graphScreens.code} count=${recordedIds.length}`,
);

let graphFrom = recordedIds[0] ?? "";
let graphTo = recordedIds[1] ?? "";
let graphPath =
  recordedIds.length >= 2
    ? await cli(["graph", "path", graphTo, "--app", "com.example.app", "--from", graphFrom, "--json"])
    : { code: 1, out: "", err: "" };
if (graphPath.code !== 0 && recordedIds.length >= 2) {
  [graphFrom, graphTo] = [graphTo, graphFrom];
  graphPath = await cli(["graph", "path", graphTo, "--app", "com.example.app", "--from", graphFrom, "--json"]);
}
const graphPathDoc = json<{ ok?: boolean; found?: boolean; steps?: unknown[] }>(graphPath.out);
check(
  "graph path finds recorded route",
  graphPath.code === 0 && graphPathDoc?.ok === true && (graphPathDoc?.steps?.length ?? 0) >= 1,
  `code=${graphPath.code}`,
);

await cli(["open", "com.example.app"]);
const waited = await cli(["act", "wait", "--json", "--text", "Login", "--timeout", "2000"]);
const waitDoc = json<{ found: boolean }>(waited.out);
check("wait json", waited.code === 0 && waitDoc?.found === true, `code=${waited.code}`);

const schema = await cli(["schema"]);
const schemaDoc = json<{ commands: unknown[] }>(schema.out);
check("schema catalog", schema.code === 0 && (schemaDoc?.commands.length ?? 0) === 23, `code=${schema.code}`);

const lockOn = await cli(["lock", "on", "--message", "e2e", "--timeout", "60000", "--json"]);
const lockOnDoc = json<{ locked: boolean; overlay: string | null; expiresAt?: number }>(lockOn.out);
check(
  "lock on",
  lockOn.code === 0 &&
    lockOnDoc?.locked === true &&
    lockOnDoc?.overlay === "accessibility" &&
    typeof lockOnDoc?.expiresAt === "number",
  `code=${lockOn.code}`,
);
const lockStatus = await cli(["lock", "--json"]);
check("lock status", lockStatus.code === 0 && json<{ locked: boolean }>(lockStatus.out)?.locked === true, `code=${lockStatus.code}`);
const lockOff = await cli(["lock", "off", "--json"]);
check(
  "lock off",
  lockOff.code === 0 && json<{ locked: boolean; overlay: string | null }>(lockOff.out)?.locked === false,
  `code=${lockOff.code}`,
);

const current = await cli(["inspect", "--json"]);
const currentDoc = json<{ pkg: string; activity: string }>(current.out);
check(
  "current json",
  current.code === 0 && currentDoc?.pkg === "com.example.app" && (currentDoc?.activity.length ?? 0) > 0,
  `code=${current.code}`,
);

const clipSet = await cli(["clipboard", "set", "e2e clipboard", "--json"]);
const clipGet = await cli(["clipboard", "get", "--json"]);
const clipDoc = json<{ text: string }>(clipGet.out);
check(
  "clipboard round trip",
  clipSet.code === 0 && clipGet.code === 0 && clipDoc?.text === "e2e clipboard",
  `code=${clipGet.code}`,
);

const gestureRes = await cli(["act", "gesture", "--path", "100,100;200,300;300,500", "--ms", "200", "--json"]);
const gestureDoc = json<{ action: string; points: unknown[] }>(gestureRes.out);
check(
  "gesture json",
  gestureRes.code === 0 && gestureDoc?.action === "gesture" && (gestureDoc?.points.length ?? 0) === 3,
  `code=${gestureRes.code}`,
);

const recorded = await cli(["flow", "record", "--duration", "500", "--json"]);
const recordedDoc = json<{ steps: { launch?: { app: string } }[] }>(recorded.out);
check(
  "record empty flow",
  recorded.code === 0 &&
    (recordedDoc?.steps.length ?? 0) === 1 &&
    recordedDoc?.steps[0]?.launch?.app === "com.example.app",
  `code=${recorded.code}`,
);

const idle = await cli(["inspect", "--wait-idle", "--json"]);
const idleDoc = json<{ stable: boolean; hash: string }>(idle.out);
check(
  "idle json",
  idle.code === 0 && idleDoc?.stable === true && (idleDoc?.hash.length ?? 0) === 16,
  `code=${idle.code}`,
);

const windows = await cli(["inspect", "--windows", "--json"]);
const windowsDoc = json<{ activeId: number; windows: unknown[] }>(windows.out);
check(
  "windows json",
  windows.code === 0 && (windowsDoc?.windows.length ?? 0) > 0,
  `code=${windows.code}`,
);

const fullTreeRes = await cli(["inspect", "--full", "--json"]);
const fullTree = json<{ hash: string; root: unknown }>(fullTreeRes.out);
const interactiveRes = await cli(["inspect", "--full", "--json", "--interactive"]);
const interactiveTree = json<{ root: unknown }>(interactiveRes.out);
const countNodes = (value: unknown): number => {
  if (!value || typeof value !== "object") return 0;
  const rec = value as Record<string, unknown>;
  let total = 1;
  const children = Array.isArray(rec.children) ? rec.children : [];
  for (const child of children) total += countNodes(child);
  return total;
};
check(
  "tree interactive",
  fullTreeRes.code === 0 &&
    interactiveRes.code === 0 &&
    countNodes(interactiveTree?.root) < countNodes(fullTree?.root),
  `code=${interactiveRes.code}`,
);

const sinceRes = await cli(["inspect", "--full", "--json", "--since", fullTree?.hash ?? ""]);
const sinceDoc = json<{ unchanged?: boolean; hash?: string }>(sinceRes.out);
check(
  "tree since unchanged",
  sinceRes.code === 0 && sinceDoc?.unchanged === true && sinceDoc?.hash === fullTree?.hash,
  `code=${sinceRes.code}`,
);

const batchRes = await cli([
  "act",
  "--json",
  "--steps",
  JSON.stringify([{ op: "idle", args: { timeoutMs: 200, quietMs: 50 } }]),
]);
const batchDoc = json<{ ok?: boolean; results?: unknown[] }>(batchRes.out);
check(
  "batch json",
  batchRes.code === 0 && batchDoc?.ok === true && (batchDoc?.results?.length ?? 0) === 1,
  `code=${batchRes.code}`,
);
const scrollUntilRes = await fetch(`${bridge.url}/cmd`, {
  method: "POST",
  headers: { "content-type": "application/json", "x-ax-token": bridge.token },
  body: JSON.stringify({ op: "scrollUntil", args: { text: "Login", maxScrolls: 2 } }),
});
const scrollUntilDoc = (await scrollUntilRes.json()) as {
  ok?: boolean;
  value?: { found?: boolean; scrolls?: number; node?: { text?: string } };
};
check(
  "scrollUntil op round trip",
  scrollUntilRes.status === 200 &&
    scrollUntilDoc.ok === true &&
    scrollUntilDoc.value?.found === true &&
    scrollUntilDoc.value?.node?.text === "Login",
  `status=${scrollUntilRes.status}`,
);

const mcp = Bun.spawn(["bun", "src/cli.ts", "mcp"], { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
const mcpText = new Response(mcp.stdout).text();
mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
mcp.stdin.write(
  JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "ax_inspect", arguments: {} } }) +
    "\n",
);
if (recordedIds.length >= 2) {
  mcp.stdin.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "ax_graph_path",
        arguments: {
          app: "com.example.app",
          fromScreenId: graphFrom,
          toScreenId: graphTo,
        },
      },
    }) + "\n",
  );
}
await mcp.stdin.flush();
mcp.stdin.end();
const [mcpCode, mcpRaw] = await Promise.all([mcp.exited, mcpText]);
const mcpLines = mcpRaw
  .trim()
  .split("\n")
  .map((line) => json<Record<string, unknown>>(line));
const toolsResult = mcpLines[1]?.result as { tools?: { name?: string }[] } | undefined;
const toolNames = (toolsResult?.tools ?? []).map((tool) => tool.name);
const callMsg = mcpLines[2];
const callResult = callMsg?.result as { structuredContent?: { pkg?: string } } | undefined;
const graphMcpMsg = mcpLines[3];
const graphMcpResult = graphMcpMsg?.result as { structuredContent?: { found?: boolean; steps?: unknown[] } } | undefined;
check(
  "mcp tools/list is the 8 unified tools",
  mcpCode === 0 &&
    toolNames.length === 8 &&
    ["ax_inspect", "ax_act", "ax_auto", "ax_screenshot", "ax_app", "ax_service", "ax_flow", "ax_graph_path"].every(
      (name) => toolNames.includes(name),
    ),
  `code=${mcpCode} tools=${toolNames.join(",")}`,
);
check(
  "mcp tools/call round trip",
  mcpCode === 0 &&
    mcpLines.length === (recordedIds.length >= 2 ? 4 : 3) &&
    mcpLines[0]?.result !== undefined &&
    callResult?.structuredContent?.pkg === "com.example.app" &&
    (recordedIds.length < 2 ||
      (graphMcpResult?.structuredContent?.found === true && (graphMcpResult?.structuredContent?.steps?.length ?? 0) >= 1)),
  `code=${mcpCode}`,
);
bridge.stop();
rmSync(dir, { recursive: true, force: true });
console.log(failures === 0 ? "E2E PASS" : `E2E FAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);
