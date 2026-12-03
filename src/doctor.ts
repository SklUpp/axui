// `ax doctor`: diagnose config, reachability, token and accessibility-service state.
// `ax connect`: the same checks, but it may start the app, forward adb, and save the token.
import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { UsageError } from "./args.ts";
import { BridgeClient, BridgeError } from "./client.ts";
import {
  assertLoopbackUrl,
  configPath,
  readSavedConfig,
  saveConfig,
  type Config,
} from "./config.ts";
import type { Health } from "./types.ts";

export interface DoctorIo {
  line(message: string): void;
}

export type FixPlatform = "device" | "adb";

export interface FixCommand {
  id: string;
  platform: FixPlatform;
  description: string;
  command: string;
}

export interface DoctorOptions {
  /** Print copy-paste remediation commands; never executes them. */
  fixCommands?: boolean;
}

export interface DoctorResult {
  code: number;
  fixCommands: FixCommand[];
}

/** Fully qualified accessibility-service component required by `settings put`. */
export const SERVICE_COMPONENT = "dev.axui.bridge/dev.axui.bridge.AxService";
export const BRIDGE_PKG = "dev.axui.bridge";

export interface DoctorState {
  configPresent: boolean;
  tokenPresent: boolean;
  unauthorized: boolean;
  reachable: boolean;
  agentConnected: boolean;
  agentReady: boolean;
  overlay: boolean | undefined;
  foreground: boolean | undefined;
  model: string;
  manufacturer: string;
  brand: string;
}

function versionAtLeast(version: string, major: number, minor: number): boolean {
  const parts = version.split(".");
  const maj = Number(parts[0]);
  const min = Number(parts[1]);
  if (!Number.isFinite(maj) || !Number.isFinite(min)) return false;
  return maj > major || (maj === major && min >= minor);
}

const stderrIo: DoctorIo = {
  line(message: string): void {
    process.stderr.write(message + "\n");
  },
};

function vendorNotes(manufacturer: string, brand: string, model: string): string[] {
  const name = `${manufacturer} ${brand} ${model}`.toUpperCase();
  if (/MIUI|HYPEROS|XIAOMI|REDMI|POCO/.test(name)) {
    return [
      "MIUI/HyperOS: enable Autostart for axbridge, set Battery saver to No restrictions, and re-enable accessibility after a reboot if it is revoked.",
    ];
  }
  if (/COLOROS|OPPO|REALME|ONEPLUS/.test(name)) {
    return [
      "ColorOS: allow Auto-launch for axbridge, set battery usage to Unrestricted, and re-enable accessibility after a reboot if it is revoked.",
    ];
  }
  return [];
}

/**
 * Safe, explicit remediation for the current state. Commands are only printed,
 * never executed, and the token is always the `<token>` placeholder.
 */
export function buildFixCommands(state: DoctorState): { commands: FixCommand[]; notes: string[] } {
  const commands: FixCommand[] = [];
  if (!state.configPresent) {
    commands.push({
      id: "init",
      platform: "device",
      description: "Create an empty config file (pairing also creates it).",
      command: "ax init",
    });
  }
  if (!state.tokenPresent || state.unauthorized) {
    commands.push({
      id: "pair",
      platform: "device",
      description:
        "Replace <token> with the 16-char token shown in axbridge. Current shell only: export AX_TOKEN='<token>'.",
      command: "ax pair '<token>'",
    });
  }

  const serviceDown =
    !state.unauthorized && (!state.reachable || !state.agentConnected || !state.agentReady);
  if (serviceDown) {
    commands.push(
      {
        id: "start-app",
        platform: "device",
        description: "Open axbridge so the token and accessibility toggle are visible.",
        command: "am start -n dev.axui.bridge/.MainActivity",
      },
      {
        id: "accessibility-settings",
        platform: "device",
        description: "Open the system accessibility settings; enable axbridge there.",
        command: "am start -a android.settings.ACCESSIBILITY_SETTINGS",
      },
      {
        id: "enable-service",
        platform: "adb",
        description:
          "Append axbridge to the enabled accessibility services without replacing other services. Pass your device serial.",
        command: "ax connect --adb <serial> --enable-service",
      },
      {
        id: "forward-port",
        platform: "adb",
        description: "Expose the device bridge port to this PC (needed when ax runs on the PC).",
        command: "adb forward tcp:9318 tcp:9318",
      },
      {
        id: "restart-bridge",
        platform: "adb",
        description: "Force-stop axbridge and relaunch it; then re-enable accessibility if needed.",
        command: `adb shell am force-stop ${BRIDGE_PKG} && adb shell am start -n dev.axui.bridge/.MainActivity`,
      },
    );
  }
  if (state.overlay === false) {
    commands.push({
      id: "overlay",
      platform: "adb",
      description: "Grant Display over other apps (SYSTEM_ALERT_WINDOW) for reliable background launches.",
      command: `adb shell appops set ${BRIDGE_PKG} SYSTEM_ALERT_WINDOW allow`,
    });
  }
  if (state.foreground === false) {
    commands.push({
      id: "foreground",
      platform: "device",
      description:
        "Background launches need the foreground service; enable POST_NOTIFICATIONS for axbridge and re-open it.",
      command: "am start -n dev.axui.bridge/.MainActivity",
    });
  }

  const notes = vendorNotes(state.manufacturer, state.brand, state.model);
  if (!state.reachable) {
    notes.push("ax must reach the bridge at its AX_URL; run the adb commands from a PC, not from Termux.");
  }
  return { commands, notes };
}

function assertNoToken(commands: FixCommand[], notes: string[], token: string): void {
  // Short tokens (e.g. a one-char AX_TOKEN) would match ordinary words.
  if (token.length < 8) return;
  const rendered = JSON.stringify({ commands, notes });
  if (rendered.includes(token)) {
    throw new Error("doctor: refusing to print fix commands that contain the token");
  }
}

/** Human section: device-local commands first, then PC/adb commands, then notes. */
export function renderFixCommands(io: DoctorIo, commands: FixCommand[], notes: string[]): void {
  if (commands.length > 0) {
    io.line("fix  copy-paste commands (nothing is executed)");
    for (const platform of ["device", "adb"] as const) {
      const group = commands.filter((command) => command.platform === platform);
      if (group.length === 0) continue;
      if (platform === "device") {
        io.line("     device  run where ax runs (Termux on the phone, or a PC after adb forward)");
      } else {
        io.line("     adb     run on a PC over USB; Termux alone cannot run these");
      }
      for (const command of group) {
        io.line(`       ${command.command}`);
        io.line(`       # ${command.id}: ${command.description}`);
      }
    }
  }
  for (const note of notes) io.line(`     note  ${note}`);
}

export async function runDoctor(
  client: BridgeClient,
  cfg: Config,
  io: DoctorIo = stderrIo,
  opts: DoctorOptions = {},
): Promise<DoctorResult> {
  let failures = 0;
  let unreachable = false;
  const state: DoctorState = {
    configPresent: false,
    tokenPresent: Boolean(cfg.token),
    unauthorized: false,
    reachable: false,
    agentConnected: false,
    agentReady: false,
    overlay: undefined,
    foreground: undefined,
    model: "",
    manufacturer: "",
    brand: "",
  };

  try {
    state.configPresent = statSync(configPath()).isFile();
  } catch {
    state.configPresent = false;
  }
  io.line(`${state.configPresent ? "ok  " : "warn"} config  ${configPath()} ${state.configPresent ? "found" : "missing"}`);
  if (!state.configPresent) io.line("     hint  run `ax pair '<token>'` or set AX_TOKEN (and AX_URL)");

  if (cfg.token) {
    io.line("ok   token   configured");
  } else {
    failures++;
    io.line("FAIL token   missing");
    io.line("     hint  copy the 16-char token shown in axbridge and run `ax pair '<token>'`");
  }

  try {
    const health = await client.health();
    state.reachable = true;
    state.overlay = typeof health.overlay === "boolean" ? health.overlay : undefined;
    state.foreground = typeof health.foreground === "boolean" ? health.foreground : undefined;
    const apkTag = typeof health.appVersion === "string" && health.appVersion !== "" ? `, apk ${health.appVersion}` : "";
    io.line(`ok   server  ${client.url} (version ${health.version}${apkTag})`);
    if (!versionAtLeast(typeof health.version === "string" ? health.version : "", 0, 3)) {
      failures++;
      io.line(
        `FAIL version ${health.version || "unknown"} < 0.3.0; missing protocol v3 ops (idle, act, windows) or the input lock`,
      );
      io.line("     hint  install the current axbridge APK (protocol v3.2)");
    }
    if (health.overlay === false) {
      io.line("warn overlay not granted; background launches may time out (MainActivity \"Allow launching apps\")");
    }
    if (health.foreground === false) {
      io.line("warn foreground service is off; background activity launches may be blocked");
    }
    const agent = health.agent;
    state.agentConnected = Boolean(agent && agent.connected);
    state.agentReady = Boolean(agent && agent.ready);
    state.model = typeof agent?.model === "string" ? agent.model : "";
    state.manufacturer = typeof agent?.manufacturer === "string" ? agent.manufacturer : "";
    state.brand = typeof agent?.brand === "string" ? agent.brand : "";
    if (agent && agent.connected && agent.ready) {
      io.line(`ok   service connected, active package ${agent.pkg || "(none)"} (sdk ${agent.sdk})`);
    } else {
      unreachable = true;
      io.line("FAIL service accessibility service is not connected");
      io.line("     hint  open axbridge and enable its accessibility service (Settings > Accessibility)");
      io.line("     hint  the HTTP server only runs while the service is bound");
    }
  } catch (err) {
    if (err instanceof BridgeError && err.code === "unauthorized") {
      failures++;
      state.unauthorized = true;
      state.reachable = true;
      io.line(`FAIL server  ${client.url} rejected the token`);
      io.line("     hint  token mismatch: copy the token shown in axbridge and run `ax pair '<token>'`");
      return finish(3);
    }
    if (err instanceof BridgeError && (err.code === "unreachable" || err.code === "no_bridge")) {
      failures++;
      io.line(`FAIL server  ${client.url} is not reachable`);
      io.line("     hint  start axbridge, enable its accessibility service, and check AX_URL");
      io.line("     hint  the server listens on 127.0.0.1:9318 only while the service is enabled");
      return finish(3);
    }
    failures++;
    io.line(`FAIL server  ${err instanceof Error ? err.message : String(err)}`);
    return finish(1);
  }

  try {
    const ping = await client.call("ping", {}, 5000);
    if (ping.ok) {
      io.line("ok   ping    accessibility bridge responds");
    } else {
      failures++;
      io.line(`FAIL ping    ${ping.code ?? "error"}: ${ping.error ?? "no response"}`);
    }
  } catch (err) {
    failures++;
    io.line(`FAIL ping    ${err instanceof Error ? err.message : String(err)}`);
    if (err instanceof BridgeError && err.code === "unreachable") unreachable = true;
  }

  if (unreachable) return finish(3);
  if (failures > 0) return finish(1);
  io.line("doctor: all checks passed");
  return finish(0);

  function finish(code: number): DoctorResult {
    const commands: FixCommand[] = [];
    const notes: string[] = [];
    if (opts.fixCommands) {
      const built = buildFixCommands(state);
      commands.push(...built.commands);
      notes.push(...built.notes);
      assertNoToken(commands, notes, cfg.token);
      renderFixCommands(io, commands, notes);
    }
    return { code, fixCommands: commands };
  }
}

// --- connect --------------------------------------------------------------

export interface ConnectIo {
  line(message: string): void;
}

const connectIo: ConnectIo = { line: (message) => process.stderr.write(message + "\n") };

export interface ConnectOptions {
  url?: string;
  adbSerial?: string;
  installPath?: string;
  enableService?: boolean;
}

export interface ConnectResult {
  url: string;
  via: "local" | "adb";
  device?: string;
  forwarded: boolean;
  installed: boolean;
  tokenImported: boolean;
}

const MAIN_ACTIVITY = "dev.axui.bridge/.MainActivity";
const TOKEN_XML = /<string name="token">([0-9a-f]{16})<\/string>/;

interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** argv-only spawn: no shell, so serials/paths cannot inject commands. */
function runArgv(cmd: string, args: string[], timeoutMs = 5000): RunResult {
  const result = spawnSync(cmd, args, { encoding: "utf8", timeout: timeoutMs, maxBuffer: 1024 * 1024 });
  const timedOut = Boolean(result.error && (result.error as NodeJS.ErrnoException).code === "ETIMEDOUT");
  return {
    status: result.status,
    stdout: typeof result.stdout === "string" ? result.stdout : "",
    stderr: typeof result.stderr === "string" ? result.stderr : "",
    timedOut,
  };
}

function failureDetail(result: RunResult): string {
  const text = (result.stderr || result.stdout).trim();
  const line = text.split(/\r?\n/).find((entry) => entry.trim() !== "") ?? "";
  return line.slice(0, 200);
}

function unreachable(message: string): BridgeError {
  return new BridgeError(message, "unreachable", 0);
}

function deviceError(message: string): BridgeError {
  return new BridgeError(message, "device_error", 0);
}

function delay(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

interface AdbDevice {
  serial: string;
  state: string;
}

function listDevices(adb: string): AdbDevice[] {
  const result = runArgv(adb, ["devices"], 4000);
  if (result.status !== 0 || result.timedOut) {
    const detail = failureDetail(result);
    throw unreachable(`adb devices failed${detail ? `: ${detail}` : ""}`);
  }
  const devices: AdbDevice[] = [];
  for (const line of result.stdout.split(/\r?\n/).slice(1)) {
    const [serial, state] = line.trim().split(/\s+/);
    if (serial && state) devices.push({ serial, state });
  }
  return devices;
}

function deviceStateError(device: AdbDevice): BridgeError {
  if (device.state === "unauthorized") {
    return unreachable(`adb device ${device.serial} is unauthorized: accept the USB debugging prompt on the phone`);
  }
  if (device.state === "offline") {
    return unreachable(`adb device ${device.serial} is offline: reconnect the cable and retry`);
  }
  return unreachable(`adb device ${device.serial} is ${device.state}: check the cable and USB mode`);
}

function selectDevice(adb: string, serial: string): string {
  const device = listDevices(adb).find((candidate) => candidate.serial === serial);
  if (!device) throw unreachable(`adb device ${serial} is not attached (see adb devices)`);
  if (device.state !== "device") throw deviceStateError(device);
  return device.serial;
}

/** One attached device is used automatically; multiple need --adb. */
function pickDevice(adb: string): { serial?: string; problem?: string } {
  const devices = listDevices(adb);
  const usable = devices.filter((device) => device.state === "device");
  if (usable.length > 1) {
    const serials = usable.map((device) => device.serial).join(", ");
    throw new UsageError(`multiple adb devices (${serials}); choose one with --adb SERIAL`);
  }
  const [only] = usable;
  if (only) return { serial: only.serial };
  const [bad] = devices;
  if (!bad) return { problem: "no adb device is attached (adb devices)" };
  throw deviceStateError(bad);
}

function packageInstalled(adb: string, serial: string): boolean {
  const result = runArgv(adb, ["-s", serial, "shell", "pm", "path", BRIDGE_PKG], 5000);
  return result.status === 0 && !result.timedOut && /package:/.test(result.stdout);
}

function installApk(adb: string, serial: string, path: string): void {
  if (!existsSync(path) || !statSync(path).isFile()) throw new UsageError(`APK not found: ${path}`);
  const result = runArgv(adb, ["-s", serial, "install", "-r", path], 120000);
  if (result.status !== 0 || result.timedOut) {
    const detail = failureDetail(result);
    throw deviceError(`adb install failed${detail ? `: ${detail}` : ""}; check the APK path`);
  }
}

function forwardPort(adb: string, serial: string, port: string): { ok: boolean; error?: string } {
  const result = runArgv(adb, ["-s", serial, "forward", `tcp:${port}`, `tcp:${port}`], 5000);
  if (result.status === 0 && !result.timedOut) return { ok: true };
  return { ok: false, error: failureDetail(result) || "adb forward failed" };
}

function enableService(adb: string, serial: string): void {
  const get = runArgv(
    adb,
    ["-s", serial, "shell", "settings", "get", "secure", "enabled_accessibility_services"],
    5000,
  );
  if (get.status !== 0 || get.timedOut) {
    throw deviceError("could not read enabled_accessibility_services over adb; enable axbridge once in Settings > Accessibility");
  }
  const raw = get.stdout.trim();
  const existing = raw === "" || raw === "null"
    ? []
    : raw.split(":").map((entry) => entry.trim()).filter(Boolean);
  const next = existing.includes(SERVICE_COMPONENT) ? existing : [...existing, SERVICE_COMPONENT];
  const put = runArgv(
    adb,
    ["-s", serial, "shell", "settings", "put", "secure", "enabled_accessibility_services", next.join(":")],
    5000,
  );
  if (put.status !== 0 || put.timedOut) {
    throw deviceError("could not enable the accessibility service over adb; enable axbridge once in Settings > Accessibility");
  }
  const enabled = runArgv(
    adb,
    ["-s", serial, "shell", "settings", "put", "secure", "accessibility_enabled", "1"],
    5000,
  );
  if (enabled.status !== 0 || enabled.timedOut) {
    throw deviceError("could not set accessibility_enabled over adb; enable axbridge once in Settings > Accessibility");
  }
  const start = runArgv(adb, ["-s", serial, "shell", "am", "start", "-n", MAIN_ACTIVITY], 5000);
  if (start.status !== 0 || start.timedOut) {
    throw deviceError("could not open axbridge on the device; open it manually once");
  }
}

function importToken(adb: string, serial: string): string {
  const result = runArgv(
    adb,
    ["-s", serial, "shell", "run-as", BRIDGE_PKG, "cat", "shared_prefs/axbridge.xml"],
    5000,
  );
  const match = result.status === 0 && !result.timedOut ? result.stdout.match(TOKEN_XML) : null;
  if (!match?.[1]) {
    throw new BridgeError(
      "cannot read the bridge token from this APK (likely a non-debug build); open axbridge, copy the token shown there, and run `ax pair <token>`",
      "unauthorized",
      401,
    );
  }
  return match[1];
}

function startLocalActivity(am: string): boolean {
  const result = runArgv(am, ["start", "-n", MAIN_ACTIVITY], 5000);
  return result.status === 0 && !result.timedOut;
}

/**
 * One-command connect: probe, optionally install/forward/enable over adb, import the
 * token from a debug APK, and persist the working URL+token. The token is never logged.
 */
export async function runConnect(
  cfg: Config,
  opts: ConnectOptions = {},
  io: ConnectIo = connectIo,
): Promise<ConnectResult> {
  const url = opts.url ?? cfg.url;
  assertLoopbackUrl(url);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new UsageError(`--url is not a valid URL: ${url}`);
  }
  const port = parsed.port !== "" ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new UsageError(`invalid port in ${url}`);

  let token = cfg.token;
  const adb = Bun.which("adb");
  let serial: string | undefined;
  let deviceProblem: string | undefined;
  if (opts.adbSerial !== undefined) {
    if (!adb) throw new UsageError("--adb needs the adb binary on PATH");
    serial = selectDevice(adb, opts.adbSerial);
  } else if (adb) {
    const picked = pickDevice(adb);
    serial = picked.serial;
    deviceProblem = picked.problem;
  }
  if (opts.installPath !== undefined) {
    if (!adb) throw new UsageError("--install needs adb on PATH");
    if (!serial) throw unreachable(deviceProblem ?? "no adb device is attached; connect the phone and retry");
  }
  if (opts.enableService) {
    if (!adb) throw new UsageError("--enable-service needs adb on PATH");
    if (!serial) throw unreachable(deviceProblem ?? "no adb device is attached; connect the phone and retry");
  }

  let installed = false;
  let forwarded = false;
  let forwardError: string | undefined;
  let tokenImported = false;

  if (adb && serial) {
    io.line(`connect: adb device ${serial}`);
    if (opts.installPath !== undefined) {
      io.line(`connect: installing ${opts.installPath}`);
      installApk(adb, serial, opts.installPath);
      installed = true;
    }
    if (!packageInstalled(adb, serial)) {
      throw unreachable(
        `axbridge is not installed on ${serial}; run \`ax connect --install <apk>\` or install the APK manually`,
      );
    }
    const forward = forwardPort(adb, serial, String(port));
    forwarded = forward.ok;
    if (forward.ok) {
      io.line(`connect: forwarding tcp:${port} to device tcp:${port}`);
    } else {
      forwardError = forward.error ?? "unknown error";
      io.line(`connect: warning: adb forward tcp:${port} failed (${forwardError}); trying anyway`);
    }
    if (opts.enableService) {
      io.line("connect: enabling the accessibility service over adb");
      enableService(adb, serial);
    }
  }

  let client = new BridgeClient({ url, token });
  let health: Health | undefined;
  let lastError: BridgeError | undefined;
  const probe = async (): Promise<void> => {
    try {
      health = await client.health(3000);
      lastError = undefined;
    } catch (err) {
      if (!(err instanceof BridgeError)) throw err;
      health = undefined;
      lastError = err;
    }
  };

  /** Slow service binding: probe immediately, then up to five 500 ms retries. */
  const probeUntil = async (attempts = 6): Promise<void> => {
    for (let attempt = 0; attempt < attempts && !health; attempt++) {
      if (attempt > 0) await delay(500);
      await probe();
    }
  };

  io.line(`connect: probing ${url}`);
  await probe();

  const am = Bun.which("am") ?? (existsSync("/system/bin/am") ? "/system/bin/am" : null);
  if (!health && !(adb && serial) && am) {
    io.line("connect: starting axbridge on this device");
    if (startLocalActivity(am) && lastError?.code !== "unauthorized") await probeUntil();
  }

  if (!health && adb && serial && opts.enableService) await probeUntil();

  if (!health && adb && serial && (token === "" || lastError?.code === "unauthorized")) {
    const imported = importToken(adb, serial);
    tokenImported = imported !== token;
    token = imported;
    client = new BridgeClient({ url, token });
    io.line("connect: imported the token from the device");
    await probeUntil();
  }

  if (health) {
    const agent = health.agent;
    if (!agent?.connected || !agent.ready) {
      throw unreachable(
        "the bridge is reachable but the accessibility service is not connected; enable axbridge once in Settings > Accessibility (or run `ax connect --adb SERIAL --enable-service` from a PC)",
      );
    }
    const saved = readSavedConfig();
    if (saved.url !== url || saved.token !== token) saveConfig({ url, token });
    return {
      url,
      via: adb && serial ? "adb" : "local",
      ...(serial === undefined ? {} : { device: serial }),
      forwarded,
      installed,
      tokenImported,
    };
  }

  if (lastError?.code === "unauthorized") {
    throw new BridgeError(
      "bridge rejected the token; open axbridge, copy the token shown there, and run `ax pair <token>`",
      "unauthorized",
      401,
    );
  }

  const lines = [
    `connect: cannot reach the bridge at ${url}`,
    "  1. install and open axbridge on the phone",
    "  2. enable Settings > Accessibility > axbridge once",
    "  3. run `ax connect` again (or `ax pair <token>` when the token is not saved)",
  ];
  if (forwardError) lines.push(`  adb forward failed: ${forwardError}`);
  if (deviceProblem) lines.push(`  adb: ${deviceProblem}`);
  throw unreachable(lines.join("\n"));
}
