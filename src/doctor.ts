// `ax doctor`: diagnose config, reachability, token and accessibility-service state.
import { statSync } from "node:fs";
import { BridgeClient, BridgeError } from "./client.ts";
import { configPath, type Config } from "./config.ts";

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
          "Enable the accessibility service. This REPLACES the whole enabled_accessibility_services list; verify the component name first.",
        command: `adb shell settings put secure enabled_accessibility_services ${SERVICE_COMPONENT}`,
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
    io.line(`ok   server  ${client.url} (version ${health.version})`);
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
