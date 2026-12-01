// `ax doctor`: diagnose config, reachability, token and accessibility-service state.
import { statSync } from "node:fs";
import { BridgeClient, BridgeError } from "./client.ts";
import { configPath, type Config } from "./config.ts";

export interface DoctorIo {
  line(message: string): void;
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

export async function runDoctor(client: BridgeClient, cfg: Config, io: DoctorIo = stderrIo): Promise<number> {
  let failures = 0;
  let unreachable = false;

  let configPresent = false;
  try {
    configPresent = statSync(configPath()).isFile();
  } catch {
    configPresent = false;
  }
  io.line(`${configPresent ? "ok  " : "warn"} config  ${configPath()} ${configPresent ? "found" : "missing"}`);
  if (!configPresent) io.line("     hint  run `ax pair <token>` or set AX_TOKEN (and AX_URL)");

  if (cfg.token) {
    io.line("ok   token   configured");
  } else {
    failures++;
    io.line("FAIL token   missing");
    io.line("     hint  copy the 16-char token shown in axbridge and run `ax pair <token>`");
  }

  try {
    const health = await client.health();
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
      io.line(`FAIL server  ${client.url} rejected the token`);
      io.line("     hint  token mismatch: copy the token shown in axbridge and run `ax pair <token>`");
      return 3;
    }
    if (err instanceof BridgeError && (err.code === "unreachable" || err.code === "no_bridge")) {
      failures++;
      io.line(`FAIL server  ${client.url} is not reachable`);
      io.line("     hint  start axbridge, enable its accessibility service, and check AX_URL");
      io.line("     hint  the server listens on 127.0.0.1:9318 only while the service is enabled");
      return 3;
    }
    failures++;
    io.line(`FAIL server  ${err instanceof Error ? err.message : String(err)}`);
    return 1;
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

  if (unreachable) return 3;
  if (failures > 0) return 1;
  io.line("doctor: all checks passed");
  return 0;
}
