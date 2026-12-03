import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defaultApkPath,
  isApkIndexFresh,
  parseResourceDump,
  translatePhrase,
  type ApkIndex,
} from "../src/apk.ts";

const roots: string[] = [];

function tempFile(): string {
  const root = mkdtempSync(join(tmpdir(), "axui-apk-"));
  roots.push(root);
  const file = join(root, "base.apk");
  writeFileSync(file, "apk");
  return file;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const DUMP = `Package name=com.example id=7f
  type string id=01 entryCount=2
    resource 0x7f010000 string/smart_download
      () "Smart download"
      (ru) "Умная загрузка"
      (de) "Intelligenter Download"
    resource 0x7f010001 string/plain
      () (file) res/xml/ignored.xml
`;

describe("apk index", () => {
  test("parses locale values and prefers the label visible in the UI", () => {
    const resources = parseResourceDump(DUMP);
    expect(resources).toHaveLength(1);
    const index: ApkIndex = {
      schema: 1,
      pkg: "com.example",
      versionCode: 7,
      versionName: "1.0",
      apkPath: "/tmp/base.apk",
      apkSize: 3,
      apkMtimeMs: 0,
      builtAt: 0,
      resources,
    };
    const candidates = translatePhrase(index, "Умная загрузка", ["Smart download"]);
    expect(candidates[0]).toMatchObject({ text: "Smart download", uiMatch: true });
    expect(candidates.map((entry) => entry.text)).toContain("Intelligenter Download");
  });

  test("uses a package-scoped default APK path", () => {
    expect(defaultApkPath("com.example.app").endsWith("/axui/apk/com.example.app/base.apk")).toBe(true);
    expect(() => defaultApkPath("../escape")).toThrow("invalid package name");
  });

  test("invalidates on APK bytes and installed version", () => {
    const file = tempFile();
    const stat = statSync(file);
    const index: ApkIndex = {
      schema: 1,
      pkg: "com.example",
      versionCode: 7,
      versionName: "1.0",
      apkPath: file,
      apkSize: stat.size,
      apkMtimeMs: stat.mtimeMs,
      builtAt: 0,
      resources: [],
    };
    expect(isApkIndexFresh(index, file, 7)).toBe(true);
    expect(isApkIndexFresh(index, file, 8)).toBe(false);
    utimesSync(file, 1000, 1000);
    expect(isApkIndexFresh(index, file, 7)).toBe(false);
  });
});
