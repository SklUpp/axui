#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SDK="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-${PREFIX:-/data/data/com.termux/files/usr}/opt/android-sdk}}"
ANDROID_JAR=""
for api in 34 35 33; do
  if [ -f "$SDK/platforms/android-$api/android.jar" ]; then
    ANDROID_JAR="$SDK/platforms/android-$api/android.jar"
    break
  fi
done

if [ -z "$ANDROID_JAR" ]; then
  echo "check-android: android.jar not found under $SDK/platforms" >&2
  exit 1
fi

TMP_BASE="${TMPDIR:-${PREFIX:-/tmp}/tmp}"
mkdir -p "$TMP_BASE"
WORK="$(mktemp -d "$TMP_BASE/axui-javac.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

mkdir -p "$WORK/gen/dev/axui/bridge" "$WORK/classes"
cat > "$WORK/gen/dev/axui/bridge/R.java" <<'EOF'
package dev.axui.bridge;

public final class R {
    public static final class drawable {
        public static final int ic_launcher = 1;
    }
    public static final class string {
        public static final int app_name = 1;
        public static final int status_on = 2;
        public static final int status_off = 3;
        public static final int status_hint = 4;
        public static final int open_settings = 5;
        public static final int token_label = 6;
        public static final int copy = 7;
        public static final int copied = 8;
        public static final int endpoint_label = 9;
        public static final int setup_text = 10;
    }
}
EOF

JAVA_FILES=()
while IFS= read -r f; do
  JAVA_FILES+=("$f")
done < <(find "$ROOT/android/app/src/main/java" -name '*.java' | sort)

javac -source 17 -target 17 -Xlint:-options \
  -cp "$ANDROID_JAR" \
  -d "$WORK/classes" \
  "$WORK/gen/dev/axui/bridge/R.java" \
  "${JAVA_FILES[@]}"

echo "check-android: compiled ${#JAVA_FILES[@]} Java files cleanly ($(basename "$(dirname "$ANDROID_JAR")"))"
