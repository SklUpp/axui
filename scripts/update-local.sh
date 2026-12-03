#!/usr/bin/env bash
# Download a GitHub release of axui, verify SHA256SUMS, update the local Bun
# CLI (plus ~/.local/bin symlinks if used), and install/stage the APK.
#
# Usage: bash scripts/update-local.sh [v0.1.9]
set -euo pipefail

TAG="${1:-}"
REPO="${AXUI_REPO:-SklUpp/axui}"
CACHE_ROOT="${XDG_CACHE_HOME:-$HOME/.cache}/axui"

command -v bun >/dev/null 2>&1 || { echo "update-local: bun is required" >&2; exit 1; }
command -v gh >/dev/null 2>&1 || { echo "update-local: gh CLI is required" >&2; exit 1; }

if [ -z "$TAG" ]; then
  TAG="$(gh release view --repo "$REPO" --json tagName --jq '.tagName')"
fi
[ -n "$TAG" ] || { echo "update-local: could not resolve release tag" >&2; exit 1; }

VER="${TAG#v}"
DEST="$CACHE_ROOT/$TAG"
mkdir -p "$DEST"

echo "== downloading $TAG from $REPO into $DEST"
gh release download "$TAG" --repo "$REPO" --dir "$DEST" --clobber \
  --pattern "axui-$VER.tgz" \
  --pattern "axbridge-release.apk" \
  --pattern "axbridge-debug.apk" \
  --pattern "SHA256SUMS"

echo "== verifying SHA256SUMS"
(cd "$DEST" && grep -E "axui-$VER\.tgz|axbridge-(release|debug)\.apk" SHA256SUMS | sha256sum -c)

echo "== installing axui-$VER.tgz globally with bun"
bun install -g "$DEST/axui-$VER.tgz"
BUN_BIN="${BUN_INSTALL:-$HOME/.bun}/bin"
if [ -d "$HOME/.local/bin" ]; then
  ln -sf "$BUN_BIN/ax" "$HOME/.local/bin/ax"
  ln -sf "$BUN_BIN/ax-mcp" "$HOME/.local/bin/ax-mcp"
fi
echo "ax version check: $(command -v ax)"

APK="$DEST/axbridge-release.apk"
if command -v adb >/dev/null 2>&1 && adb get-state >/dev/null 2>&1; then
  echo "== installing $APK via adb"
  adb install -r "$APK"
elif [ -d /sdcard/Download ]; then
  OUT_APK="/sdcard/Download/axbridge-${VER}-release.apk"
  cp "$APK" "$OUT_APK"
  cp "$DEST/axbridge-debug.apk" "/sdcard/Download/axbridge-${VER}-debug.apk"
  echo "== copied APKs to /sdcard/Download/ (install manually or run termux-open $OUT_APK)"
fi

echo "update-local: DONE ($TAG)"
