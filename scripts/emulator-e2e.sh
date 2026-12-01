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

# Same two settings `ax off` later has to undo; reused for the re-enable check.
enable_service() {
  adb shell settings put secure enabled_accessibility_services "$SERVICE"
  adb shell settings put secure accessibility_enabled 1
}

# The bridge answers 401 without a token once the socket is bound.
wait_for_bridge() {
  local code=000
  for _ in $(seq 1 90); do
    code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/health" || true)
    [ "$code" = "401" ] && return 0
    sleep 1
  done
  echo "--- accessibility state" >&2
  adb shell dumpsys accessibility 2>/dev/null | grep -iE "axbridge|enabled services" | head -10 >&2 || true
  echo "--- recent logcat" >&2
  adb logcat -d -t 400 2>/dev/null | grep -iE "axui|axbridge|AndroidRuntime" | tail -30 >&2 || true
  fail "bridge is not listening (last HTTP $code)"
}

echo "== install $APK"
adb install -r "$APK" >/dev/null
adb shell wm dismiss-keyguard >/dev/null 2>&1 || true
adb shell svc power stayon true >/dev/null 2>&1 || true
adb shell settings put global window_animation_scale 0
adb shell settings put global transition_animation_scale 0
adb shell settings put global animator_duration_scale 0

echo "== enable accessibility service"
enable_service
# SYSTEM_ALERT_WINDOW is an explicit background-activity-launch exemption on
# API 29+; without it launches from Settings' Accessibility page can be blocked.
adb shell appops set "$PKG" SYSTEM_ALERT_WINDOW allow || true
adb shell am start -n "$PKG/.MainActivity" >/dev/null

echo "== forward the loopback port and wait for the bridge"
adb forward tcp:9318 tcp:9318 >/dev/null
wait_for_bridge

TOKEN=$(adb shell run-as "$PKG" cat shared_prefs/axbridge.xml | tr -d '\r' \
  | sed -n 's/.*name="token">\([0-9a-f]\{16\}\)<.*/\1/p')
[ "${#TOKEN}" -eq 16 ] || fail "token not found in app preferences"

adb forward tcp:9318 tcp:9318 >/dev/null
export AX_URL="$BASE" AX_TOKEN="$TOKEN" AX_CONFIG_DIR="$WORK/cfg"

echo "== health / status"
ax status >/dev/null
HEALTH=$(curl -s -H "x-ax-token: $TOKEN" "$BASE/health")
echo "$HEALTH" | jq -e '(.overlay | type) == "boolean" and (.foreground | type) == "boolean"' >/dev/null \
  || fail "health lacks boolean overlay/foreground: $HEALTH"
ax status 2>&1 | grep -q "overlay" || fail "status does not report overlay"
ok "status"

echo "== tree of the bridge app"
TREE=$(ax tree --json)
echo "$TREE" | jq -e '.pkg == "dev.axui.bridge"' >/dev/null || fail "tree pkg: $(echo "$TREE" | jq -r '.pkg')"
echo "$TREE" | jq -e '[.root | recurse(.children[]?)] | length > 5' >/dev/null || fail "tree too small"
ok "tree"

echo "== idle + act with verification + windows"
ax idle --json --timeout 5000 | jq -e '.stable == true' >/dev/null || fail "idle did not report stable"
ax act --json --text "Open accessibility settings" --click --verify-pkg com.android.settings \
  >"$WORK/act.out" 2>"$WORK/act.err" || fail "act click failed: $(cat "$WORK/act.err")"
jq -e '.ok == true and .verified == true and .action == "click"' "$WORK/act.out" >/dev/null \
  || fail "act json: $(cat "$WORK/act.out")"
ax key back >/dev/null || fail "key back after act failed"
sleep 1
ax launch "$PKG" >/dev/null || fail "relaunch after act failed"
ax windows --json | jq -e '.activeId' >/dev/null || fail "windows missing activeId"
ok "idle/act/windows"

echo "== tree filters, delta, batch"
FULL_N=$(ax tree --json | jq '[.root | recurse(.children[]?)] | length')
INT_N=$(ax tree --interactive --json | jq '[.root | recurse(.children[]?)] | length')
[ "$INT_N" -lt "$FULL_N" ] || fail "interactive tree not smaller ($INT_N >= $FULL_N)"
ok "tree --interactive"

H=$(ax tree --json | jq -r '.hash')
ax tree --json --since "$H" | jq -e --arg h "$H" '.unchanged == true and .hash == $h' >/dev/null \
  || fail "tree --since did not report unchanged"
ok "tree --since"

CLICK_KEY=$(ax tree --json | jq -r '[.root | recurse(.children[]?) | select(.text == "Open accessibility settings")][0].key')
[ -n "$CLICK_KEY" ] && [ "$CLICK_KEY" != "null" ] || fail "settings button key missing"
BATCH_JSON=$(jq -nc --arg k "$CLICK_KEY" \
  '{steps:[{op:"act",args:{key:$k,action:"click"}},{op:"idle",args:{timeoutMs:1000}},{op:"key",args:{name:"back"}}]}')
ax batch --json "$BATCH_JSON" >"$WORK/batch.out" || fail "batch failed: $(cat "$WORK/batch.out")"
jq -e '.ok == true and (.results | length == 3) and ([.results[].ok] | all)' "$WORK/batch.out" >/dev/null \
  || fail "batch json: $(cat "$WORK/batch.out")"

# `key back` leaves a transitional screen; wait for the bridge window and its
# self-test input again before reading keys from that tree.
ax launch "$PKG" >/dev/null || fail "relaunch after batch failed"
ax wait --json --desc selftest-input --timeout 10000 | jq -e '.found == true' >/dev/null \
  || fail "selftest input did not return after batch"

ALIAS_INPUT_KEY=$(ax tree --json | jq -r '[.root | recurse(.children[]?) | select(.desc == "selftest-input")][0].key')
[ -n "$ALIAS_INPUT_KEY" ] && [ "$ALIAS_INPUT_KEY" != "null" ] || fail "selftest input key missing"
ALIAS_JSON=$(jq -nc --arg c "$CLICK_KEY" --arg i "$ALIAS_INPUT_KEY" \
  '{steps:[{op:"setText",args:{key:$i,text:"alias"}},{op:"click",args:{key:$c}}]}')
ax batch --json "$ALIAS_JSON" >"$WORK/batch-alias.out" || fail "alias batch failed: $(cat "$WORK/batch-alias.out")"
jq -e '.ok == true and ([.results[].ok] | all) and ([.results[].op] == ["setText","click"])' \
  "$WORK/batch-alias.out" >/dev/null || fail "alias batch json: $(cat "$WORK/batch-alias.out")"
sleep 1
ax launch "$PKG" >/dev/null || fail "relaunch after alias batch failed"
ax wait --json --desc selftest-input --timeout 10000 | jq -e '.found == true' >/dev/null \
  || fail "selftest input did not return after alias batch"
ok "batch"

echo "== setText on the self-test input"
ax type --desc selftest-input --text hello >/dev/null || fail "type failed"
ax find --desc selftest-input --json | jq -e '.[0].text == "hello"' >/dev/null \
  || fail "setText not reflected in the tree"
ok "setText"

echo "== click by node text opens Settings"
if ! ax click --json "Open accessibility settings" >"$WORK/click.out" 2>"$WORK/click.err"; then
  echo "--- click stdout" >&2; cat "$WORK/click.out" >&2 || true
  echo "--- click stderr" >&2; cat "$WORK/click.err" >&2 || true
  echo "--- nodes with text/desc" >&2
  ax tree --json 2>/dev/null | jq -r '[.root | recurse(.children[]?)] | .[] | select(.text != "" or .desc != "") | "\(.key)\t\(.cls)\t\(.text)\t\(.desc)"' >&2 || true
  fail "click failed"
fi
jq -e '.ok == true and .action == "click"' "$WORK/click.out" >/dev/null || fail "click json: $(cat "$WORK/click.out")"
sleep 2
PKG_NOW=$(ax tree --json | jq -r '.pkg')
[ "$PKG_NOW" = "com.android.settings" ] || fail "click did not open Settings (pkg=$PKG_NOW)"
ax wait --json --gone --text "Open accessibility settings" --timeout 3000 | jq -e '.found == true' >/dev/null \
  || fail "wait --gone did not see the old screen leave"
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

echo "== screen map"
ax launch "$PKG" >/dev/null || fail "launch for screen failed"
SCREEN=$(ax screen --json) || fail "screen failed"
echo "$SCREEN" | jq -e --arg pkg "$PKG" '.pkg == $pkg and (.nodes | length) > 0' >/dev/null \
  || fail "screen map malformed: $SCREEN"
echo "$SCREEN" | jq -e '[.nodes[] | select(.label == "Open accessibility settings")] | length == 1' >/dev/null \
  || fail "screen map misses the settings button"
ok "screen"

echo "== wait and brief tree"
ax wait --json --text "Open accessibility settings" --timeout 5000 | jq -e '.found == true' >/dev/null \
  || fail "wait failed"
ax tree --json --brief | jq -e --arg pkg "$PKG" '.pkg == $pkg and (.nodes | length) > 5' >/dev/null \
  || fail "tree --brief failed"
ok "wait/brief"

echo "== analyze/do"
ax analyze --query "Open accessibility settings" --json | jq -e '.matched >= 1' >/dev/null \
  || fail "analyze failed"
ax do "open Settings; click Open accessibility settings" --dry-run --json | jq -e '.ok == true and (.steps | length) == 2' >/dev/null \
  || fail "do dry-run failed"
ok "analyze/do"

echo "== schema"
ax schema | jq -e '.commands | length == 34' >/dev/null || fail "schema catalog"
ok "schema"

echo "== mcp tools/call"
cat >"$WORK/mcp-in.jsonl" <<'EOF'
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}
{"jsonrpc":"2.0","id":2,"method":"tools/list"}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"ax_inspect","arguments":{}}}
EOF
ax mcp <"$WORK/mcp-in.jsonl" >"$WORK/mcp.jsonl" 2>"$WORK/mcp.err" || fail "mcp exited non-zero"
MCP_TOOLS=$(sed -n '2p' "$WORK/mcp.jsonl" | jq -r '.result.tools | length')
[ "$MCP_TOOLS" = "7" ] || fail "mcp tools/list count=$MCP_TOOLS ($(cat "$WORK/mcp.err"))"
MCP_PKG=$(sed -n '3p' "$WORK/mcp.jsonl" | jq -r '.result.structuredContent.pkg')
[ "$MCP_PKG" = "$PKG" ] || fail "mcp ax_inspect pkg=$MCP_PKG ($(cat "$WORK/mcp.err"))"
ok "mcp"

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

echo "== current, clipboard, gesture"
ax launch "$PKG" >/dev/null || fail "launch for current failed"
CUR=$(ax current --json) || fail "current failed"
echo "$CUR" | jq -e '.pkg != "" and .activity != ""' >/dev/null || fail "current json: $CUR"
ax clipboard set "ax e2e clipboard" --json >/dev/null || fail "clipboard set failed"
CLIP=$(ax clipboard get --json) || fail "clipboard get failed"
echo "$CLIP" | jq -e '.text == "ax e2e clipboard"' >/dev/null || fail "clipboard round trip: $CLIP"
ax gesture --path "540,1700;540,1400;540,1100;540,900" --ms 400 >/dev/null || fail "gesture failed"
ok "current/clipboard/gesture"

echo "== record"
ax record --duration 2500 -o "$WORK/rec.json" >"$WORK/rec.out" 2>"$WORK/rec.err" &
REC_PID=$!
sleep 1
ax click "Open accessibility settings" >/dev/null || fail "record click failed"
wait "$REC_PID" || fail "record exited non-zero: $(cat "$WORK/rec.err")"
jq -e '(.steps[0].launch.app != null) and ([.steps[] | select(.click != null)] | length > 0)'   "$WORK/rec.json" >/dev/null || fail "recorded flow: $(cat "$WORK/rec.json")"
ok "record"
ax launch "$PKG" >/dev/null || fail "relaunch after record failed"

echo "== scaffold"
ax scaffold --json >"$WORK/scaffold.json" || fail "scaffold failed"
jq -e --arg p "$PKG" '.app == $p and (.steps | length) >= 2 and .steps[0].launch.app == $p' \
  "$WORK/scaffold.json" >/dev/null || fail "scaffold shape"
ax scaffold -o "$WORK/scaffold-file.json" >/dev/null || fail "scaffold -o failed"
[ -s "$WORK/scaffold-file.json" ] || fail "scaffold file empty"
ok "scaffold"

echo "== input lock"
# One call must report the overlay as already locked: lock is answered off the
# op queue, so it cannot land after a queued launch/batch.
ax lock on --message "e2e" --timeout 60000 --json >"$WORK/lock-on.json" \
  || fail "lock on"
jq -e '.locked == true and (.overlay == "accessibility" or .overlay == "application") and (.expiresAt | type) == "number"' \
  "$WORK/lock-on.json" >/dev/null || fail "lock on status: $(cat "$WORK/lock-on.json")"
# Accessibility node actions must keep working immediately under the overlay.
ax act --text "Open accessibility settings" --click --json \
  | jq -e '.ok == true and .verified == true' >/dev/null \
  || { ax lock off >/dev/null 2>&1 || true; fail "node action failed while locked"; }
ax lock --json | jq -e '.locked == true' >/dev/null || fail "lock status while locked"
if ax swipe 540 1800 540 600 --json >"$WORK/locked-swipe.json" 2>"$WORK/locked-swipe.err"; then
  ax lock off >/dev/null 2>&1 || true
  fail "swipe was accepted while locked"
fi
jq -e '.code == "locked"' "$WORK/locked-swipe.json" >/dev/null \
  || { ax lock off >/dev/null 2>&1 || true; fail "locked swipe error: $(cat "$WORK/locked-swipe.json")"; }
grep -q "gestures are unavailable while input is locked" "$WORK/locked-swipe.err" \
  || { ax lock off >/dev/null 2>&1 || true; fail "locked swipe message: $(cat "$WORK/locked-swipe.err")"; }
ax launch "$PKG" >/dev/null || { ax lock off >/dev/null 2>&1 || true; fail "launch failed while locked"; }
ax wait --json --text "Open accessibility settings" --timeout 5000 | jq -e '.found == true' >/dev/null \
  || { ax lock off >/dev/null 2>&1 || true; fail "screen did not return while locked"; }
ax lock off --json | jq -e '.locked == false and .overlay == null' >/dev/null || fail "lock off"
ax lock --json | jq -e '.locked == false' >/dev/null || fail "lock status after unlock"
ok "lock"

echo "== unauthorized token is rejected"
if AX_TOKEN=bad ax status >/dev/null 2>&1; then fail "bad token was accepted"; fi
ok "unauthorized"

echo "== off switch (runs last: the bench in the same CI job needs the bridge back)"
ax off --json >"$WORK/off.json" 2>"$WORK/off.err" || fail "ax off failed: $(cat "$WORK/off.err")"
jq -e '.ok == true and .off == true' "$WORK/off.json" >/dev/null || fail "off json: $(cat "$WORK/off.json")"
if ax status >/dev/null 2>&1; then fail "bridge still answered after ax off"; fi
if curl -s -o /dev/null --max-time 2 "$BASE/health"; then fail "/health still reachable after ax off"; fi
ok "off"

echo "== re-enable the service after the off switch"
enable_service
adb shell am start -n "$PKG/.MainActivity" >/dev/null
adb forward tcp:9318 tcp:9318 >/dev/null
wait_for_bridge
ax status >/dev/null || fail "status after re-enable failed"
ok "re-enable"

echo "EMULATOR E2E PASS"
