/* In-process test double of the axbridge APK: same HTTP surface as docs/PROTOCOL.md.
 * Deterministic fake Android screen so CLI/flow tests run without a phone.
 */
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { roleOf } from "../src/screen.ts";
import type {
  Bounds,
  Event,
  Expect,
  Health,
  OpName,
  OpResult,
  TreeInfo,
  UiNode,
} from "../src/types.ts";

export const PKG = "com.example.app";
export const SETTINGS = "com.android.settings";
export const SERVICE_PKG = "dev.axui.bridge";
export const URI_PKG = "com.android.browser";
export const TOKEN = "0123456789abcdef";

const FAKE_ADB = `#!/bin/sh
log=$FAKE_ADB_LOG
if [ -n "$log" ]; then
  {
    printf 'CALL'
    for a in "$@"; do printf '\\t%s' "$a"; done
    printf '\\n'
  } >> "$log"
fi
if [ "$1" = "-s" ]; then
  shift 2
fi
cmd=$1
shift
case "$cmd" in
  devices)
    state=$FAKE_ADB_STATE
    serial=$FAKE_ADB_SERIAL
    [ -z "$state" ] && state=device
    [ -z "$serial" ] && serial=R58M123
    printf 'List of devices attached\\n'
    case "$state" in
      none) ;;
      unauthorized) printf '%s\\tunauthorized\\n' "$serial" ;;
      offline) printf '%s\\toffline\\n' "$serial" ;;
      multi) printf 'A1\\tdevice\\nB2\\tdevice\\n' ;;
      *) printf '%s\\tdevice\\n' "$serial" ;;
    esac
    ;;
  forward)
    if [ "$FAKE_ADB_FORWARD_FAIL" = "1" ]; then
      echo "adb: error: cannot bind listener: Address already in use" >&2
      exit 1
    fi
    ;;
  install)
    if [ "$FAKE_ADB_INSTALL_FAIL" = "1" ]; then
      echo "adb: failed to install: Failure [INSTALL_FAILED_INVALID_APK]" >&2
      exit 1
    fi
    if [ -n "$FAKE_ADB_STATE_DIR" ]; then : > "$FAKE_ADB_STATE_DIR/installed"; fi
    echo "Success"
    ;;
  shell)
    sub=$1
    shift
    case "$sub" in
      pm)
        installed=$FAKE_ADB_PKG_INSTALLED
        [ -z "$installed" ] && installed=1
        if [ "$installed" = "1" ] || { [ -n "$FAKE_ADB_STATE_DIR" ] && [ -f "$FAKE_ADB_STATE_DIR/installed" ]; }; then
          echo "package:/data/app/base.apk"
        fi
        ;;
      run-as)
        if [ "$FAKE_ADB_RUN_AS_FAIL" = "1" ]; then
          echo "run-as: package not debuggable" >&2
          exit 1
        fi
        if [ "$FAKE_ADB_TOKEN_XML" = "malformed" ]; then
          echo '<map><string name="other">x</string></map>'
          exit 0
        fi
        token=$FAKE_ADB_TOKEN
        [ -z "$token" ] && token=0123456789abcdef
        printf '<map><string name="token">%s</string></map>\\n' "$token"
        ;;
      settings)
        verb=$1
        if [ "$verb" = "get" ]; then
          echo "$FAKE_ADB_SETTINGS_GET"
          exit 0
        fi
        if [ "$FAKE_ADB_SETTINGS_FAIL" = "1" ]; then
          echo "Error: could not write secure settings" >&2
          exit 1
        fi
        ;;
    esac
    ;;
esac
exit 0
`;

const FAKE_AM = `#!/bin/sh
log=$FAKE_ADB_LOG
if [ -n "$log" ]; then
  {
    printf 'AM'
    for a in "$@"; do printf '\\t%s' "$a"; done
    printf '\\n'
  } >> "$log"
fi
exit 0
`;

function fakeBin(dir: string, name: string, body: string): string {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const path = join(bin, name);
  writeFileSync(path, body, { mode: 0o755 });
  chmodSync(path, 0o755);
  return bin;
}

/** Writes a fake `adb` executable; behavior comes from FAKE_ADB_* environment variables. */
export function writeFakeAdb(dir: string): string {
  return fakeBin(dir, "adb", FAKE_ADB);
}

/** Writes a fake `am` executable that records its argv in FAKE_ADB_LOG. */
export function writeFakeAm(dir: string): string {
  return fakeBin(dir, "am", FAKE_AM);
}

/** Op list advertised by the real bridge (Actions.OPS). */
export const OPS: OpName[] = [
  "ping",
  "tree",
  "click",
  "setText",
  "swipe",
  "gesture",
  "key",
  "launch",
  "currentApp",
  "screenshot",
  "clipboard",
  "apps",
  "idle",
  "act",
  "windows",
  "batch",
  "disable",
  "lock",
  "hud",
  "abort",
];

export interface FakeState {
  pkg: string;
  screen:
    | "login"
    | "welcome"
    | "settings"
    | "generic"
    | "dupes"
    | "row"
    | "headerrow"
    | "child"
    | "list"
    | "dialog"
    | "scoped"
    | "dupids"
    | "dupedit"
    | "scopetext"
    | "destructive"
    | "dupgids"
    | "drawer"
    | "draweropen"
    | "relaunch";
  fields: Record<string, string>;
  focusedKey: string;
  toast: string | null;
  lastAction: string | null;
  checks: Record<string, boolean>;
  idempotency: Map<string, Record<string, unknown>>;
  treeSnapshots: Map<string, Map<string, string>>;
  actionCount: number;
  idleStable: boolean;
  clipboard: string;
  lastGesture: [number, number][] | null;
  swipes: number;
  clickFailures: number;
  actClickFailures: number;
  emptyHash: boolean;
  renamed: boolean;
  featureOn: boolean;
  off: boolean;
  lock: { message: string; expiresAt: number; overlay: "accessibility" | "application" } | null;
  lockSets: number;
  lockFails: boolean;
  hud: { text: string; expiresAt: number } | null;
  hudFails: boolean;
  abortOnTree: boolean;
  idleCalls: number;
  aborted: boolean;
  hudShows: number;
  abortPolls: number;
  /** Every device op handled in arrival order (test observable). */
  opLog: OpName[];
  /** Test hook: abort the run this many ms after the HUD is first shown. */
  abortAfterMs: number | null;
  abortArmed: boolean;
  delayedNode: { text: string; readyAt: number } | null;
  resetOnLaunch: boolean;
  relaunchScreen: "relaunch" | null;
  relaunched: boolean;
  launchScreen: "scoped" | "login" | "welcome" | null;
  lastSetKey: string;
  /** Expect object observed on the last successful setText op (test observable). */
  lastSetTextExpect: Expect | null;
  /** Fail this many setText ops with stale_key (test hook). */
  setTextFailures: number;
  /** Fail this many act ops with stale_key (test hook). */
  actStaleOnce: number;
  scopedText: boolean;
  display: { width: number; height: number; rotation: number; density: number; fold: string };
  /** Artificial delay after UI-changing ops (test hook). */
  uiDelayMs: number;
  manufacturer: string;
  brand: string;
}

export function createFakeState(overrides: Partial<FakeState> = {}): FakeState {
  return {
    pkg: PKG,
    screen: "login",
    fields: { username: "", password: "" },
    focusedKey: "",
    toast: null,
    lastAction: null,
    checks: {},
    idempotency: new Map(),
    treeSnapshots: new Map(),
    actionCount: 0,
    idleStable: true,
    clipboard: "",
    lastGesture: null,
    swipes: 0,
    clickFailures: 0,
    actClickFailures: 0,
    emptyHash: false,
    renamed: false,
    featureOn: false,
    off: false,
    lock: null,
    lockSets: 0,
    lockFails: false,
    hud: null,
    hudFails: false,
    abortOnTree: false,
    idleCalls: 0,
    aborted: false,
    hudShows: 0,
    abortPolls: 0,
    opLog: [],
    abortAfterMs: null,
    abortArmed: false,
    delayedNode: null,
    resetOnLaunch: false,
    relaunchScreen: null,
    relaunched: false,
    launchScreen: null,
    lastSetKey: "",
    lastSetTextExpect: null,
    setTextFailures: 0,
    actStaleOnce: 0,
    scopedText: false,
    display: { width: 1080, height: 2400, rotation: 0, density: 2.75, fold: "unknown" },
    uiDelayMs: 0,
    manufacturer: "Google",
    brand: "google",
    ...overrides,
  };
}

function node(p: Partial<UiNode> & { cls: string }, children: UiNode[] = []): UiNode {
  return {
    key: "",
    idx: 0,
    depth: 0,
    sid: "",
    gid: p.gid ?? "",
    cls: p.cls,
    id: p.id ?? "",
    text: p.text ?? "",
    desc: p.desc ?? "",
    pkg: p.pkg ?? "",
    bounds: p.bounds ?? [0, 0, 0, 0],
    clickable: p.clickable ?? false,
    longClickable: p.longClickable ?? false,
    scrollable: p.scrollable ?? false,
    editable: p.editable ?? false,
    checkable: p.checkable ?? false,
    checked: p.checked ?? false,
    selected: p.selected ?? false,
    enabled: p.enabled ?? true,
    visible: p.visible ?? true,
    focused: p.focused ?? false,
    children,
  };
}

function indexNode(n: UiNode, pkg: string, key: string, depth: number): void {
  n.pkg = n.pkg || pkg;
  n.key = key;
  n.depth = depth;
  n.children.forEach((c, i) => {
    c.idx = i;
    indexNode(c, pkg, key === "" ? String(i) : `${key}.${i}`, depth + 1);
  });
}

function loginScreen(state: FakeState): UiNode {
  return node({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [
    node({ cls: "android.widget.TextView", text: "Sign in", bounds: [100, 200, 980, 320] }),
    node({
      cls: "android.widget.EditText",
      id: "username",
      text: state.fields.username ?? "",
      editable: true,
      bounds: [100, 400, 980, 520],
    }),
    node({
      cls: "android.widget.EditText",
      id: "password",
      text: state.fields.password ?? "",
      editable: true,
      bounds: [100, 560, 980, 680],
    }),
    node({ cls: "android.widget.Button", text: "Login", clickable: true, bounds: [100, 760, 980, 880] }),
    node({ cls: "android.widget.ListView", scrollable: true, bounds: [100, 920, 980, 1600] }, [
      node({ cls: "android.widget.TextView", text: "Item 1", bounds: [100, 920, 980, 1100] }),
      node({ cls: "android.widget.TextView", text: "Item 2", bounds: [100, 1120, 980, 1300] }),
      node({ cls: "android.widget.TextView", text: "Item 3", bounds: [100, 1320, 980, 1500] }),
      ...(state.swipes > 0
        ? [node({ cls: "android.widget.Button", text: "Hidden action", clickable: true, bounds: [100, 1520, 980, 1600] })]
        : []),
    ]),
    node({ cls: "android.widget.TextView", text: "Café menü", desc: "unicode", bounds: [100, 1700, 980, 1800] }),
  ]);
}

function welcomeScreen(state: FakeState): UiNode {
  return node({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [
    node({
      cls: "android.widget.TextView",
      text: `Welcome, ${state.fields.username || "user"}`,
      bounds: [100, 200, 980, 320],
    }),
    node({ cls: "android.widget.ImageView", desc: "avatar", bounds: [100, 400, 300, 600] }),
    node({ cls: "android.widget.Button", text: "Logout", clickable: true, bounds: [100, 700, 980, 820] }),
  ]);
}

function drawerScreen(open: boolean): UiNode {
  return node({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [
    node({ cls: "android.widget.TextView", text: "Home", bounds: [100, 200, 980, 320] }),
    node({
      cls: "android.widget.ImageButton",
      desc: "More options",
      clickable: true,
      bounds: [900, 100, 1050, 250],
    }),
    ...(open
      ? [node({ cls: "android.widget.Button", text: "Wi-Fi", clickable: true, bounds: [100, 400, 980, 520] })]
      : []),
  ]);
}

function settingsScreen(state: FakeState): UiNode {
  return node({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [
    node({ cls: "android.widget.TextView", text: "Settings", bounds: [100, 200, 980, 320] }),
    node({
      cls: "android.widget.Button",
      text: "Network & internet",
      clickable: true,
      bounds: [100, 400, 980, 520],
    }),
    node({ cls: "android.widget.Button", text: "Wi-Fi", clickable: true, bounds: [100, 560, 980, 680] }),
    node({
      cls: "android.widget.Switch",
      id: "wifi-switch",
      text: "Wi-Fi switch",
      checkable: true,
      checked: state.checks["wifi-switch"] ?? false,
      clickable: true,
      bounds: [100, 700, 980, 820],
    }),
  ]);
}

function dupesScreen(): UiNode {
  return node({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [
    node(
      {
        cls: "android.widget.LinearLayout",
        text: "Account row",
        bounds: [100, 200, 980, 800],
      },
      [
        node({ cls: "android.widget.TextView", text: "Bob", bounds: [120, 220, 960, 320] }),
        node({
          cls: "android.widget.Button",
          text: "Open",
          id: "open-primary",
          clickable: true,
          bounds: [100, 600, 980, 680],
        }),
        node({
          cls: "android.widget.Button",
          text: "Open",
          clickable: true,
          bounds: [100, 600, 980, 680],
        }),
      ],
    ),
    node({ cls: "android.widget.Button", text: "Ghost", clickable: true, bounds: [100, 1700, 980, 1750] }),
    node({ cls: "android.widget.Button", text: "Ghost", clickable: true, bounds: [100, 1700, 980, 1750] }),
    node({ cls: "android.widget.Button", text: "Save; draft", clickable: true, bounds: [100, 1800, 980, 1900] }),
    node({ cls: "android.widget.TextView", text: "Footer", bounds: [100, 2200, 980, 2300] }),
  ]);
}

function headerRowScreen(): UiNode {
  return node({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [
    node({ cls: "android.widget.LinearLayout", id: "wifi-header", clickable: true, bounds: [0, 100, 1080, 220] }, [
      node({ cls: "android.widget.TextView", text: "Wi-Fi", bounds: [40, 120, 400, 200] }),
    ]),
    node({ cls: "android.widget.LinearLayout", id: "wifi-row", clickable: true, bounds: [0, 300, 1080, 700] }, [
      node({ cls: "android.widget.TextView", text: "Wi-Fi", bounds: [40, 340, 500, 500] }),
    ]),
  ]);
}

function rowScreen(state: FakeState): UiNode {
  return node({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [
    node({ cls: "android.widget.LinearLayout", clickable: true, bounds: [100, 400, 980, 560] }, [
      node({ cls: "android.widget.TextView", text: "Wi-Fi", bounds: [120, 420, 500, 520] }),
      node({ cls: "android.widget.TextView", text: "Connected", bounds: [520, 420, 960, 520] }),
    ]),
    node({
      cls: "android.widget.TextView",
      text: "Invisible note",
      visible: false,
      bounds: [100, 700, 980, 800],
    }),
    node({
      cls: "android.widget.Button",
      text: state.renamed ? "Renamed" : "Rename",
      clickable: true,
      bounds: [100, 900, 500, 1000],
    }),
    node({
      cls: "android.widget.CheckBox",
      text: "Feature",
      checked: state.featureOn,
      clickable: true,
      bounds: [520, 900, 980, 1000],
    }),
  ]);
}

function childScreen(): UiNode {
  return node({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [
    node({ cls: "android.widget.TextView", text: "Child screen", bounds: [100, 200, 980, 320] }),
  ]);
}

function listScreen(): UiNode {
  return node({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [
    node({ cls: "android.widget.TextView", text: "List", bounds: [100, 200, 980, 320] }),
    node({
      cls: "android.widget.Button",
      text: "Target row",
      clickable: true,
      bounds: [100, 400, 980, 520],
    }),
  ]);
}

function dialogScreen(): UiNode {
  return node({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [
    node({ cls: "android.widget.TextView", text: "Allow access?", bounds: [100, 200, 980, 320] }),
    node({ cls: "android.widget.Button", text: "Allow", clickable: true, bounds: [100, 400, 520, 520] }),
    node({ cls: "android.widget.Button", text: "Don't allow", clickable: true, bounds: [560, 400, 980, 520] }),
  ]);
}

function scopedScreen(): UiNode {
  return node({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [
    node({ cls: "android.widget.LinearLayout", id: "scope", bounds: [0, 100, 1080, 700] }, [
      node({
        cls: "android.widget.Button",
        id: "open-in",
        text: "Open",
        clickable: true,
        bounds: [100, 300, 980, 420],
      }),
    ]),
    node({
      cls: "android.widget.Button",
      id: "open-out",
      text: "Open",
      clickable: true,
      bounds: [100, 900, 980, 1020],
    }),
  ]);
}

function dupIdScreen(): UiNode {
  return node({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [
    node({
      cls: "android.widget.Button",
      id: "title",
      text: "First title",
      clickable: true,
      bounds: [100, 300, 980, 420],
    }),
    node({
      cls: "android.widget.Button",
      id: "title",
      text: "Second title",
      clickable: true,
      bounds: [100, 900, 980, 1020],
    }),
  ]);
}

function dupEditScreen(state: FakeState): UiNode {
  const value = state.fields.field;
  return node({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [
    node({
      cls: "android.widget.EditText",
      id: "field",
      text: value ?? "one",
      editable: true,
      bounds: [100, 300, 980, 420],
    }),
    node({
      cls: "android.widget.EditText",
      id: "field",
      text: value ?? "two",
      editable: true,
      bounds: [100, 600, 980, 720],
    }),
  ]);
}

function scopeTextScreen(state: FakeState): UiNode {
  return node({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [
    node({ cls: "android.widget.LinearLayout", id: "scope", bounds: [0, 100, 1080, 900] }, [
      node({ cls: "android.widget.Button", text: "Go", clickable: true, bounds: [100, 300, 980, 420] }),
      ...(state.scopedText
        ? [node({ cls: "android.widget.TextView", text: "Done", bounds: [100, 500, 980, 620] })]
        : []),
    ]),
    node({ cls: "android.widget.TextView", text: "Welcome", bounds: [100, 1500, 980, 1620] }),
  ]);
}

function relaunchScreen(state: FakeState): UiNode {
  return node({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [
    node({ cls: "android.widget.TextView", text: "Continue setup", bounds: [100, 200, 980, 320] }),
    node({
      cls: "android.widget.EditText",
      id: "username",
      text: state.fields.username ?? "",
      editable: true,
      bounds: [100, 400, 980, 520],
    }),
    ...(state.relaunched
      ? [node({ cls: "android.widget.Button", text: "Continue", clickable: true, bounds: [100, 600, 980, 720] })]
      : []),
  ]);
}

function dupGidScreen(): UiNode {
  return node({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [
    node({ cls: "android.widget.Button", id: "first", text: "First", clickable: true, bounds: [100, 300, 980, 420] }),
    node({ cls: "android.widget.Button", id: "second", text: "Second", clickable: true, bounds: [100, 900, 980, 1020] }),
  ]);
}

function destructiveScreen(): UiNode {
  return node({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [
    node({ cls: "android.widget.TextView", text: "Danger zone", bounds: [100, 200, 980, 320] }),
    node({
      cls: "android.widget.Button",
      id: "confirm-btn",
      text: "Delete account",
      clickable: true,
      bounds: [100, 400, 980, 520],
    }),
    node({
      cls: "android.widget.Button",
      id: "ru-confirm-btn",
      text: "Удалить",
      clickable: true,
      bounds: [100, 560, 980, 680],
    }),
  ]);
}

function genericScreen(pkg: string): UiNode {
  return node({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [
    node({ cls: "android.widget.TextView", text: pkg, bounds: [100, 200, 980, 320] }),
    node({ cls: "android.widget.Button", text: "OK", clickable: true, bounds: [100, 400, 980, 520] }),
  ]);
}

function prune(n: UiNode): void {
  n.children = n.children.filter((c) => {
    prune(c);
    return c.visible;
  });
}

function sha1(input: string, chars: number): string {
  return createHash("sha1").update(input).digest("hex").slice(0, chars);
}

function nodeSid(n: UiNode): string {
  const b = n.bounds;
  return sha1(`${n.pkg}|${n.cls}|${n.id}|${n.text}|${n.desc}|${b[0]}|${b[1]}|${b[2]}|${b[3]}`, 12);
}

function structuralRole(n: UiNode): string {
  // roleOf's desc fallback is deliberately excluded: gid must not track text.
  return roleOf({ cls: n.cls, id: n.id } as unknown as UiNode);
}

function gidSignature(n: UiNode): string {
  return lengthPrefix(n.cls) + lengthPrefix(n.id) + lengthPrefix(structuralRole(n));
}

function lengthPrefix(value: string): string {
  return `${value.length}:${value}`;
}

/** Mirrors UiTree.node(): sha1 over (cls,id,role) segments plus same-signature ordinals. */
export function assignGids(root: UiNode): void {
  const rootSignature = gidSignature(root);
  const rootPath = lengthPrefix(rootSignature);
  root.gid = sha1(rootPath, 12);
  const walk = (n: UiNode, parentPath: string): void => {
    const totals = new Map<string, number>();
    for (const child of n.children) {
      const signature = gidSignature(child);
      totals.set(signature, (totals.get(signature) ?? 0) + 1);
    }
    const used = new Map<string, number>();
    for (const child of n.children) {
      const signature = gidSignature(child);
      const ordinal = used.get(signature) ?? 0;
      used.set(signature, ordinal + 1);
      const segment = (totals.get(signature) ?? 1) > 1 ? `${signature}[${ordinal}]` : signature;
      const path = `${parentPath}${lengthPrefix(segment)}`;
      child.gid = sha1(path, 12);
      walk(child, path);
    }
  };
  walk(root, rootPath);
}

function displayKey(display: FakeState["display"]): string {
  return `${display.width}x${display.height}@${display.rotation}:${display.density}`;
}

function treeHash(display: FakeState["display"], root: UiNode): string {
  const parts: string[] = [];
  const walk = (n: UiNode): void => {
    const b = n.bounds;
    parts.push(
      [
        n.key,
        n.cls,
        n.id,
        n.text,
        n.desc,
        `${b[0]},${b[1]},${b[2]},${b[3]}`,
        String(n.clickable),
        String(n.editable),
        String(n.checked),
        String(n.enabled),
        String(n.visible),
        String(n.focused),
      ].join("|"),
    );
    n.children.forEach(walk);
  };
  walk(root);
  return sha1(displayKey(display) + "\u0001" + parts.join("\u0001"), 16);
}

function actionsFor(n: UiNode): string[] {
  const actions: string[] = [];
  if (n.clickable) actions.push("click");
  if (n.longClickable) actions.push("longClick");
  if (n.scrollable) actions.push("scrollForward", "scrollBackward");
  if (n.editable) actions.push("setText");
  if (n.checkable) actions.push("select");
  return actions;
}

export function buildTree(state: FakeState, visibleOnly = true, includeActions = false): TreeInfo {
  const root =
    state.screen === "login"
      ? loginScreen(state)
      : state.screen === "welcome"
        ? welcomeScreen(state)
        : state.screen === "settings"
          ? settingsScreen(state)
          : state.screen === "dupes"
            ? dupesScreen()
            : state.screen === "row"
              ? rowScreen(state)
              : state.screen === "headerrow"
                ? headerRowScreen()
                : state.screen === "child"
                  ? childScreen()
                  : state.screen === "list"
                    ? listScreen()
                    : state.screen === "dialog"
                      ? dialogScreen()
                      : state.screen === "scoped"
                        ? scopedScreen()
                        : state.screen === "relaunch"
                          ? relaunchScreen(state)
                          : state.screen === "dupids"
                            ? dupIdScreen()
                            : state.screen === "dupedit"
                              ? dupEditScreen(state)
                              : state.screen === "scopetext"
                                ? scopeTextScreen(state)
                                : state.screen === "destructive"
                                  ? destructiveScreen()
                                  : state.screen === "dupgids"
                                    ? dupGidScreen()
                                    : state.screen === "drawer"
                                      ? drawerScreen(false)
                                      : state.screen === "draweropen"
                                        ? drawerScreen(true)
                                        : genericScreen(state.pkg);
  if (state.delayedNode && Date.now() >= state.delayedNode.readyAt) {
    root.children.push(
      node({ cls: "android.widget.Button", text: state.delayedNode.text, clickable: true, bounds: [100, 1200, 980, 1300] }),
    );
  }
  const tree = finishTree(state, root, state.pkg, visibleOnly, includeActions);
  if (state.screen === "dupgids") {
    // Simulate one structural id shared by two distinct nodes.
    const first = tree.root.children[0];
    const second = tree.root.children[1];
    if (first && second) second.gid = first.gid;
  }
  return tree;
}

function overlayScreen(state: FakeState): UiNode {
  return node({ cls: "android.widget.FrameLayout", bounds: [0, 0, state.display.width, state.display.height] }, [
    node({ cls: "android.widget.TextView", text: "Locked", bounds: [100, 200, 980, 320] }),
    node({ cls: "android.widget.Button", text: "Unlock", clickable: true, bounds: [100, 400, 980, 520] }),
    node({
      cls: "android.widget.Switch",
      id: "lock-switch",
      text: "Locked",
      clickable: true,
      checkable: true,
      checked: state.checks["lock-switch"] ?? false,
      bounds: [100, 600, 980, 720],
    }),
  ]);
}

/** Mirrors UiTree.dump(windowId): the chosen window's own tree, else the active tree. */
export function buildWindowTree(
  state: FakeState,
  windowId: number,
  visibleOnly = true,
  includeActions = false,
): TreeInfo {
  if (state.lock !== null && state.lock.expiresAt <= Date.now()) state.lock = null;
  if (windowId === 2 && state.lock !== null) {
    return finishTree(state, overlayScreen(state), SERVICE_PKG, visibleOnly, includeActions);
  }
  return buildTree(state, visibleOnly, includeActions);
}

function finishTree(
  state: FakeState,
  root: UiNode,
  pkg: string,
  visibleOnly: boolean,
  includeActions: boolean,
): TreeInfo {
  indexNode(root, pkg, "0", 0);
  const mark = (n: UiNode): void => {
    n.sid = nodeSid(n);
    n.focused = state.focusedKey !== "" && n.key === state.focusedKey;
    if (includeActions) n.actions = actionsFor(n);
    n.children.forEach(mark);
  };
  mark(root);
  assignGids(root);
  const hash = state.emptyHash ? "" : treeHash(state.display, root);
  if (visibleOnly) prune(root);
  return {
    pkg,
    activity: `${pkg}/.Main`,
    screen: { width: state.display.width, height: state.display.height },
    rotation: state.display.rotation,
    density: state.display.density,
    ts: Date.now(),
    hash,
    root,
  };
}

function isInteractive(n: UiNode): boolean {
  return n.clickable || n.longClickable || n.scrollable || n.editable;
}

/** Mirrors UiTree.dump: depth counts from the root, depth 0 keeps only the root. */
function pruneDepth(n: UiNode, maxDepth: number): UiNode {
  if (n.depth >= maxDepth) return { ...n, children: [] };
  return { ...n, children: n.children.map((child) => pruneDepth(child, maxDepth)) };
}

function filterInteractive(n: UiNode, keepSelf: boolean): UiNode | null {
  const children: UiNode[] = [];
  for (const child of n.children) {
    const kept = filterInteractive(child, false);
    if (kept) children.push(kept);
  }
  if (!keepSelf && !isInteractive(n) && children.length === 0) return null;
  return { ...n, children };
}

function labelOf(n: UiNode): string {
  if (n.text) return n.text;
  if (n.desc) return n.desc;
  for (const child of n.children) {
    const label = labelOf(child);
    if (label) return label;
  }
  return "";
}

function labelMap(root: UiNode): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (n: UiNode): void => {
    if (n.sid) out.set(n.sid, labelOf(n));
    n.children.forEach(walk);
  };
  walk(root);
  return out;
}

function treeDelta(
  previous: Map<string, string>,
  current: Map<string, string>,
  prevHash: string,
): { prevHash: string; added: { sid: string; label: string }[]; removed: string[] } {
  const added: { sid: string; label: string }[] = [];
  for (const [sid, label] of current) {
    if (!previous.has(sid)) added.push({ sid, label });
  }
  const removed: string[] = [];
  for (const sid of previous.keys()) {
    if (!current.has(sid)) removed.push(sid);
  }
  return { prevHash, added, removed };
}

function rememberSnapshot(state: FakeState, hash: string, labels: Map<string, string>): void {
  if (!hash) return;
  state.treeSnapshots.set(hash, labels);
  while (state.treeSnapshots.size > 4) {
    const first = state.treeSnapshots.keys().next().value;
    if (first === undefined) break;
    state.treeSnapshots.delete(first);
  }
}

export function byKey(root: UiNode, key: string): UiNode | null {
  const parts = key.split(".");
  let cur: UiNode = root;
  for (const part of parts.slice(1)) {
    const idx = Number(part);
    if (!Number.isInteger(idx) || idx < 0) return null;
    const next = cur.children.find((child) => child.idx === idx);
    if (!next) return null;
    cur = next;
  }
  return cur;
}

function clickableAncestor(root: UiNode, node: UiNode): UiNode | null {
  let key = node.key;
  while (key.includes(".")) {
    key = key.slice(0, key.lastIndexOf("."));
    const parent = byKey(root, key);
    if (parent && parent.clickable) return parent;
  }
  return null;
}

/** First node (pre-order) with the given sid, or null. */
export function findBySid(root: UiNode, sid: string): UiNode | null {
  if (sid === "") return null;
  const stack: UiNode[] = [root];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur) continue;
    if (cur.sid === sid) return cur;
    for (let i = cur.children.length - 1; i >= 0; i--) {
      const child = cur.children[i];
      if (child) stack.push(child);
    }
  }
  return null;
}

function treeContains(root: UiNode, needle: string): boolean {
  let exact = false;
  let contains = false;
  const walk = (n: UiNode): void => {
    if (exact) return;
    if (n.text === needle || n.desc === needle) {
      exact = true;
      return;
    }
    if (n.text.includes(needle) || n.desc.includes(needle)) contains = true;
    n.children.forEach(walk);
  };
  walk(root);
  return exact || contains;
}

export function deepestAt(root: UiNode, x: number, y: number): UiNode | null {
  let best: UiNode | null = null;
  const visit = (n: UiNode): void => {
    const b = n.bounds;
    if (x < b[0] || x > b[2] || y < b[1] || y > b[3]) return;
    if (!best || area(n.bounds) <= area(best.bounds)) best = n;
    n.children.forEach(visit);
  };
  visit(root);
  return best;
}

function area(b: Bounds): number {
  return Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
}

function expectMatches(n: UiNode, e: Expect | undefined): boolean {
  if (!e) return true;
  if (e.text !== undefined && n.text !== e.text) return false;
  if (e.id !== undefined && n.id !== e.id) return false;
  if (e.cls !== undefined && n.cls !== e.cls) return false;
  if (e.bounds !== undefined && n.bounds.join(",") !== e.bounds.join(",")) return false;
  return true;
}

function tap(state: FakeState, n: UiNode): void {
  state.lastAction = `click:${n.text || n.id || n.cls}`;
  if (n.editable && n.key) state.focusedKey = n.key;
  if (n.desc === "More options") {
    state.screen = "draweropen";
  } else if (n.text === "Wi-Fi" && state.screen === "draweropen") {
    state.screen = "welcome";
  } else if (n.text === "Login") {
    if (state.fields.username) {
      state.screen = "welcome";
      state.toast = null;
    } else {
      state.toast = "Enter username";
    }
  } else if (n.text === "Hidden action") {
    state.screen = "welcome";
    state.toast = null;
  } else if (n.text === "Save; draft") {
    state.screen = "welcome";
    state.toast = null;
  } else if (n.text === "Rename") {
    state.renamed = true;
  } else if (n.text === "Feature") {
    state.featureOn = !state.featureOn;
  } else if (n.id === "wifi-row") {
    state.screen = "welcome";
  } else if (n.id === "wifi-header") {
    state.toast = "header tapped";
  } else if (n.text === "Logout") {
    state.screen = "login";
    state.fields = { username: "", password: "" };
  } else if (n.text === "Network & internet") {
    state.toast = "Opening network settings";
  } else if (n.text === "OK") {
    state.toast = "ok";
  } else if (n.text === "Target row") {
    state.screen = "welcome";
  } else if (n.text === "Don't allow") {
    state.screen = "list";
  } else if (n.id === "open-in") {
    state.screen = "welcome";
  } else if (n.id === "open-out") {
    state.toast = "outside scope";
  } else if (n.text === "Go") {
    state.scopedText = true;
  } else if (n.text === "Open") {
    state.screen = "welcome";
  } else if (n.id === "title") {
    state.screen = "welcome";
  } else if (n.text === "Continue") {
    if (state.relaunched && state.fields.username === "bob") state.screen = "welcome";
    else state.toast = "continue blocked";
  }
}

function textOf(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  return typeof v === "string" ? v : undefined;
}

function numOf(args: Record<string, unknown>, key: string): number | undefined {
  const v = args[key];
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function boolOf(args: Record<string, unknown>, key: string): boolean | undefined {
  const v = args[key];
  return typeof v === "boolean" ? v : undefined;
}

function expectOf(args: Record<string, unknown>): Expect | undefined {
  const v = args.expect;
  if (!v || typeof v !== "object") return undefined;
  const e = v as Record<string, unknown>;
  const out: Expect = {};
  if (typeof e.text === "string") out.text = e.text;
  if (typeof e.id === "string") out.id = e.id;
  if (typeof e.cls === "string") out.cls = e.cls;
  if (Array.isArray(e.bounds) && e.bounds.length === 4) out.bounds = e.bounds as Bounds;
  return out;
}

function lockValue(state: FakeState): Record<string, unknown> {
  if (state.lock !== null && state.lock.expiresAt <= Date.now()) {
    state.lock = null;
  }
  return state.lock === null
    ? { locked: false, overlay: null }
    : { locked: true, overlay: state.lock.overlay, expiresAt: state.lock.expiresAt };
}

function expireHud(state: FakeState): void {
  if (state.hud !== null && state.hud.expiresAt <= Date.now()) {
    state.hud = null;
  }
}

function treeForArgs(
  state: FakeState,
  args: Record<string, unknown>,
  visibleOnly: boolean,
  includeActions: boolean,
): TreeInfo {
  const windowId = numOf(args, "windowId");
  return windowId === undefined
    ? buildTree(state, visibleOnly, includeActions)
    : buildWindowTree(state, windowId, visibleOnly, includeActions);
}

function badWindowId(args: Record<string, unknown>): OpResult | null {
  if (!Object.hasOwn(args, "windowId")) return null;
  const id = args.windowId;
  if (typeof id !== "number" || !Number.isInteger(id)) {
    return { ok: false, code: "bad_request", error: "windowId must be an integer" };
  }
  return null;
}

function scrollUntilMatch(root: UiNode, args: Record<string, unknown>): UiNode | null {
  const text = textOf(args, "text");
  const textContains = textOf(args, "textContains");
  const desc = textOf(args, "desc");
  const descContains = textOf(args, "descContains");
  const id = textOf(args, "id");
  const has = (value: string | undefined): value is string => value !== undefined && value !== "";
  const matches = (n: UiNode): boolean => {
    if (has(text) && n.text !== text) return false;
    if (has(textContains) && !n.text.includes(textContains)) return false;
    if (has(desc) && n.desc !== desc) return false;
    if (has(descContains) && !n.desc.includes(descContains)) return false;
    if (has(id) && n.id !== id) return false;
    return true;
  };
  const walk = (n: UiNode): UiNode | null => {
    if (!n.visible) return null;
    if (matches(n)) return n;
    for (const child of n.children) {
      const found = walk(child);
      if (found) return found;
    }
    return null;
  };
  return walk(root);
}

function firstScrollableFake(root: UiNode): UiNode | null {
  if (!root.visible) return null;
  if (root.scrollable) return root;
  for (const child of root.children) {
    const found = firstScrollableFake(child);
    if (found) return found;
  }
  return null;
}

function scrollableAncestorFake(root: UiNode, node: UiNode): UiNode | null {
  let key = node.key;
  while (key.includes(".")) {
    key = key.slice(0, key.lastIndexOf("."));
    const parent = byKey(root, key);
    if (parent?.scrollable) return parent;
  }
  return null;
}

function summarizeFakeNode(n: UiNode): Record<string, unknown> {
  return { key: n.key, sid: n.sid, gid: n.gid, cls: n.cls, text: n.text, desc: n.desc, bounds: n.bounds };
}

function fakeObserved(tree: TreeInfo): Record<string, unknown> {
  return { pkg: tree.pkg, activity: tree.activity, hash: tree.hash };
}

export function handleOp(state: FakeState, op: OpName, args: Record<string, unknown> = {}): OpResult {
  state.opLog.push(op);
  const tree = treeForArgs(
    state,
    args,
    boolOf(args, "visibleOnly") !== false,
    boolOf(args, "includeActions") === true,
  );
  switch (op) {
    case "ping":
      return {
        ok: true,
        value: {
          ready: true,
          sdk: 31,
          model: "fake-2109119DG",
          manufacturer: state.manufacturer,
          brand: state.brand,
          version: "0.3.0",
        },
      };
    case "disable":
      state.off = true;
      state.hud = null;
      return { ok: true, value: { action: "disable", disabling: true } };
    case "lock": {
      const hasOn = Object.hasOwn(args, "on");
      const on = boolOf(args, "on");
      if (hasOn && on === undefined) {
        return { ok: false, code: "bad_request", error: "on must be a boolean" };
      }
      if (on === undefined) return { ok: true, value: lockValue(state) };
      if (on) {
        if (state.lockFails) {
          return { ok: false, code: "unsupported", error: "no overlay type available" };
        }
        const timeoutMs = Math.min(Math.max(numOf(args, "timeoutMs") ?? 300000, 1), 600000);
        state.lockSets += 1;
        state.lock = {
          message: textOf(args, "message") ?? "",
          expiresAt: Date.now() + timeoutMs,
          overlay: "accessibility",
        };
      } else {
        state.lock = null;
        expireHud(state);
        if (state.hud !== null) {
          state.aborted = true;
          state.hud = null;
        }
      }
      return { ok: true, value: lockValue(state) };
    }
    case "hud": {
      const hasOn = Object.hasOwn(args, "on");
      const on = boolOf(args, "on");
      if (!hasOn || on === undefined) {
        return { ok: false, code: "bad_request", error: "on must be a boolean" };
      }
      expireHud(state);
      if (on) {
        state.hudShows += 1;
        if (state.abortAfterMs !== null && !state.abortArmed) {
          state.abortArmed = true;
          setTimeout(() => {
            state.aborted = true;
          }, state.abortAfterMs);
        }
        if (state.hudFails) {
          return { ok: false, code: "unsupported", error: "no overlay type available" };
        }
        const requested = numOf(args, "timeoutMs") ?? 600000;
        const timeoutMs = requested < 1 ? 600000 : Math.min(requested, 600000);
        const text = textOf(args, "text");
        state.hud = {
          text: text ?? state.hud?.text ?? "",
          expiresAt: Date.now() + timeoutMs,
        };
        return { ok: true, value: { shown: true, expiresAt: state.hud.expiresAt } };
      }
      state.hud = null;
      return { ok: true, value: { shown: false } };
    }
    case "abort": {
      if (args.clear !== undefined && boolOf(args, "clear") === undefined) {
        return { ok: false, code: "bad_request", error: "clear must be a boolean" };
      }
      if (boolOf(args, "clear") === true) state.aborted = false;
      else state.abortPolls += 1;
      return { ok: true, value: { aborted: state.aborted } };
    }
    case "tree": {
      if (state.abortOnTree) state.aborted = true;
      const invalidWindow = badWindowId(args);
      if (invalidWindow) return invalidWindow;
      const visibleOnly = boolOf(args, "visibleOnly") !== false;
      const interactiveOnly = boolOf(args, "interactiveOnly") === true;
      const includeActions = boolOf(args, "includeActions") === true;
      const since = textOf(args, "since");
      const depth = numOf(args, "depth");
      if (depth !== undefined && (!Number.isInteger(depth) || depth < 0)) {
        return { ok: false, code: "bad_request", error: "depth must be >= 0" };
      }
      const full = treeForArgs(state, args, false, false);
      if (since !== undefined && since === full.hash) {
        rememberSnapshot(state, full.hash, labelMap(full.root));
        return { ok: true, value: { unchanged: true, hash: full.hash } };
      }
      let display: TreeInfo;
      if (!visibleOnly && !interactiveOnly && !includeActions && depth === undefined) {
        display = full;
      } else {
        display = treeForArgs(state, args, visibleOnly, includeActions);
      }
      const hash = full.hash;
      let delta: { prevHash: string; added: { sid: string; label: string }[]; removed: string[] } | undefined;
      if (since !== undefined && state.treeSnapshots.has(since)) {
        const previous = state.treeSnapshots.get(since);
        if (previous) delta = treeDelta(previous, labelMap(full.root), since);
      }
      if (depth !== undefined) display = { ...display, root: pruneDepth(display.root, depth) };
      if (interactiveOnly) {
        const filtered = filterInteractive(display.root, true);
        display = { ...display, root: filtered ?? display.root, hash };
      } else {
        display = { ...display, hash };
      }
      if (delta) display = { ...display, delta };
      rememberSnapshot(state, hash, labelMap(full.root));
      return { ok: true, value: display };
    }
    case "click": {
      const long = boolOf(args, "long") === true;
      const x = numOf(args, "x");
      const y = numOf(args, "y");
      if (x !== undefined && y !== undefined) {
        if (state.lock !== null && state.lock.expiresAt <= Date.now()) state.lock = null;
        if (state.lock !== null) {
          return { ok: false, code: "locked", error: "coordinate clicks are unavailable while input is locked" };
        }
        const hit = deepestAt(tree.root, x, y);
        if (!hit) return { ok: false, code: "not_found", error: "no node at point" };
        state.lastAction = `${long ? "long" : "tap"}:${x},${y}`;
        return {
          ok: true,
          value: { clicked: { key: hit.key, text: hit.text, bounds: hit.bounds, byCoord: true }, ms: 1 },
        };
      }
      const key = textOf(args, "key");
      if (!key) return { ok: false, code: "bad_request", error: "click needs key or x,y" };
      const found = byKey(tree.root, key);
      if (!found) return { ok: false, code: "stale_key", error: `no node at key ${key}` };
      if (!expectMatches(found, expectOf(args))) {
        return { ok: false, code: "stale_key", error: `node ${key} changed` };
      }
      if (state.clickFailures > 0) {
        state.clickFailures -= 1;
        return {
          ok: true,
          value: { clicked: { key: found.key, text: found.text, bounds: found.bounds, byCoord: false }, ms: 1 },
        };
      }
      const beforeScreen = state.screen;
      tap(state, found);
      if (state.uiDelayMs > 0 && state.screen !== beforeScreen) {
        const nextScreen = state.screen;
        state.screen = beforeScreen;
        setTimeout(() => {
          state.screen = nextScreen;
        }, state.uiDelayMs);
      }
      if (long) state.lastAction = `long:${found.text}`;
      return {
        ok: true,
        value: { clicked: { key: found.key, text: found.text, bounds: found.bounds, byCoord: false }, ms: 1 },
      };
    }
    case "setText": {
      const rawKey = textOf(args, "key");
      const expect = expectOf(args);
      if (expect !== undefined && (rawKey === undefined || rawKey === "")) {
        return { ok: false, code: "bad_request", error: "expect is only valid with key" };
      }
      const key = rawKey || state.focusedKey;
      if (!key) return { ok: false, code: "not_found", error: "no focused editable" };
      const found = byKey(tree.root, key);
      if (!found) return { ok: false, code: "stale_key", error: `no node at key ${key}` };
      if (!expectMatches(found, expect)) {
        return { ok: false, code: "stale_key", error: `node ${key} changed` };
      }
      if (state.setTextFailures > 0) {
        state.setTextFailures -= 1;
        return { ok: false, code: "stale_key", error: `node ${key} changed` };
      }
      if (!found.editable) return { ok: false, code: "not_found", error: `${key} is not editable` };
      const text = textOf(args, "text") ?? "";
      state.fields[found.id] = text;
      state.lastSetKey = found.key;
      state.lastSetTextExpect = expect ?? null;
      state.lastAction = `setText:${found.id}=${text}`;
      return { ok: true, value: { key: found.key, text } };
    }
    case "swipe": {
      if (state.lock !== null && state.lock.expiresAt <= Date.now()) state.lock = null;
      if (state.lock !== null) {
        return { ok: false, code: "locked", error: "gestures are unavailable while input is locked" };
      }
      state.swipes += 1;
      state.lastAction = `swipe:${numOf(args, "x1")},${numOf(args, "y1")},${numOf(args, "x2")},${numOf(args, "y2")}`;
      return { ok: true, value: { ms: numOf(args, "ms") ?? 300 } };
    }
    case "gesture": {
      if (state.lock !== null && state.lock.expiresAt <= Date.now()) state.lock = null;
      if (state.lock !== null) {
        return { ok: false, code: "locked", error: "gestures are unavailable while input is locked" };
      }
      const raw = args.points;
      const points = Array.isArray(raw) ? raw : [];
      state.lastAction = `gesture:${points.length}`;
      state.lastGesture = points
        .filter((point): point is [number, number] => Array.isArray(point) && point.length >= 2)
        .map((point) => [Number(point[0]), Number(point[1])]);
      return { ok: true, value: { ms: numOf(args, "ms") ?? 300 } };
    }
    case "key": {
      const name = textOf(args, "name") ?? "";
      state.lastAction = `key:${name}`;
      if (name === "back") {
        if (state.screen === "welcome") state.screen = "login";
        else if (state.screen === "settings") state.screen = "generic";
        else if (state.screen === "child") state.screen = "list";
      }
      return { ok: true, value: { name } };
    }
    case "launch": {
      const pkg = textOf(args, "pkg");
      const uri = textOf(args, "uri");
      if (uri !== undefined && uri !== "") {
        if (!/^https?:\/\//i.test(uri)) {
          return { ok: false, code: "bad_request", error: "unsupported uri scheme" };
        }
        const targetPkg = pkg || URI_PKG;
        state.pkg = targetPkg;
        state.screen = pkg !== undefined ? (pkg === PKG ? "login" : pkg === SETTINGS ? "settings" : "generic") : "generic";
        state.toast = null;
        return { ok: true, value: { pkg: targetPkg, uri, ms: 1 } };
      }
      if (!pkg) return { ok: false, code: "bad_request", error: "pkg required" };
      state.pkg = pkg;
      state.screen =
        state.relaunchScreen ??
        state.launchScreen ??
        (pkg === PKG ? "login" : pkg === SETTINGS ? "settings" : "generic");
      if (state.relaunchScreen !== null) state.relaunched = true;
      if (state.resetOnLaunch) state.fields = { username: "", password: "" };
      state.toast = null;
      return { ok: true, value: { pkg, ms: 1 } };
    }
    case "currentApp":
      return { ok: true, value: { pkg: state.pkg, activity: `${state.pkg}/.Main` } };
    case "screenshot": {
      const rawWidth = state.display.width;
      const rawHeight = state.display.height;
      let x = 0;
      let y = 0;
      let width = rawWidth;
      let height = rawHeight;
      const cropArg = args.crop;
      if (cropArg !== undefined) {
        if (!cropArg || typeof cropArg !== "object" || Array.isArray(cropArg)) {
          return { ok: false, code: "bad_request", error: "crop must be an object" };
        }
        const rec = cropArg as Record<string, unknown>;
        const parts = [rec.x, rec.y, rec.width, rec.height];
        if (!parts.every((part) => typeof part === "number" && Number.isInteger(part))) {
          return { ok: false, code: "bad_request", error: "crop needs integer x, y, width and height" };
        }
        x = rec.x as number;
        y = rec.y as number;
        width = rec.width as number;
        height = rec.height as number;
        if (x < 0 || y < 0 || width <= 0 || height <= 0) {
          return { ok: false, code: "bad_request", error: "crop x,y must be >= 0 and width,height > 0" };
        }
        if (x + width > rawWidth || y + height > rawHeight) {
          return { ok: false, code: "bad_request", error: "crop exceeds the screenshot" };
        }
      }
      const scale = numOf(args, "scale") ?? 1;
      if (!(scale > 0) || !(scale <= 1)) {
        return { ok: false, code: "bad_request", error: "scale must be in (0,1]" };
      }
      const outWidth = scale < 1 ? Math.max(1, Math.round(width * scale)) : width;
      const outHeight = scale < 1 ? Math.max(1, Math.round(height * scale)) : height;
      return {
        ok: true,
        value: {
          png: screenshotPng(outWidth, outHeight),
          width: outWidth,
          height: outHeight,
          screen: { width: rawWidth, height: rawHeight },
          ...(cropArg === undefined ? {} : { crop: { x, y, width, height } }),
        },
      };
    }
    case "clipboard": {
      const set = textOf(args, "set");
      if (set !== undefined) state.clipboard = set;
      return { ok: true, value: { text: state.clipboard } };
    }
    case "apps":
      return { ok: true, value: { apps: [{ pkg: PKG, label: "Example" }, { pkg: SETTINGS, label: "Settings" }] } };
    case "idle": {
      state.idleCalls += 1;
      const hash = treeHash(state.display, tree.root);
      const timeoutMs = numOf(args, "timeoutMs") ?? 2000;
      const quietMs = numOf(args, "quietMs") ?? 300;
      const waitedMs = state.idleStable ? quietMs : timeoutMs;
      return { ok: true, value: { stable: state.idleStable, hash, waitedMs } };
    }
    case "windows": {
      // The lock overlay is a real accessibility window; like the device it is
      // not focusable, so the application window underneath stays active and
      // tree dumps can keep targeting the app.
      if (state.lock !== null && state.lock.expiresAt <= Date.now()) state.lock = null;
      const overlayActive = state.lock !== null;
      return {
        ok: true,
        value: {
          activeId: 1,
          windows: [
            ...(overlayActive
              ? [
                  {
                    id: 2,
                    type: 4,
                    typeName: "accessibilityOverlay",
                    active: false,
                    focused: false,
                    pkg: SERVICE_PKG,
                    title: "",
                    bounds: [0, 0, state.display.width, state.display.height],
                  },
                ]
              : []),
            {
              id: 1,
              type: 1,
              typeName: "application",
              active: true,
              focused: true,
              pkg: state.pkg,
              title: "",
              bounds: [0, 0, state.display.width, state.display.height],
            },
          ],
        },
      };
    }
    case "act": {
      const invalidWindow = badWindowId(args);
      if (invalidWindow) return invalidWindow;
      const action = textOf(args, "action");
      if (!action) return { ok: false, code: "bad_request", error: "action required" };
      const idem = textOf(args, "idempotencyKey");
      if (idem !== undefined && state.idempotency.has(idem)) {
        const cached = state.idempotency.get(idem) ?? {};
        return { ok: true, value: { ...cached, deduped: true } };
      }
      const key = textOf(args, "key") || undefined;
      const sid = textOf(args, "sid") || undefined;
      if ((key === undefined) === (sid === undefined)) {
        return { ok: false, code: "bad_request", error: "act needs exactly one of key or sid" };
      }
      if (sid !== undefined && args.expect !== undefined) {
        return { ok: false, code: "bad_request", error: "expect is only valid with key" };
      }
      if (state.actStaleOnce > 0) {
        state.actStaleOnce -= 1;
        return { ok: false, code: "stale_key", error: "simulated stale act target" };
      }
      let target: UiNode | null = null;
      if (key !== undefined) {
        target = byKey(tree.root, key);
        if (!target) return { ok: false, code: "stale_key", error: `no node at key ${key}` };
        if (!expectMatches(target, expectOf(args))) {
          return { ok: false, code: "stale_key", error: `node ${key} changed` };
        }
      } else if (sid !== undefined) {
        target = findBySid(tree.root, sid);
        if (!target) return { ok: false, code: "not_found", error: `no node with sid ${sid}` };
      }
      const node = target as UiNode;
      let performed = false;
      let failureCode = "device_error";
      let failure = "";
      if (action === "click" || action === "longClick") {
        if (state.lock !== null && state.lock.expiresAt <= Date.now()) state.lock = null;
        if (state.actClickFailures > 0) {
          state.actClickFailures -= 1;
          const ancestor = clickableAncestor(tree.root, node);
          if (ancestor !== null) {
            tap(state, ancestor);
            performed = true;
          } else if (state.lock !== null) {
            return { ok: false, code: "locked", error: "coordinate clicks are unavailable while input is locked" };
          } else {
            performed = true;
          }
        } else {
          tap(state, node);
          performed = true;
        }
        if (action === "longClick") state.lastAction = `long:${node.text}`;
      } else if (action === "scroll") {
        const direction = textOf(args, "direction") ?? "forward";
        if (direction !== "forward" && direction !== "backward" && direction !== "left" && direction !== "right") {
          return { ok: false, code: "bad_request", error: `unknown direction ${direction}` };
        }
        state.swipes += 1;
        state.lastAction = `scroll:${node.key}:${direction}`;
        performed = true;
      } else if (action === "check") {
        if (!node.checkable) {
          failure = "not checkable";
        } else {
          const desired = typeof args.checked === "boolean" ? args.checked : true;
          if (node.checked !== desired) {
            state.checks[node.id] = desired;
            state.lastAction = `check:${node.id}=${desired}`;
            // Mirrors awaitChecked: poll the same window the node came from,
            // never the active root.
            const pollRoot = treeForArgs(state, args, true, false).root;
            const after = sid !== undefined ? findBySid(pollRoot, sid) : byKey(pollRoot, node.key);
            if (after === null || after.checked !== desired) {
              failure = "check_failed";
              failureCode = "device_error";
            } else {
              performed = true;
            }
          }
        }
      } else if (action === "setText") {
        const text = textOf(args, "text");
        if (text === undefined) {
          return { ok: false, code: "bad_request", error: "text required" };
        }
        if (!node.editable) {
          failure = "not editable";
          failureCode = "not_found";
        } else {
          if (boolOf(args, "clear") === true) state.fields[node.id] = "";
          state.fields[node.id] = text;
          state.lastAction = `setText:${node.id}=${text}`;
          performed = true;
        }
      } else if (action === "imeEnter" || action === "paste" || action === "copy" || action === "cut" || action === "focus") {
        state.lastAction = action;
        performed = true;
      } else {
        return { ok: false, code: "bad_request", error: `unknown action ${action}` };
      }
      if (failure !== "") return { ok: false, code: failureCode, error: failure };
      if (performed) state.actionCount++;

      const after = buildTree(state);
      let verified = true;
      const rawVerify = args.verify;
      if (rawVerify && typeof rawVerify === "object") {
        const verify = rawVerify as Record<string, unknown>;
        const goneKey = typeof verify.goneKey === "string" ? verify.goneKey : undefined;
        const appearText = typeof verify.appearText === "string" ? verify.appearText : undefined;
        const pkg = typeof verify.pkg === "string" ? verify.pkg : undefined;
        if (goneKey !== undefined && byKey(after.root, goneKey) !== null) verified = false;
        if (appearText !== undefined && !treeContains(after.root, appearText)) verified = false;
        if (pkg !== undefined && state.pkg !== pkg) verified = false;
      }

      const value: Record<string, unknown> = {
        acted: {
          key: node.key,
          sid: node.sid,
          action,
          text: node.text,
          bounds: node.bounds,
          byCoord: false,
        },
        verified,
        observed: { pkg: state.pkg, activity: `${state.pkg}/.Main`, hash: treeHash(state.display, after.root) },
        ms: 1,
      };
      if (idem !== undefined) state.idempotency.set(idem, value);
      return { ok: true, value };
    }
    case "scrollUntil": {
      const invalidWindow = badWindowId(args);
      if (invalidWindow) return invalidWindow;
      const text = textOf(args, "text");
      const textContains = textOf(args, "textContains");
      const desc = textOf(args, "desc");
      const descContains = textOf(args, "descContains");
      const id = textOf(args, "id");
      if (![text, textContains, desc, descContains, id].some((v) => v !== undefined && v !== "")) {
        return { ok: false, code: "bad_request", error: "scrollUntil needs at least one match condition" };
      }
      const direction = textOf(args, "direction") ?? "forward";
      if (!["forward", "backward", "left", "right"].includes(direction)) {
        return { ok: false, code: "bad_request", error: `unknown direction ${direction}` };
      }
      if (Object.hasOwn(args, "maxScrolls")) {
        const raw = args.maxScrolls;
        if (typeof raw !== "number" || !Number.isInteger(raw)) {
          return { ok: false, code: "bad_request", error: "maxScrolls must be an integer" };
        }
      }
      const maxScrolls = Math.min(Math.max(numOf(args, "maxScrolls") ?? 5, 1), 25);
      const sid = textOf(args, "sid");
      const key = textOf(args, "key");
      const explicit = (sid !== undefined && sid !== "") || (key !== undefined && key !== "");
      let scrolls = 0;
      for (;;) {
        const current = treeForArgs(state, args, true, false);
        const root = current.root;
        let container: UiNode | null = null;
        if (explicit) {
          const node = sid !== undefined && sid !== ""
            ? findBySid(root, sid)
            : key !== undefined && key !== ""
              ? byKey(root, key)
              : null;
          if (node === null) {
            return { ok: false, code: "stale_key", error: "target node no longer exists" };
          }
          container = node.scrollable ? node : scrollableAncestorFake(root, node);
          if (container === null) container = firstScrollableFake(root);
        }
        const match = scrollUntilMatch(root, args);
        if (match !== null) {
          return {
            ok: true,
            value: {
              found: true,
              scrolls,
              node: summarizeFakeNode(match),
              observed: fakeObserved(current),
            },
          };
        }
        if (scrolls >= maxScrolls) break;
        if (!explicit) container = firstScrollableFake(root);
        if (container === null) break;
        state.swipes += 1;
        state.lastAction = `scrollUntil:${direction}`;
        scrolls += 1;
      }
      const final = treeForArgs(state, args, true, false);
      return { ok: true, value: { found: false, scrolls, observed: fakeObserved(final) } };
    }
    case "batch": {
      const started = Date.now();
      const rawSteps = args.steps;
      if (!Array.isArray(rawSteps) || rawSteps.length < 1 || rawSteps.length > 50) {
        return { ok: false, code: "bad_request", error: "steps must contain 1..50 entries" };
      }
      const timeoutMs = Math.min(numOf(args, "timeoutMs") ?? 15000, 55000);
      const continueOnError = boolOf(args, "continueOnError") === true;
      const deadline = started + timeoutMs;
      const results: Record<string, unknown>[] = [];
      let allOk = true;
      let timedOut = false;
      for (const raw of rawSteps) {
        if (Date.now() >= deadline) {
          timedOut = true;
          allOk = false;
          break;
        }
        const step = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
        const stepOp = typeof step.op === "string" ? step.op : "";
        const stepArgs =
          step.args && typeof step.args === "object" ? (step.args as Record<string, unknown>) : {};
        const stepStarted = Date.now();
        let stepResult: OpResult;
        if (stepOp === "") {
          stepResult = { ok: false, code: "bad_request", error: "step op required" };
        } else if (stepOp === "batch") {
          stepResult = { ok: false, code: "bad_request", error: "nested batch is not allowed" };
        } else if (BATCH_ALIASES[stepOp] !== undefined) {
          const badArg = Object.keys(stepArgs).find((name) => !aliasArgAllowed(stepOp, name));
          if (badArg !== undefined) {
            stepResult = { ok: false, code: "bad_request", error: `step op ${stepOp} does not accept arg ${badArg}` };
          } else {
            const mapped: Record<string, unknown> = { ...stepArgs, action: BATCH_ALIASES[stepOp] };
            if (stepOp === "uncheck") mapped.checked = false;
            stepResult = handleOp(state, "act", mapped);
          }
        } else if (stepOp !== "act" && stepOp !== "idle" && stepOp !== "swipe" && stepOp !== "key" && stepOp !== "tree") {
          stepResult = { ok: false, code: "bad_request", error: `unknown step op ${stepOp}` };
        } else {
          stepResult = handleOp(state, stepOp as OpName, stepArgs);
        }
        const entry: Record<string, unknown> = {
          op: stepOp,
          ok: stepResult.ok,
          ms: Date.now() - stepStarted,
        };
        if (stepResult.value !== undefined) entry.result = stepResult.value;
        if (stepResult.code !== undefined) entry.code = stepResult.code;
        if (stepResult.error !== undefined) entry.error = stepResult.error;
        results.push(entry);
        if (!stepResult.ok) {
          allOk = false;
          if (!continueOnError) break;
        }
      }
      const value: Record<string, unknown> = {
        results,
        ok: allOk,
        ms: Date.now() - started,
      };
      if (timedOut) value.timedOut = true;
      return { ok: true, value };
    }
    default:
      return { ok: false, code: "bad_request", error: `unknown op ${String(op)}` };
  }
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

/** Solid gray 8-bit PNG, so tests can assert the real output geometry. */
function screenshotPng(width: number, height: number): string {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // grayscale
  const row = Buffer.alloc(1 + width);
  row.fill(0x44, 1);
  const raw = Buffer.alloc(height * row.length);
  for (let py = 0; py < height; py++) row.copy(raw, py * row.length);
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}

export function signature(state: FakeState): string {
  return JSON.stringify([state.pkg, state.screen, state.fields, state.focusedKey, state.toast]);
}

export interface FakeBridge {
  url: string;
  token: string;
  stop(): void;
  state: FakeState;
  events: Event[];
  /** Total `/events/stream` connections accepted (test observable). */
  streamConnections: number;
  /** Total `/events/stream` requests answered 503 busy (test observable). */
  busyStreamAnswers: number;
  emit(kind: Event["kind"], data: Record<string, unknown>): Event;
  /** Simulates a rotation/resize and emits the matching configuration event. */
  rotate(width: number, height: number, rotation: number, density?: number, fold?: string): Event;
}

export interface FakeBridgeOptions {
  token?: string;
  malformedClick?: boolean;
  version?: string;
  legacyOps?: boolean;
  emptyHash?: boolean;
  uiDelayMs?: number;
  sseDisabled?: boolean;
  sseHeartbeatMs?: number;
  /** Close a stream after this many data frames (reconnect test hook). */
  sseDropAfter?: number;
  /** Answer the first `/events/stream` request with 503 busy (client retry test hook). */
  sseBusyOnce?: boolean;
  /** Delay this op before answering so `/cmd` timeoutMs can be exercised. */
  slowOp?: { op: OpName; ms: number };
  manufacturer?: string;
  brand?: string;
  /** Override /health.agent fields (e.g. connected:false for a disabled service). */
  agent?: Partial<Health["agent"]>;
}

/** Starts an HTTP server that behaves like the axbridge app. */
export function startFakeBridge(opts: FakeBridgeOptions = {}): FakeBridge {
  const token = opts.token ?? TOKEN;
  const malformedClick = opts.malformedClick === true;
  const version = opts.version ?? "0.3.0";
  const legacyOps = opts.legacyOps === true;
  const state = createFakeState({
    emptyHash: opts.emptyHash === true,
    uiDelayMs: opts.uiDelayMs ?? 0,
    manufacturer: opts.manufacturer ?? "Google",
    brand: opts.brand ?? "google",
  });
  const sseDisabled = opts.sseDisabled === true;
  const sseHeartbeatMs = Math.max(10, opts.sseHeartbeatMs ?? 15000);
  const sseDropAfter = opts.sseDropAfter ?? 0;
  const slowOp = opts.slowOp;
  let sseBusyOnce = opts.sseBusyOnce === true;
  let activeStreams = 0;
  let streamConnections = 0;
  let busyStreamAnswers = 0;
  const events: Event[] = [];
  const waiters = new Set<() => void>();
  let nextId = 1;
  let lastSig = signature(state);

  const emit = (kind: Event['kind'], data: Record<string, unknown>) => {
    const e: Event = { id: nextId++, kind, ts: Date.now(), data };
    events.push(e);
    if (events.length > 200) events.shift();
    for (const wake of waiters) wake();
    return e;
  };

  const emitInput = (kind: Event['kind'], n: UiNode, text: string): void => {
    emit(kind, {
      text,
      desc: n.desc,
      id: n.id,
      bounds: n.bounds,
      cls: n.cls,
      clickable: n.clickable,
      editable: n.editable,
    });
  };

  /** Mirrors the device: click/longClick/text events carry source-node fields. */
  const emitInputFor = (
    op: OpName,
    args: Record<string, unknown>,
    result: OpResult,
    root: UiNode,
  ): void => {
    if (!result.ok || !result.value || typeof result.value !== "object") return;
    const value = result.value as Record<string, unknown>;
    if (op === "click") {
      const clicked = value.clicked;
      if (!clicked || typeof clicked !== "object") return;
      const key = (clicked as Record<string, unknown>).key;
      if (typeof key !== "string") return;
      const n = byKey(root, key);
      if (!n) return;
      emitInput(args.long === true ? "longClick" : "click", n, n.text);
      return;
    }
    if (op === "setText") {
      const key = value.key;
      if (typeof key !== "string") return;
      const n = byKey(root, key);
      if (!n) return;
      emitInput("text", n, typeof value.text === "string" ? value.text : n.text);
      return;
    }
    if (op === "act") {
      const action = args.action;
      const acted = value.acted;
      if (typeof action !== "string" || !acted || typeof acted !== "object") return;
      const key = (acted as Record<string, unknown>).key;
      if (typeof key !== "string") return;
      const n = byKey(root, key);
      if (!n) return;
      if (action === "click") emitInput("click", n, n.text);
      else if (action === "longClick") emitInput("longClick", n, n.text);
      else if (action === "setText") {
        const text = typeof args.text === "string" ? args.text : n.text;
        emitInput("text", n, text);
      }
    }
  };

  const noticeUi = () => {
    const sig = signature(state);
    if (sig === lastSig) return;
    lastSig = sig;
    emit("ui", { pkg: state.pkg, cls: state.screen, hash: String(sig.length) });
  };

  emit("hello", { pkg: state.pkg, sdk: 31, model: "fake-2109119DG", ready: true });

  const waitForEvents = async (since: number, waitMs: number): Promise<Event[]> => {
    const ready = () => events.filter((e) => e.id > since);
    const found = ready();
    if (found.length || waitMs <= 0) return found;
    const { promise, resolve } = Promise.withResolvers<void>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = () => {
      waiters.delete(done);
      if (timer) clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(done, waitMs);
    waiters.add(done);
    await promise;
    return ready();
  };

  const json = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  let stopped = false;
  // The device closes the port shortly after answering `disable`.
  const shutdown = (delayMs: number): void => {
    setTimeout(() => {
      if (stopped) return;
      stopped = true;
      void server.stop(true);
    }, delayMs);
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 60,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.headers.get("x-ax-token") !== token) {
        return json({ ok: false, code: "unauthorized", error: "bad token" }, 401);
      }
      if (url.pathname === "/") return json({ name: "axbridge", version, ops: OPS });
      if (url.pathname === "/health" && req.method === "GET") {
        const health: Health = {
          ok: true,
          version,
          overlay: true,
          foreground: true,
          notifications: {
            enabled: true,
            channel: true,
            importance: 2,
            importanceName: "low",
          },
          uptimeMs: 1,
          clients: 1,
          lastClientAt: Date.now(),
          agent: {
            connected: true,
            ready: true,
            pkg: state.pkg,
            sdk: 31,
            model: "fake-2109119DG",
            manufacturer: state.manufacturer,
            brand: state.brand,
            lastSeen: Date.now(),
            ...opts.agent,
          },
        };
        return json(health);
      }
      if (url.pathname === "/tree" && req.method === "GET") {
        const rawDepth = url.searchParams.get("depth");
        let depth: number | undefined;
        if (rawDepth !== null && rawDepth !== "") {
          const parsed = Number(rawDepth);
          if (!Number.isInteger(parsed)) {
            return json({ ok: false, code: "bad_request", error: "depth must be an integer" }, 400);
          }
          if (parsed < 0) {
            return json({ ok: false, code: "bad_request", error: "depth must be >= 0" }, 400);
          }
          depth = parsed;
        }
        const visibleOnly = url.searchParams.get("visibleOnly") !== "false";
        const includeActions = url.searchParams.get("includeActions") === "true";
        const interactiveOnly = url.searchParams.get("interactiveOnly") === "true";
        let value = buildTree(state, visibleOnly, includeActions);
        if (depth !== undefined) value = { ...value, root: pruneDepth(value.root, depth) };
        if (interactiveOnly) {
          const filtered = filterInteractive(value.root, true);
          value = { ...value, root: filtered ?? value.root };
        }
        return json({ ok: true, value, ms: 1 });
      }
      if (url.pathname === "/events/stream" && req.method === "GET") {
        if (sseDisabled) {
          return json({ ok: false, code: "not_found", error: "no event stream" }, 404);
        }
        if (sseBusyOnce) {
          sseBusyOnce = false;
          busyStreamAnswers++;
          return json({ ok: false, code: "busy", error: "too many event streams" }, 503);
        }
        if (activeStreams >= 8) {
          busyStreamAnswers++;
          return json({ ok: false, code: "busy", error: "too many event streams" }, 503);
        }
        activeStreams++;
        streamConnections++;
        let cursor = Number(url.searchParams.get("since") ?? "0");
        if (!Number.isFinite(cursor)) cursor = 0;
        const encoder = new TextEncoder();
        let closed = false;
        let sent = 0;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const send = (text: string): void => {
              if (closed) return;
              controller.enqueue(encoder.encode(text));
            };
            void (async () => {
              try {
                for (;;) {
                  if (closed) return;
                  const oldest = events.length > 0 ? events[0].id : 0;
                  const newest = events.length > 0 ? events[events.length - 1].id : 0;
                  if (cursor > newest) {
                    const next = oldest <= 1 ? 0 : oldest - 1;
                    send(`data: ${JSON.stringify({ gap: true, oldest, next })}\n\n`);
                    cursor = next;
                    continue;
                  }
                  if (cursor > 0 && oldest > 1 && cursor < oldest - 1) {
                    send(`data: ${JSON.stringify({ gap: true, oldest, next: oldest - 1 })}\n\n`);
                    cursor = oldest - 1;
                    continue;
                  }
                  const found = await waitForEvents(cursor, sseHeartbeatMs);
                  if (closed) return;
                  if (found.length === 0) {
                    send(": heartbeat\n\n");
                    continue;
                  }
                  for (const event of found) {
                    send(`data: ${JSON.stringify(event)}\n\n`);
                    cursor = event.id;
                    sent++;
                    if (sseDropAfter > 0 && sent >= sseDropAfter) {
                      closed = true;
                      activeStreams--;
                      controller.close();
                      return;
                    }
                  }
                }
              } catch {
                // The client went away; cancel() owns the counter.
              } finally {
                if (!closed) {
                  closed = true;
                  activeStreams--;
                  try {
                    controller.close();
                  } catch {
                    // Already closed by cancel().
                  }
                }
              }
            })();
          },
          cancel() {
            if (!closed) {
              closed = true;
              activeStreams--;
            }
            for (const wake of waiters) wake();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
        });
      }
      if (url.pathname === "/events" && req.method === "GET") {
        const since = Number(url.searchParams.get("since") ?? "0");
        const wait = Math.min(Number(url.searchParams.get("wait") ?? "0"), 25000);
        const found = await waitForEvents(Number.isFinite(since) ? since : 0, wait);
        return json({ events: found, next: found.length ? found[found.length - 1].id : since });
      }
      if (url.pathname === "/cmd" && req.method === "POST") {
        const started = Date.now();
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return json({ ok: false, code: "bad_request", error: "invalid json" }, 400);
        }
        if (!body || typeof body !== "object") {
          return json({ ok: false, code: "bad_request", error: "body must be an object" }, 400);
        }
        const cmd = body as Record<string, unknown>;
        const op = typeof cmd.op === "string" ? (cmd.op as OpName) : null;
        if (!op || !(op in OP_NAMES)) {
          return json({ ok: false, code: "bad_request", error: "unknown op" }, 400);
        }
        if (
          legacyOps &&
          (op === "idle" || op === "act" || op === "windows" || op === "batch" || op === "disable" || op === "lock" || op === "hud" || op === "abort")
        ) {
          return json({ ok: false, code: "bad_request", error: `unknown op ${op}` }, 400);
        }
        const args =
          cmd.args && typeof cmd.args === "object" ? (cmd.args as Record<string, unknown>) : {};
        // Real /cmd clamps timeoutMs to 1..60000 and answers 504 on overrun. Only
        // explicitly hooked ops are delayed; synchronous fake ops always finish.
        const requestedTimeout = numOf(cmd, "timeoutMs");
        const timeoutMs = Math.min(Math.max(requestedTimeout ?? 10000, 1), 60000);
        if (slowOp !== undefined && op === slowOp.op) {
          const { promise, resolve } = Promise.withResolvers<void>();
          setTimeout(resolve, Math.min(slowOp.ms, timeoutMs));
          await promise;
          if (timeoutMs < slowOp.ms) {
            return json(
              { ok: false, code: "timeout", error: "command timed out", ms: Date.now() - started },
              504,
            );
          }
        }
        if (op === "launch" && typeof args.pkg !== "string" && typeof args.uri !== "string") {
          return json({ ok: false, code: "not_found", error: "package not launchable" }, 200);
        }
        const beforeRoot = buildTree(state, false).root;
        const result = handleOp(state, op, args);
        emitInputFor(op, args, result, beforeRoot);
        noticeUi();
        if (op === "disable" && result.ok) {
          shutdown(50);
          return json(
            { ok: true, action: "disable", disabling: true, ms: Date.now() - started },
            200,
          );
        }
        if (op === "click" && malformedClick && result.ok) {
          return json({ ...result, value: {}, ms: Date.now() - started });
        }
        return json({ ...result, ms: Date.now() - started });
      }
      return json({ ok: false, code: "bad_request", error: "not found" }, 404);
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    token,
    state,
    events,
    get streamConnections() {
      return streamConnections;
    },
    get busyStreamAnswers() {
      return busyStreamAnswers;
    },
    emit,
    rotate(width: number, height: number, rotation: number, density?: number, fold?: string) {
      state.display = {
        width,
        height,
        rotation,
        density: density ?? state.display.density,
        fold: fold ?? state.display.fold,
      };
      return emit("configuration", { ...state.display });
    },
    stop() {
      if (stopped) return;
      stopped = true;
      void server.stop(true);
    },
  };
}

function aliasArgAllowed(op: string, name: string): boolean {
  if (name === "windowId") return true;
  const nodeOnly = name === "key" || name === "sid" || name === "verify" || name === "idempotencyKey";
  if (op === "click" || op === "longClick") return nodeOnly || name === "expect";
  if (op === "setText") return nodeOnly || name === "expect" || name === "text" || name === "clear";
  if (op === "scroll") return nodeOnly || name === "expect" || name === "direction";
  return nodeOnly || name === "expect";
}

const BATCH_ALIASES: Record<string, string> = {
  click: "click",
  longClick: "longClick",
  setText: "setText",
  focus: "focus",
  scroll: "scroll",
  check: "check",
  uncheck: "check",
  imeEnter: "imeEnter",
  paste: "paste",
  copy: "copy",
  cut: "cut",
};

const OP_NAMES: Record<OpName, true> = {
  ping: true,
  tree: true,
  click: true,
  setText: true,
  swipe: true,
  gesture: true,
  key: true,
  launch: true,
  currentApp: true,
  screenshot: true,
  clipboard: true,
  apps: true,
  idle: true,
  act: true,
  scrollUntil: true,
  windows: true,
  batch: true,
  disable: true,
  lock: true,
  hud: true,
  abort: true,
};
