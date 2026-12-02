import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BridgeClient } from "../src/client.ts";
import { buildFixCommands, renderFixCommands, runDoctor, type DoctorState, type FixCommand } from "../src/doctor.ts";
import type { Config } from "../src/config.ts";
import type { CommandResult, Health, OpArgs, OpName } from "../src/types.ts";
import { startFakeBridge, type FakeBridge } from "./fake-device.ts";

/** BridgeClient whose ping op returns a canned result or throws, via typed override. */
class PingClient extends BridgeClient {
  constructor(
    cfg: Config,
    private readonly ping: () => Promise<CommandResult>,
  ) {
    super(cfg);
  }

  override async call<O extends OpName>(
    op: O,
    args?: OpArgs[O],
    timeoutMs = 15000,
  ): Promise<CommandResult> {
    if (op === "ping") return this.ping();
    return super.call(op, args, timeoutMs);
  }
}

/** BridgeClient with a canned /health agent block, via typed override. */
class AgentHealthClient extends BridgeClient {
  constructor(
    cfg: Config,
    private readonly agent: Health["agent"],
  ) {
    super(cfg);
  }

  override async health(): Promise<Health> {
    const health = await super.health();
    return { ...health, agent: { ...this.agent } };
  }
}

/** BridgeClient with canned overlay/foreground flags, via typed override. */
class FlagsHealthClient extends BridgeClient {
  override async health(): Promise<Health> {
    return { ...(await super.health()), overlay: false, foreground: false };
  }
}

/** BridgeClient whose health check throws a non-bridge error, via typed override. */
class BoomHealthClient extends BridgeClient {
  override async health(): Promise<Health> {
    throw new Error("boom");
  }
}

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const BASE_ENV = process.env as Record<string, string | undefined>;

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

function obj(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("expected an object");
  return value as Record<string, unknown>;
}

function commands(value: unknown): FixCommand[] {
  if (!Array.isArray(value)) throw new Error("expected an array");
  return value as FixCommand[];
}

async function runCli(args: string[], env: Record<string, string | undefined>): Promise<CliResult> {
  const proc = Bun.spawn([process.execPath, CLI, ...args], { env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

function envFor(fake: FakeBridge | null, token: string): Record<string, string | undefined> {
  return {
    ...BASE_ENV,
    AX_URL: fake ? fake.url : "http://127.0.0.1:1",
    AX_TOKEN: token,
    AX_CONFIG_DIR: mkdtempSync(join(tmpdir(), "axui-doctor-")),
  };
}

function healthyState(overrides: Partial<DoctorState> = {}): DoctorState {
  return {
    configPresent: true,
    tokenPresent: true,
    unauthorized: false,
    reachable: true,
    agentConnected: true,
    agentReady: true,
    overlay: true,
    foreground: true,
    model: "Pixel 7",
    manufacturer: "Google",
    brand: "google",
    ...overrides,
  };
}

const bridges: FakeBridge[] = [];

afterEach(() => {
  for (const bridge of bridges.splice(0)) bridge.stop();
});

const TOKEN = "0123456789abcdef";

describe("doctor --fix-commands", () => {
  test("unreachable bridge exits 3 and prints adb/device remediation without the token", async () => {
    const secret = "deadbeefdeadbeef";
    const result = await runCli(["doctor", "--fix-commands", "--json"], envFor(null, secret));
    expect(result.code).toBe(3);
    expect(result.stdout).not.toContain(secret);
    expect(result.stderr).not.toContain(secret);
    expect(result.stderr).toContain("nothing is executed");
    expect(result.stderr).toContain("Termux alone cannot run these");

    const doc = obj(JSON.parse(result.stdout));
    expect(doc.ok).toBe(false);
    expect(doc.exitCode).toBe(3);
    const fixes = commands(doc.fixCommands);
    const ids = fixes.map((fix) => fix.id);
    expect(ids).toContain("start-app");
    expect(ids).toContain("accessibility-settings");
    expect(ids).toContain("enable-service");
    expect(ids).toContain("forward-port");
    expect(ids).toContain("restart-bridge");
    for (const fix of fixes) {
      expect(typeof fix.id).toBe("string");
      expect(["device", "adb"]).toContain(fix.platform);
      expect(typeof fix.description).toBe("string");
      expect(typeof fix.command).toBe("string");
    }
    const enable = fixes.find((fix) => fix.id === "enable-service");
    expect(enable?.platform).toBe("adb");
    expect(enable?.command).toBe(
      "adb shell settings put secure enabled_accessibility_services dev.axui.bridge/dev.axui.bridge.AxService",
    );
    expect(fixes.find((fix) => fix.id === "forward-port")?.command).toBe("adb forward tcp:9318 tcp:9318");
    expect(fixes.find((fix) => fix.id === "start-app")?.platform).toBe("device");
  });

  test("missing token exits 3 with init and pair commands (fake returns 401)", async () => {
    const fake = startFakeBridge();
    bridges.push(fake);
    const result = await runCli(["doctor", "--json", "--fix-commands"], envFor(fake, ""));
    expect(result.code).toBe(3);
    const doc = obj(JSON.parse(result.stdout));
    const ids = commands(doc.fixCommands).map((fix) => fix.id);
    expect(ids).toContain("init");
    expect(ids).toContain("pair");
    expect(ids).not.toContain("enable-service");
    const pair = commands(doc.fixCommands).find((fix) => fix.id === "pair");
    expect(pair?.command).toBe("ax pair '<token>'");
    expect(pair?.description).toContain("export AX_TOKEN='<token>'");
  });

  test("rejected token exits 3 and pairs again without restarting the service", async () => {
    const fake = startFakeBridge();
    bridges.push(fake);
    const result = await runCli(["doctor", "--fix-commands", "--json"], envFor(fake, "ffffffffffffffff"));
    expect(result.code).toBe(3);
    const doc = obj(JSON.parse(result.stdout));
    const ids = commands(doc.fixCommands).map((fix) => fix.id);
    expect(ids).toContain("pair");
    expect(ids).not.toContain("enable-service");
  });

  test("healthy doctor keeps exit 0 and emits no commands", async () => {
    const fake = startFakeBridge();
    bridges.push(fake);
    const env = envFor(fake, TOKEN);
    writeFileSync(join(String(env.AX_CONFIG_DIR), "config.json"), "{}\n");
    const result = await runCli(["doctor", "--fix-commands", "--json"], env);
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("doctor: all checks passed");
    const doc = obj(JSON.parse(result.stdout));
    expect(doc.fixCommands).toEqual([]);
  });

  test("without --fix-commands neither the section nor the JSON field appears", async () => {
    const fake = startFakeBridge();
    bridges.push(fake);
    const result = await runCli(["doctor", "--json"], envFor(fake, TOKEN));
    expect(result.code).toBe(0);
    expect(result.stderr).not.toContain("fix  ");
    expect(obj(JSON.parse(result.stdout)).fixCommands).toBeUndefined();
  });

  test("vendor notes use manufacturer/brand from /health, not the model code", async () => {
    const fake = startFakeBridge({ manufacturer: "Xiaomi", brand: "Redmi" });
    bridges.push(fake);
    const env = envFor(fake, TOKEN);
    writeFileSync(join(String(env.AX_CONFIG_DIR), "config.json"), "{}\n");
    const result = await runCli(["doctor", "--fix-commands"], env);
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("MIUI/HyperOS");
    expect(result.stderr).not.toContain("fix  copy-paste commands");
  });

  test("one-char token does not trip the redaction guard", async () => {
    const result = await runCli(["doctor", "--fix-commands", "--json"], envFor(null, "a"));
    expect(result.code).toBe(3);
    const doc = obj(JSON.parse(result.stdout));
    expect(commands(doc.fixCommands).length).toBeGreaterThan(0);
  });

  test("schema lists the flag and still has 21 commands", async () => {
    const fake = startFakeBridge();
    bridges.push(fake);
    const result = await runCli(["schema"], envFor(fake, TOKEN));
    expect(result.code).toBe(0);
    const doc = obj(JSON.parse(result.stdout));
    expect(Array.isArray(doc.commands) ? doc.commands.length : -1).toBe(21);
    const doctor = (doc.commands as Record<string, unknown>[]).find((command) => command.name === "doctor");
    const flags = doctor?.flags as { name: string }[];
    expect(flags.some((flag) => flag.name === "fix-commands")).toBe(true);
  });
});

describe("buildFixCommands", () => {
  test("overlay, foreground, and vendor notes are state-aware", () => {
    const { commands, notes } = buildFixCommands(
      healthyState({ overlay: false, foreground: false, model: "Xiaomi HyperOS" }),
    );
    const ids = commands.map((command) => command.id);
    expect(ids).toEqual(["overlay", "foreground"]);
    expect(commands[0]?.command).toBe("adb shell appops set dev.axui.bridge SYSTEM_ALERT_WINDOW allow");
    expect(notes.join(" ")).toContain("MIUI/HyperOS");
    expect(notes.join(" ")).toContain("Autostart");
  });

  test("ColorOS gets a vendor note and healthy state gets no commands", () => {
    expect(
      buildFixCommands(healthyState({ manufacturer: "OPPO", brand: "realme" })).notes.join(" "),
    ).toContain("ColorOS");
    expect(buildFixCommands(healthyState()).commands).toEqual([]);
  });
});

describe("runDoctor states", () => {
  test("old bridge version fails and suggests the current APK", async () => {
    const fake = startFakeBridge({ version: "0.2.9" });
    bridges.push(fake);
    const lines: string[] = [];
    const client = new BridgeClient({ url: fake.url, token: fake.token });
    const result = await runDoctor(client, { url: fake.url, token: fake.token }, { line: (m) => lines.push(m) }, {});
    expect(result.code).toBe(1);
    expect(lines.join("\n")).toContain("protocol v3");
  });

  test("non-numeric version is treated as too old", async () => {
    const fake = startFakeBridge({ version: "abc" });
    bridges.push(fake);
    const lines: string[] = [];
    const client = new BridgeClient({ url: fake.url, token: fake.token });
    const result = await runDoctor(client, { url: fake.url, token: fake.token }, { line: (m) => lines.push(m) }, {});
    expect(result.code).toBe(1);
    expect(lines.join("\n")).toContain("FAIL version");
  });

  test("unconnected service exits 3 with a hint", async () => {
    const fake = startFakeBridge();
    bridges.push(fake);
    const agent = {
      connected: false,
      ready: false,
      pkg: fake.state.pkg,
      sdk: 31,
      model: "fake-2109119DG",
      manufacturer: "Google",
      brand: "google",
      lastSeen: Date.now(),
    };
    const client = new AgentHealthClient({ url: fake.url, token: fake.token }, agent);
    const lines: string[] = [];
    const result = await runDoctor(client, { url: fake.url, token: fake.token }, { line: (m) => lines.push(m) }, {});
    expect(result.code).toBe(3);
    expect(lines.join("\n")).toContain("accessibility service is not connected");
  });

  test("overlay and foreground warnings do not fail a healthy service", async () => {
    const fake = startFakeBridge();
    bridges.push(fake);
    const client = new FlagsHealthClient({ url: fake.url, token: fake.token });
    const lines: string[] = [];
    const result = await runDoctor(client, { url: fake.url, token: fake.token }, { line: (m) => lines.push(m) }, {});
    expect(result.code).toBe(0);
    expect(lines.join("\n")).toContain("warn overlay");
    expect(lines.join("\n")).toContain("warn foreground");
  });

  test("rejected token exits 3 and offers pair without restarting the service", async () => {
    const fake = startFakeBridge();
    bridges.push(fake);
    const client = new BridgeClient({ url: fake.url, token: "ffffffffffffffff" });
    const lines: string[] = [];
    const result = await runDoctor(client, { url: fake.url, token: "ffffffffffffffff" }, { line: (m) => lines.push(m) }, { fixCommands: true });
    expect(result.code).toBe(3);
    expect(result.fixCommands.map((c) => c.id)).toContain("pair");
    expect(result.fixCommands.map((c) => c.id)).not.toContain("enable-service");
    expect(JSON.stringify({ lines, result })).not.toContain("0123456789abcdef");
  });

  test("unreachable bridge exits 3 with reachability hints", async () => {
    const fake = startFakeBridge();
    fake.stop();
    const client = new BridgeClient({ url: fake.url, token: fake.token });
    const lines: string[] = [];
    const result = await runDoctor(client, { url: fake.url, token: fake.token }, { line: (m) => lines.push(m) }, {});
    expect(result.code).toBe(3);
    expect(lines.join("\n")).toContain("is not reachable");
  });

  test("unexpected health failure exits 1", async () => {
    const fake = startFakeBridge();
    bridges.push(fake);
    const client = new BoomHealthClient({ url: fake.url, token: fake.token });
    const lines: string[] = [];
    const result = await runDoctor(client, { url: fake.url, token: fake.token }, { line: (m) => lines.push(m) }, {});
    expect(result.code).toBe(1);
    expect(lines.join("\n")).toContain("boom");
  });

  test("failed ping fails the run without marking it unreachable", async () => {
    const fake = startFakeBridge();
    bridges.push(fake);
    const client = new PingClient({ url: fake.url, token: fake.token }, async () => ({
      ok: false,
      code: "slow",
      error: "nope",
      ms: 1,
    }));
    const lines: string[] = [];
    const result = await runDoctor(client, { url: fake.url, token: fake.token }, { line: (m) => lines.push(m) }, {});
    expect(result.code).toBe(1);
    expect(lines.join("\n")).toContain("FAIL ping");
  });

  test("ping exception fails the run without marking it unreachable", async () => {
    const fake = startFakeBridge();
    bridges.push(fake);
    const client = new PingClient({ url: fake.url, token: fake.token }, async () => {
      throw new Error("ping boom");
    });
    const lines: string[] = [];
    const result = await runDoctor(client, { url: fake.url, token: fake.token }, { line: (m) => lines.push(m) }, {});
    expect(result.code).toBe(1);
    expect(lines.join("\n")).toContain("ping boom");
  });

  test("missing config and token are reported as warnings and failures", async () => {
    const fake = startFakeBridge();
    bridges.push(fake);
    const prev = process.env.AX_CONFIG_DIR;
    process.env.AX_CONFIG_DIR = mkdtempSync(join(tmpdir(), "axui-doctor-missing-"));
    try {
      const client = new BridgeClient({ url: fake.url, token: fake.token });
      const lines: string[] = [];
      const result = await runDoctor(client, { url: fake.url, token: "" }, { line: (m) => lines.push(m) }, {});
      expect(result.code).toBe(1);
      expect(lines.join("\n")).toContain("missing");
    } finally {
      if (prev === undefined) delete process.env.AX_CONFIG_DIR;
      else process.env.AX_CONFIG_DIR = prev;
    }
  });

  test("renderFixCommands groups device before adb and prints notes", async () => {
    const lines: string[] = [];
    const built = buildFixCommands(healthyState({ configPresent: false, tokenPresent: false, reachable: false }));
    renderFixCommands({ line: (m) => lines.push(m) }, built.commands, ["keep this note"]);
    const text = lines.join("\n");
    expect(text).toContain("device");
    expect(text).toContain("adb");
    expect(text.indexOf("device")).toBeLessThan(text.indexOf("adb"));
    expect(text).toContain("keep this note");
    expect(text).toContain("am start");
  });

  test("unreachable state adds an AX_URL note", async () => {
    const { notes } = buildFixCommands(healthyState({ reachable: false }));
    expect(notes.join(" ")).toContain("AX_URL");
  });
});
