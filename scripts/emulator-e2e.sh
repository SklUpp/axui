#!/usr/bin/env bash
# End-to-end proof on a real Android system image: installs the APK, enables the
# accessibility service, then drives the device through the actual `ax` CLI.
# Runs on a CI host with adb + a booted emulator (see .github/workflows/ci.yml).
set -euo pipefail

APK="${1:-app-debug.apk}"
PKG=dev.axui.bridge
SERVICE="$PKG/$PKG.AxService"
BASE=http://127.0.0.1:9318
WORK=$(mktemp -d)

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "PASS: $*"; }

ax() { bun src/cli.ts "$@"; }

echo "== install $APK"
adb install -r "$APK" >/dev/null
adb shell wm dismiss-keyguard >/dev/null 2>&1 || true
adb shell svc power stayon true >/dev/null 2>&1 || true
adb shell settings put global window_animation_scale 0
adb shell settings put global transition_animation_scale 0
adb shell settings put global animator_duration_scale 0

echo "== enable accessibility service"
adb shell settings put secure enabled_accessibility_services "$SERVICE"
adb shell settings put secure accessibility_enabled 1
adb shell am start -n "$PKG/.MainActivity" >/dev/null

echo "== forward the loopback port and wait for the bridge"
adb forward tcp:9318 tcp:9318 >/dev/null
code=000
for _ in $(seq 1 90); do
  code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/health" || true)
  [ "$code" = "401" ] && break
  sleep 1
done
if [ "$code" != "401" ]; then
  echo "--- accessibility state" >&2
  adb shell dumpsys accessibility 2>/dev/null | grep -iE "axbridge|enabled services" | head -10 >&2 || true
  echo "--- recent logcat" >&2
  adb logcat -d -t 400 2>/dev/null | grep -iE "axui|axbridge|AndroidRuntime" | tail -30 >&2 || true
  fail "bridge is not listening (last HTTP $code)"
fi

TOKEN=$(adb shell run-as "$PKG" cat shared_prefs/axbridge.xml | tr -d '\r' \
  | sed -n 's/.*name="token">\([0-9a-f]\{16\}\)<.*/\1/p')
[ "${#TOKEN}" -eq 16 ] || fail "token not found in app preferences"

adb forward tcp:9318 tcp:9318 >/dev/null
export AX_URL="$BASE" AX_TOKEN="$TOKEN" AX_CONFIG_DIR="$WORK/cfg"

echo "== health / status"
ax status >/dev/null
ok "status"

echo "== tree of the bridge app"
TREE=$(ax tree --json)
echo "$TREE" | jq -e '.pkg == "dev.axui.bridge"' >/dev/null || fail "tree pkg: $(echo "$TREE" | jq -r '.pkg')"
echo "$TREE" | jq -e '[.root | recurse(.children[]?)] | length > 5' >/dev/null || fail "tree too small"
ok "tree"

echo "== setText on the self-test input"
ax type --desc selftest-input --text hello >/dev/null || fail "type failed"
ax find --desc selftest-input --json | jq -e '.[0].text == "hello"' >/dev/null \
  || fail "setText not reflected in the tree"
ok "setText"

echo "== click by node text opens Settings"
if ! ax click "Open accessibility settings" >"$WORK/click.out" 2>"$WORK/click.err"; then
  echo "--- click stdout" >&2; cat "$WORK/click.out" >&2 || true
  echo "--- click stderr" >&2; cat "$WORK/click.err" >&2 || true
  echo "--- nodes with text/desc" >&2
  ax tree --json 2>/dev/null | jq -r '[.root | recurse(.children[]?)] | .[] | select(.text != "" or .desc != "") | "\(.key)\t\(.cls)\t\(.text)\t\(.desc)"' >&2 || true
  fail "click failed"
fi
sleep 2
PKG_NOW=$(ax tree --json | jq -r '.pkg')
[ "$PKG_NOW" = "com.android.settings" ] || fail "click did not open Settings (pkg=$PKG_NOW)"
ok "click -> settings"

ax key back >/dev/null || fail "key back failed"
sleep 1

echo "== launch by package"
ax launch com.android.settings >/dev/null || fail "launch failed"
PKG_NOW=""
for _ in $(seq 1 20); do
  PKG_NOW=$(ax tree --json | jq -r '.pkg')
  [ "$PKG_NOW" = "com.android.settings" ] && break
  sleep 0.5
done
if [ "$PKG_NOW" != "com.android.settings" ]; then
  adb shell dumpsys window 2>/dev/null | grep -E "mCurrentFocus|mFocusedApp" >&2 || true
  adb shell dumpsys activity activities 2>/dev/null | grep -E "ResumedActivity" | head -3 >&2 || true
  fail "launch did not activate Settings (pkg=$PKG_NOW)"
fi
ok "launch"

echo "== swipe + screenshot"
ax swipe 500 1500 500 500 >/dev/null || fail "swipe failed"
ok "swipe"
ax shot -o "$WORK/shot.png" >/dev/null || fail "screenshot failed"
SIZE=$(stat -c %s "$WORK/shot.png")
[ "$SIZE" -gt 1000 ] || fail "screenshot too small ($SIZE bytes)"
ok "screenshot ($SIZE bytes)"

echo "== live watch while pressing home"
( ax watch --json --count 1 >"$WORK/watch.jsonl" 2>"$WORK/watch.err" ) &
WATCH_PID=$!
sleep 2
ax key home >/dev/null || fail "key home failed"
wait "$WATCH_PID" || fail "watch exited non-zero: $(cat "$WORK/watch.err")"
grep -Eq '"kind":"(ui|app)"' "$WORK/watch.jsonl" || fail "watch saw no event"
ok "watch"

echo "== apps"
ax apps --json | jq -e 'map(.pkg) | index("com.android.settings")' >/dev/null || fail "apps missing settings"
ok "apps"

echo "== run script"
cat >"$WORK/script.js" <<'EOF'
await launch("dev.axui.bridge");
await text("axbridge").waitFor(10000);
log("device script ok");
EOF
ax run "$WORK/script.js" | grep -q "device script ok" || fail "ax run failed"
ok "run"

echo "== flow"
cat >"$WORK/flow.json" <<'EOF'
{"name":"self","steps":[
  {"launch":{"app":"dev.axui.bridge"}},
  {"waitFor":{"sel":[{"text":"axbridge"}],"timeoutMs":10000}},
  {"assert":{"sel":[{"desc":"selftest-input"}],"exists":true}},
  {"log":"flow ok"}
]}
EOF
ax flow run "$WORK/flow.json" --json >"$WORK/flow.jsonl" || fail "flow failed"
grep -q '"step":"log"' "$WORK/flow.jsonl" || fail "flow did not finish"
ok "flow"

echo "== unauthorized token is rejected"
if AX_TOKEN=bad ax status >/dev/null 2>&1; then fail "bad token was accepted"; fi
ok "unauthorized"

echo "EMULATOR E2E PASS"
