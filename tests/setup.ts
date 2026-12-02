import { beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let root = "";
// One root per test file; all mkdtemp calls in that file land inside it.
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "axui-tests-"));
  process.env.TMPDIR = root;
});
afterAll(() => {
  if (!root) return;
  try { rmSync(root, { recursive: true, force: true }); } catch {}
});
