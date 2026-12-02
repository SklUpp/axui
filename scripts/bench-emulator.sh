#!/usr/bin/env bash
# Run the read-only device benchmark after scripts/emulator-e2e.sh.
# Expects a booted emulator with the axbridge APK installed, its accessibility
# service enabled, and (optionally) the loopback port already forwarded.
# Reads the bridge token with `run-as` when AX_TOKEN is unset, then drives the
# benchmark through the real `ax` CLI. Exits with the benchmark's code.
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$ROOT"

PKG=dev.axui.bridge
PORT=9318
OUT=${BENCH_OUT:-bench/results.json}

command -v adb >/dev/null 2>&1 || { echo "bench: adb is not on PATH" >&2; exit 3; }
command -v bun >/dev/null 2>&1 || { echo "bench: bun is not on PATH" >&2; exit 3; }

BOOT=$(adb shell getprop sys.boot_completed 2>/dev/null | tr -d '\r\n' || true)
if [ "$BOOT" != "1" ]; then
  echo "bench: no booted emulator (sys.boot_completed=${BOOT:-empty})" >&2
  exit 3
fi

adb forward "tcp:$PORT" "tcp:$PORT" >/dev/null
export AX_URL="${AX_URL:-http://127.0.0.1:$PORT}"

if [ -z "${AX_TOKEN:-}" ]; then
  XML=$(adb shell run-as "$PKG" cat shared_prefs/axbridge.xml 2>/dev/null | tr -d '\r' || true)
  TOKEN=$(printf '%s' "$XML" | sed -n 's/.*name="token">\([0-9a-f]\{16\}\)<.*/\1/p')
  if [ -n "$TOKEN" ]; then
    export AX_TOKEN="$TOKEN"
  else
    echo "bench: AX_TOKEN is unset and no token was found in $PKG preferences" >&2
  fi
fi

mkdir -p "$(dirname "$OUT")"

set +e
bun bench/run.ts --json | tee "$OUT"
code=${PIPESTATUS[0]}
set -e

echo "bench: results written to $OUT (exit $code)" >&2
if [ "$code" -ne 0 ]; then
  adb logcat -d -v threadtime -t 3000 > bench/logcat.txt 2>&1 || true
  echo "bench: logcat written to bench/logcat.txt" >&2
fi
exit "$code"
