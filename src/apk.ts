// Static APK index: package version, locale strings, and the default cache path.
// ADB resolves the installed /data/app/.../base.apk via `pm path` and pulls it for
// host-side aapt2; runtime UI truth stays in axui.
import { spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { UsageError } from "./args.ts";
import { OpError } from "./ops.ts";

const INDEX_SCHEMA = 1;
const PACKAGE_RE = /^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+$/;

export interface ApkResource {
  /** Hex resource id as printed by aapt2, e.g. 0x7f010001. */
  id: string;
  name: string;
  /** Config qualifier -> value; "" is the default config. */
  values: Record<string, string>;
}

export interface ApkIndex {
  schema: number;
  pkg: string;
  versionCode: number;
  versionName: string;
  apkPath: string;
  apkSize: number;
  apkMtimeMs: number;
  builtAt: number;
  resources: ApkResource[];
}

export interface ApkOptions {
  apk?: string;
  adb?: string;
  refresh?: boolean;
}

export interface Translation {
  id: string;
  name: string;
  locale: string;
  text: string;
  uiMatch: boolean;
}

function cacheRoot(): string {
  const base = process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache");
  return join(base, "axui", "apk");
}

/** Default cache path for one package; no caller-supplied path is needed. */
export function defaultApkPath(pkg: string): string {
  assertPackage(pkg);
  return join(cacheRoot(), pkg, "base.apk");
}

export function defaultIndexPath(pkg: string): string {
  assertPackage(pkg);
  return join(cacheRoot(), pkg, "index.json");
}

function assertPackage(pkg: string): void {
  if (!PACKAGE_RE.test(pkg)) throw new UsageError(`invalid package name: ${JSON.stringify(pkg)}`);
}

function run(cmd: string, args: string[], timeoutMs = 20_000): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(cmd, args, { encoding: "utf8", timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 });
  return {
    status: result.status,
    stdout: typeof result.stdout === "string" ? result.stdout : "",
    stderr: typeof result.stderr === "string" ? result.stderr : "",
  };
}

function adbBinary(): string | null {
  return process.env.AX_ADB ?? Bun.which("adb");
}

function adbArgs(adb: string, serial: string | undefined, rest: string[]): string[] {
  return serial === undefined ? [adb, ...rest] : [adb, "-s", serial, ...rest];
}

function adbFailure(stdout: string, stderr: string): string {
  const line = (stderr || stdout).split(/\r?\n/).find((entry) => entry.trim() !== "") ?? "adb failed";
  return line.slice(0, 200);
}

export function installedVersionCode(pkg: string, serial?: string): number | null {
  const adb = adbBinary();
  if (adb === null) return null;
  const [cmd, ...args] = adbArgs(adb, serial, ["shell", "dumpsys", "package", pkg]);
  const result = run(cmd ?? adb, args);
  if (result.status !== 0) return null;
  const match = result.stdout.match(/\bversionCode=(\d+)/);
  return match?.[1] === undefined ? null : Number(match[1]);
}

/** Pulls the installed base APK into the default cache path. */
export function pullBaseApk(pkg: string, serial?: string): string {
  assertPackage(pkg);
  const adb = adbBinary();
  if (adb === null) {
    throw new UsageError("adb is not on PATH; pass --apk PATH or pull the base APK manually");
  }
  const [pathCmd, ...pathArgs] = adbArgs(adb, serial, ["shell", "pm", "path", pkg]);
  const listed = run(pathCmd ?? adb, pathArgs);
  if (listed.status !== 0) throw new OpError("device_error", `pm path failed: ${adbFailure(listed.stdout, listed.stderr)}`);
  const paths = listed.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("package:"))
    .map((line) => line.slice("package:".length));
  const remote = paths.find((path) => path.endsWith("/base.apk")) ?? paths[0];
  if (remote === undefined) throw new OpError("not_found", `package ${pkg} has no APK path`);
  const dest = defaultApkPath(pkg);
  mkdirSync(join(dest, ".."), { recursive: true });
  rmSync(dest, { force: true });
  const [pullCmd, ...pullArgs] = adbArgs(adb, serial, ["pull", remote, dest]);
  const pulled = run(pullCmd ?? adb, pullArgs, 120_000);
  if (pulled.status === 0 && existsSync(dest)) return dest;
  // Some devices deny adb pull but allow exec-out cat.
  rmSync(dest, { force: true });
  const fd = openSync(dest, "w");
  try {
    const [catCmd, ...catArgs] = adbArgs(adb, serial, ["exec-out", "cat", remote]);
    const cat = spawnSync(catCmd ?? adb, catArgs, { stdio: ["ignore", fd, "pipe"], timeout: 120_000 });
    if (cat.status !== 0) {
      rmSync(dest, { force: true });
      throw new OpError("device_error", `could not pull ${remote}: ${adbFailure("", String(cat.stderr ?? ""))}`);
    }
  } finally {
    closeSync(fd);
  }
  if (!existsSync(dest)) throw new OpError("device_error", `could not pull ${remote}`);
  return dest;
}

function aapt2Binary(): string {
  const explicit = process.env.AX_AAPT2;
  if (explicit !== undefined) {
    if (!existsSync(explicit)) throw new UsageError(`AX_AAPT2 does not exist: ${explicit}`);
    return explicit;
  }
  const found = Bun.which("aapt2");
  if (found !== null) return found;
  const sdk =
    process.env.ANDROID_HOME ??
    process.env.ANDROID_SDK_ROOT ??
    (process.env.PREFIX === undefined
      ? join(homedir(), "Android", "Sdk")
      : join(process.env.PREFIX, "opt", "android-sdk"));
  const buildTools = join(sdk, "build-tools");
  if (existsSync(buildTools)) {
    const versions = readdirSync(buildTools).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const version of versions) {
      const candidate = join(buildTools, version, "aapt2");
      if (existsSync(candidate)) return candidate;
    }
  }
  throw new UsageError("aapt2 not found; install Android build-tools or set AX_AAPT2");
}

function unescapeValue(raw: string): string {
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    return raw.replace(/\\(.)/g, "$1");
  }
}

/** Parses `aapt2 dump resources`; only string resources are retained. */
export function parseResourceDump(text: string): ApkResource[] {
  const resources: ApkResource[] = [];
  let type = "";
  let current: ApkResource | null = null;
  for (const line of text.split(/\r?\n/)) {
    const typeMatch = line.match(/^\s+type\s+(\S+)\s+id=/);
    if (typeMatch) {
      type = typeMatch[1] ?? "";
      current = null;
      continue;
    }
    const resourceMatch = line.match(/^\s+resource\s+(0x[0-9a-fA-F]+)\s+(\S+)\/(\S+)/);
    if (resourceMatch) {
      current = null;
      if (type === "string") {
        current = { id: resourceMatch[1] ?? "", name: resourceMatch[3] ?? "", values: {} };
        resources.push(current);
      }
      continue;
    }
    if (current === null) continue;
    const valueMatch = line.match(/^\s+\(([^)]*)\)\s+"(.*)"\s*$/);
    if (valueMatch) {
      current.values[valueMatch[1] ?? ""] = unescapeValue(valueMatch[2] ?? "");
    }
  }
  return resources.filter((resource) => Object.keys(resource.values).length > 0);
}

function parseBadging(text: string): { pkg: string; versionCode: number; versionName: string } {
  const pkg = text.match(/^package: name='([^']+)'/m)?.[1];
  if (pkg === undefined) throw new OpError("device_error", "aapt2 badging did not report a package");
  const versionCode = Number(text.match(/versionCode='(\d+)'/)?.[1] ?? "0");
  const versionName = text.match(/versionName='([^']*)'/)?.[1] ?? "";
  return { pkg, versionCode, versionName };
}

export function buildApkIndex(apkPath: string): ApkIndex {
  if (!existsSync(apkPath)) throw new UsageError(`APK does not exist: ${apkPath}`);
  const aapt2 = aapt2Binary();
  const badging = run(aapt2, ["dump", "badging", apkPath]);
  if (badging.status !== 0) throw new OpError("device_error", `aapt2 badging failed: ${badging.stderr.trim()}`);
  const info = parseBadging(badging.stdout);
  const dumped = run(aapt2, ["dump", "resources", apkPath], 60_000);
  if (dumped.status !== 0) throw new OpError("device_error", `aapt2 resources failed: ${dumped.stderr.trim()}`);
  const stat = statSync(apkPath);
  return {
    schema: INDEX_SCHEMA,
    pkg: info.pkg,
    versionCode: info.versionCode,
    versionName: info.versionName,
    apkPath,
    apkSize: stat.size,
    apkMtimeMs: stat.mtimeMs,
    builtAt: Date.now(),
    resources: parseResourceDump(dumped.stdout),
  };
}

export function readApkIndex(pkg: string): ApkIndex | null {
  const path = defaultIndexPath(pkg);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<ApkIndex>;
    if (parsed.schema !== INDEX_SCHEMA || parsed.pkg !== pkg || !Array.isArray(parsed.resources)) return null;
    return parsed as ApkIndex;
  } catch {
    return null;
  }
}

export function writeApkIndex(index: ApkIndex): void {
  const path = defaultIndexPath(index.pkg);
  mkdirSync(join(path, ".."), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(index));
  renameSync(temp, path);
}

/** Cache is valid only for the same APK bytes (size+mtime) and installed version. */
export function isApkIndexFresh(index: ApkIndex, apkPath: string, installed: number | null): boolean {
  if (!existsSync(apkPath)) return false;
  const stat = statSync(apkPath);
  if (stat.size !== index.apkSize || stat.mtimeMs !== index.apkMtimeMs) return false;
  return installed === null || installed === index.versionCode;
}

/**
 * Returns an index for pkg. Without --apk it uses the cached default path, pulling
 * the installed base APK when needed; --refresh rebuilds and ignores the cache.
 */
export function loadApkIndex(pkg: string, opts: ApkOptions = {}): ApkIndex {
  assertPackage(pkg);
  const installed = installedVersionCode(pkg, opts.adb);
  const cached = readApkIndex(pkg);
  if (
    opts.apk === undefined &&
    opts.refresh !== true &&
    cached !== null &&
    isApkIndexFresh(cached, cached.apkPath, installed)
  ) {
    return cached;
  }
  let apkPath = opts.apk;
  if (
    apkPath === undefined &&
    opts.refresh === true &&
    cached !== null &&
    existsSync(cached.apkPath) &&
    (installed === null || installed === cached.versionCode)
  ) {
    apkPath = cached.apkPath;
  }
  if (apkPath === undefined) {
    apkPath = defaultApkPath(pkg);
    const stale =
      !existsSync(apkPath) ||
      opts.refresh === true ||
      (cached !== null && installed !== null && cached.versionCode !== installed);
    if (stale) apkPath = pullBaseApk(pkg, opts.adb);
  }
  if (!existsSync(apkPath)) throw new UsageError(`APK does not exist: ${apkPath}`);
  if (opts.refresh !== true && cached !== null && isApkIndexFresh(cached, apkPath, installed)) {
    return cached;
  }
  const built = buildApkIndex(apkPath);
  if (built.pkg !== pkg) {
    throw new OpError("bad_request", `APK package ${built.pkg} does not match ${pkg}`);
  }
  writeApkIndex(built);
  return built;
}

function normalize(value: string): string {
  return value.replace(/\s+/g, " ").trim().toLowerCase();
}

function localeRank(locale: string): number {
  if (locale.startsWith("en")) return 0;
  if (locale === "") return 1;
  return 2;
}

/**
 * Finds values for the same resource id in other locales. Current UI labels are
 * preferred, so a value that is actually on screen wins over a static guess.
 */
export function translatePhrase(index: ApkIndex, phrase: string, uiLabels: Iterable<string> = []): Translation[] {
  const wanted = normalize(phrase);
  if (wanted === "") return [];
  const labels = new Set([...uiLabels].map(normalize));
  const out: Translation[] = [];
  for (const resource of index.resources) {
    const source = Object.values(resource.values).find((value) => normalize(value) === wanted);
    if (source === undefined) continue;
    for (const [locale, value] of Object.entries(resource.values)) {
      if (normalize(value) === wanted || value.trim() === "") continue;
      out.push({
        id: resource.id,
        name: resource.name,
        locale,
        text: value,
        uiMatch: labels.has(normalize(value)),
      });
    }
  }
  const seen = new Set<string>();
  return out
    .sort((a, b) => Number(b.uiMatch) - Number(a.uiMatch) || localeRank(a.locale) - localeRank(b.locale))
    .filter((entry) => {
      const key = `${entry.id}\u0000${entry.text}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 8);
}
