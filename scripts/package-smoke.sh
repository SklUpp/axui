#!/usr/bin/env bash
# Package smoke test: prove the published tarball installs cleanly and both
# binaries work, without touching the developer's global Bun install or config.
#
#   bash scripts/package-smoke.sh
#
# Creates a throwaway HOME and BUN_INSTALL and removes them on exit. The caller's
# global install and ~/.config/axui are never touched.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

command -v bun >/dev/null 2>&1 || { echo "package-smoke: bun is required" >&2; exit 1; }

tmp="$(mktemp -d "${TMPDIR:-/tmp}/axui-package-smoke.XXXXXX")"
cleanup() { rm -rf "$tmp"; }
trap cleanup EXIT INT TERM

fail() { echo "package-smoke: FAIL: $*" >&2; exit 1; }

echo "== packed files"
dry="$(bun pm pack --dry-run 2>&1)"
printf '%s\n' "$dry" | grep 'src/cli.ts' >/dev/null || fail "src/cli.ts missing from pack"
printf '%s\n' "$dry" | grep 'src/mcp-bin.ts' >/dev/null || fail "src/mcp-bin.ts missing from pack"
printf '%s\n' "$dry" | grep 'README.md' >/dev/null || fail "README.md missing from pack"

# Only the files allowlist may ship: no tests, app sources, bench, or CI.
if printf '%s\n' "$dry" | grep -Eq '(^|[[:space:]])(tests|android|scripts|bench|examples|\.github)/'; then
  fail "pack includes a development-only directory"
fi
if printf '%s\n' "$dry" | grep -Eq '(^|[[:space:]])AGENTS\.md$'; then
  fail "pack includes AGENTS.md"
fi

echo "== tarball contents"
bun pm pack --destination "$tmp/dist" --quiet >/dev/null
tarball=""
for candidate in "$tmp"/dist/axui-*.tgz; do
  [ -f "$candidate" ] && tarball="$candidate" && break
done
[ -n "$tarball" ] || fail "bun pm pack produced no axui-*.tgz"
tar -tzf "$tarball" >"$tmp/tar-files" || fail "tarball is not a readable gzip archive"
grep -q '^package/src/cli.ts$' "$tmp/tar-files" || fail "tarball lacks package/src/cli.ts"
grep -q '^package/src/mcp-bin.ts$' "$tmp/tar-files" || fail "tarball lacks package/src/mcp-bin.ts"
if grep -Eq '^package/(tests|android|scripts|bench|examples|\.github)/' "$tmp/tar-files"; then
  fail "tarball includes a development-only directory"
fi

echo "== clean global install"
export HOME="$tmp/home"
export BUN_INSTALL="$tmp/bun"
mkdir -p "$HOME" "$BUN_INSTALL"
export PATH="$BUN_INSTALL/bin:$PATH"

bun install -g "$tarball" >/dev/null || fail "bun install -g failed"
[ -x "$BUN_INSTALL/bin/ax" ] || fail "ax was not installed to \$BUN_INSTALL/bin"
[ -x "$BUN_INSTALL/bin/ax-mcp" ] || fail "ax-mcp was not installed to \$BUN_INSTALL/bin"
command -v ax >/dev/null || fail "ax is not on PATH after install"
ax help >/dev/null || fail "ax help failed"
[ ! -e "$HOME/.config/axui/config.json" ] || fail "ax help created a config/token file"

echo "== MCP handshake"
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"package-smoke","version":"0"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
  | ax-mcp >"$tmp/mcp.jsonl" || fail "ax-mcp exited nonzero"

grep -q '"id":1' "$tmp/mcp.jsonl" || fail "MCP initialize returned no response"
grep -q '"id":2' "$tmp/mcp.jsonl" || fail "MCP tools/list returned no response"
tool_count="$(grep -o '"name":"ax_[a-z_]*"' "$tmp/mcp.jsonl" | sort -u | wc -l | tr -d ' ')"
[ "$tool_count" = "8" ] || fail "expected 8 MCP tools, found $tool_count"
[ ! -e "$HOME/.config/axui/config.json" ] || fail "MCP handshake created a config/token file"

echo "== reinstall over existing version"
bun install -g "$tarball" >/dev/null || fail "reinstall over existing version failed"
ax help >/dev/null || fail "ax help failed after reinstall"

echo "package-smoke: PASS"
