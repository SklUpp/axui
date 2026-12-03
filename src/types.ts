// axui wire types. Source of truth: docs/PROTOCOL.md — keep in sync with the Java bridge.

export type Bounds = [number, number, number, number]; // [left, top, right, bottom]

export interface UiNode {
  key: string; // dot-joined child indexes from root, e.g. "0.2.1"
  idx: number; // indexInParent
  depth: number;
  sid: string; // stable 12-hex node id derived from identity fields
  /** 12-hex structural id: sha1 over (cls,id,role) per ancestor level; ignores bounds/text/desc/state. */
  gid: string;
  cls: string;
  id: string;
  text: string;
  desc: string;
  pkg: string;
  bounds: Bounds;
  clickable: boolean;
  longClickable: boolean;
  scrollable: boolean;
  editable: boolean;
  checkable: boolean;
  checked: boolean;
  selected: boolean;
  enabled: boolean;
  visible: boolean;
  focused: boolean;
  /** Present only when `tree` was asked for `includeActions`. */
  actions?: string[];
  children: UiNode[];
}

export interface TreeDelta {
  prevHash: string;
  added: { sid: string; label: string }[];
  removed: string[];
}

export interface TreeInfo {
  pkg: string;
  activity: string;
  screen: { width: number; height: number };
  rotation: number;
  /** Display density scale; part of the hash so rotation/resize invalidates `since`. */
  density: number;
  ts: number;
  /** 16-hex hash of the full canonical traversal; changes when the screen changes. */
  hash: string;
  /** Present when `tree` was called with `since` and that hash is still cached. */
  delta?: TreeDelta;
  root: UiNode;
}

export interface TreeArgs {
  depth?: number;
  visibleOnly?: boolean;
  includeActions?: boolean;
  interactiveOnly?: boolean;
  since?: string;
  /** Accessibility window id to dump; absent/unknown uses the active root. */
  windowId?: number;
}

export interface TreeUnchanged {
  unchanged: true;
  hash: string;
}

/** Normalized accessibility role derived from class/id/desc (never guessed from arbitrary text). */
export type Role =
  | "button"
  | "edit"
  | "check"
  | "radio"
  | "switch"
  | "tab"
  | "list"
  | "listitem"
  | "text"
  | "image"
  | "dialog"
  | "toolbar"
  | "webview"
  | "unknown";

/**
 * Geometry neighbor anchor. A plain condition (`{text:"Email"}`), a selector
 * (`[{text:"Email"},{desc:"Email"}]`, groups ORed) or an object with `margin`
 * (px tolerance on the perpendicular axis) and optionally an explicit `anchor`.
 */
export interface RelationObject extends Condition {
  margin?: number;
  anchor?: Selector | Condition;
}

export type Relation = Condition | Selector | RelationObject;

/** All present fields are ANDed. */
export interface Condition {
  text?: string;
  textContains?: string;
  textStartsWith?: string;
  textMatches?: string; // regex source, applied to `text`
  desc?: string;
  descContains?: string;
  descMatches?: string;
  id?: string;
  idContains?: string;
  cls?: string;
  clsContains?: string;
  pkg?: string;
  /** Normalized role; `unknown` matches nodes the role map cannot classify. */
  role?: Role;
  /** Candidate is right/left/above/below a matching anchor (center comparison). */
  rightOf?: Relation;
  leftOf?: Relation;
  above?: Relation;
  below?: Relation;
  /** Any ancestor matches this selector (nearest-first). */
  within?: Selector | Condition;
  clickable?: boolean;
  longClickable?: boolean;
  scrollable?: boolean;
  editable?: boolean;
  checkable?: boolean;
  checked?: boolean;
  selected?: boolean;
  enabled?: boolean;
  visible?: boolean;
  depth?: number;
  idx?: number;
  boundsInside?: Bounds;
  boundsContains?: Bounds;
  areaMin?: number;
  areaMax?: number;
  point?: [number, number];
  hasChild?: Condition;
  not?: Condition;
}

/** Groups are ORed, conditions inside a group are ANDed. Empty selector matches every node. */
export type Selector = Condition[];

/** Device-side staleness guard for a keyed action. */
export interface Expect {
  text?: string;
  id?: string;
  cls?: string;
  pkg?: string;
  bounds?: Bounds;
}

export interface OpArgs {
  ping: Record<string, never>;
  tree: TreeArgs;
  click: { key?: string; x?: number; y?: number; long?: boolean; expect?: Expect };
  setText: { key?: string; text: string; clear?: boolean; expect?: Expect };
  swipe: { x1: number; y1: number; x2: number; y2: number; ms?: number };
  gesture: { points: [number, number][]; ms?: number };
  key: { name: KeyName };
  launch: { pkg?: string; uri?: string; timeoutMs?: number };
  currentApp: Record<string, never>;
  screenshot: { scale?: number };
  clipboard: { get?: boolean; set?: string };
  apps: Record<string, never>;
  idle: { timeoutMs?: number; quietMs?: number };
  act: ActArgs;
  scrollUntil: ScrollUntilArgs;
  windows: Record<string, never>;
  batch: BatchArgs;
  disable: Record<string, never>;
  lock: LockArgs;
  hud: HudArgs;
  abort: AbortArgs;
}

export interface LockArgs {
  /** Omitted means "report the current state". */
  on?: boolean;
  message?: string;
  /** 1..600000; the bridge defaults to 300000 and caps at 600000. */
  timeoutMs?: number;
}

export type LockOverlay = "accessibility" | "application";

export interface LockState {
  locked: boolean;
  overlay: LockOverlay | null;
  expiresAt?: number;
}

export interface HudArgs {
  on: boolean;
  text?: string;
  /** 1..600000; the bridge defaults to and caps at 600000. */
  timeoutMs?: number;
}

export interface HudState {
  shown: boolean;
  expiresAt?: number;
}

export interface AbortArgs {
  /** True resets the flag; omitted only reports it. */
  clear?: boolean;
}

export interface AbortState {
  aborted: boolean;
}

export type BatchOp =
  | "act"
  | "idle"
  | "swipe"
  | "key"
  | "tree"
  | "click"
  | "longClick"
  | "setText"
  | "focus"
  | "scroll"
  | "check"
  | "uncheck"
  | "imeEnter"
  | "paste"
  | "copy"
  | "cut";

export interface BatchStep {
  op: BatchOp;
  args?: Record<string, unknown>;
}

export interface BatchArgs {
  steps: BatchStep[];
  continueOnError?: boolean;
  timeoutMs?: number;
}

export interface BatchStepResult {
  op: string;
  ok: boolean;
  result?: unknown;
  code?: string;
  error?: string;
  ms: number;
}

export interface BatchResult {
  results: BatchStepResult[];
  ok: boolean;
  ms: number;
  timedOut?: boolean;
}

export type ActAction =
  | "click"
  | "longClick"
  | "scroll"
  | "check"
  | "imeEnter"
  | "paste"
  | "copy"
  | "cut"
  | "focus";

export type ScrollDirection = "forward" | "backward" | "left" | "right";

/** All provided conditions must hold. */
export interface ActVerify {
  goneKey?: string;
  /** No node with this structural id may remain. Structural ids can repeat. */
  goneGid?: string;
  appearText?: string;
  pkg?: string;
  /** The active-screen hash must differ from this value. */
  changedFromHash?: string;
  timeoutMs?: number;
}

/** Opt-in quiet-window wait after an action; omitted leaves `act` unchanged. */
export interface ActSettle {
  quietMs?: number;
  timeoutMs?: number;
}

export interface ActArgs {
  key?: string;
  sid?: string;
  expect?: Expect;
  action: ActAction;
  direction?: ScrollDirection;
  checked?: boolean;
  verify?: ActVerify;
  settle?: ActSettle;
  idempotencyKey?: string;
  /** Accessibility window id for key/sid resolution; absent/unknown uses the active root. */
  windowId?: number;
}

export interface Acted {
  key: string;
  sid: string;
  action: string;
  text: string;
  bounds: Bounds;
  byCoord: boolean;
}

export interface Observed {
  pkg: string;
  activity: string;
  hash: string;
}

export interface ActResult {
  acted: Acted;
  verified: boolean;
  deduped?: boolean;
  settled?: IdleResult;
  observed: Observed;
  ms: number;
}

/** Predicates are ANDed; at least one must be present. */
export interface ScrollUntilArgs {
  key?: string;
  sid?: string;
  direction?: ScrollDirection;
  maxScrolls?: number;
  text?: string;
  textContains?: string;
  desc?: string;
  descContains?: string;
  id?: string;
  windowId?: number;
}

/** Compact in-process node summary returned when the target is found. */
export interface ScrollUntilNode {
  key: string;
  sid: string;
  gid: string;
  cls: string;
  text: string;
  desc: string;
  bounds: Bounds;
}

export interface ScrollUntilResult {
  found: boolean;
  scrolls: number;
  node?: ScrollUntilNode;
  observed: Observed;
}

export interface IdleResult {
  stable: boolean;
  hash: string;
  waitedMs: number;
}

export interface WindowInfo {
  id: number;
  type: number;
  typeName: string;
  active: boolean;
  focused: boolean;
  pkg: string;
  title: string;
  bounds: Bounds;
}

export interface WindowsResult {
  activeId: number;
  windows: WindowInfo[];
}

export type OpName = keyof OpArgs;

export type KeyName =
  | 'back'
  | 'home'
  | 'recents'
  | 'notifications'
  | 'quickSettings'
  | 'powerDialog'
  | 'splitScreen'
  | 'volumeUp'
  | 'volumeDown';

export interface Command<O extends OpName = OpName> {
  op: O;
  args?: OpArgs[O];
  timeoutMs?: number;
}

export interface OpResult {
  ok: boolean;
  value?: unknown;
  error?: string;
  code?: string;
}

export interface CommandResult extends OpResult {
  ms: number;
}

export interface Clicked {
  key: string;
  text: string;
  bounds: Bounds;
  byCoord: boolean;
}

export interface AppInfo {
  pkg: string;
  label: string;
  /** Present when the bridge reports it (newer bridges only). */
  versionName?: string;
  versionCode?: number;
}

/** Raw `screenshot` op value. `screen` is the unscaled display bitmap size. */
export interface ScreenshotValue {
  png: string;
  width: number;
  height: number;
  screen?: { width: number; height: number };
}

export interface Event {
  id: number;
  kind: 'ui' | 'app' | 'log' | 'hello' | 'click' | 'longClick' | 'text' | 'notification' | 'configuration';
  ts: number;
  data: Record<string, unknown>;
}

/** Emitted on the SSE stream when `since` predates the retained ring. */
export interface EventGap {
  gap: true;
  oldest: number;
  next: number;
}

export type EventStreamItem = Event | EventGap;

export interface NotificationStatus {
  /** NotificationManager.areNotificationsEnabled (false when unreadable). */
  enabled: boolean;
  /** Whether the axbridge channel exists (true below API 26). */
  channel: boolean;
  /** NotificationManager importance; -1 when unknown. */
  importance: number;
  importanceName: "none" | "min" | "low" | "default" | "high" | "unknown";
}

export interface Health {
  ok: boolean;
  version: string;
  appVersion?: string;
  appVersionCode?: number;
  overlay: boolean;
  foreground: boolean;
  /** Absent on bridges older than this field. */
  notifications?: NotificationStatus;
  uptimeMs: number;
  /** Open HTTP connections (keep-alive included). */
  clients: number;
  /** Wall-clock ms of the last accepted request. */
  lastClientAt: number;
  agent: {
    connected: boolean;
    ready: boolean;
    pkg: string;
    sdk: number;
    model: string;
    manufacturer: string;
    brand: string;
    lastSeen: number;
  };
}

export interface PingValue {
  ready: boolean;
  sdk: number;
  model: string;
  manufacturer: string;
  brand: string;
  version?: string;
  appVersion?: string;
  appVersionCode?: number;
}

export type FlowGuardAction = 'click' | 'back' | 'home';

/** Flow-level trap: while `sel` matches, perform `action` before the next step. */
export interface FlowGuard {
  sel: Selector;
  action: FlowGuardAction;
  cooldownMs?: number;
}

export type FlowVarField = 'text' | 'desc' | 'id' | 'cls';

export interface FlowStep {
  launch?: { app: string; timeoutMs?: number };
  waitFor?: { sel: Selector; timeoutMs?: number };
  waitGone?: { sel: Selector; timeoutMs?: number };
  click?: {
    sel: Selector;
    long?: boolean;
    verifyGone?: Selector;
    verifyPkg?: string;
    verifyText?: string;
    timeoutMs?: number;
  };
  type?: { sel?: Selector; key?: string; text: string; clear?: boolean };
  scrollUntil?: {
    direction?: 'up' | 'down' | 'left' | 'right' | ScrollDirection;
    maxScrolls?: number;
    sel?: Selector;
    text?: string;
    textContains?: string;
    desc?: string;
    descContains?: string;
    id?: string;
    container?: Selector;
  };
  swipe?: { x1: number; y1: number; x2: number; y2: number; ms?: number };
  key?: { name: KeyName };
  assert?: { sel?: Selector; exists?: boolean; gone?: boolean; pkg?: string; timeoutMs?: number };
  assertApp?: { pkg: string };
  retry?: { steps: FlowStep[]; attempts: number; delayMs?: number };
  setVar?: { name: string; sel?: Selector; field?: FlowVarField; value?: string };
  screenshot?: { path?: string; var?: string };
  sleep?: number;
  toast?: string;
  log?: string;
  id?: string;
  onFail?: 'abort' | 'continue';
  /** R1: false disables recovery; object tunes back/relaunch and the pass budget. */
  recover?: boolean | { back?: boolean; relaunch?: boolean; max?: number };
  /** R1: what to do when a selector matches more than one node. */
  onAmbiguous?: 'fail' | 'first';
}

export interface Flow {
  name: string;
  app?: string;
  /** R1: allow the relaunch rung for this flow (one launch per run). */
  restart?: boolean;
  vars?: Record<string, string>;
  guards?: FlowGuard[];
  steps: FlowStep[];
}

// --- structural graph (docs/STRUCTURAL.md M2–M4) ---------------------------
// Only structural identities and labels are persisted: never bounds, raw
// screen text, tokens, or screenshots.

/** Compact node kept in a graph screen for `show`/`find`, not for actions. */
export interface GraphNodeSummary {
  gid: string;
  role: Role;
  cls: string;
  id: string;
  /** Static label used for matching; absent when the node has none. */
  label?: string;
  /** Accessibility description; absent when empty. */
  desc?: string;
  clickable: boolean;
  longClickable: boolean;
  scrollable: boolean;
  editable: boolean;
  depth: number;
}

/** A verified screen: static skeleton plus the observations that produced it. */
export interface GraphScreen {
  /** 12-hex `sha1(pkg|activity|fingerprint)`. */
  id: string;
  /** 12-hex skeleton hash: ordered (role,id,depth) plus static labels. */
  fingerprint: string;
  pkg: string;
  activity: string;
  /** Accessibility window type; 0 for the application window. */
  windowType: number;
  /** Static labels that participated in the fingerprint, stable order. */
  labels: string[];
  nodes: GraphNodeSummary[];
  seen: number;
  lastSeen: number;
  /** Fingerprints attributed to this screen when volatile regions shifted. */
  variants?: string[];
}

/** Observed transition action; arguments are identities, never coordinates. */
export type GraphAction =
  | { kind: "launch"; pkg: string }
  | { kind: "click"; gid: string }
  | { kind: "long"; gid: string }
  | { kind: "scroll"; dir: ScrollDirection; containerGid?: string }
  | { kind: "key"; name: "back" | "home" }
  | { kind: "type"; gid: string };

/** Skeleton change across a transition: added/removed roles. */
export interface GraphDelta {
  added: string[];
  removed: string[];
}

/** A transition verified by a screen fingerprint change or expected delta. */
export interface GraphEdge {
  from: string;
  to: string;
  action: GraphAction;
  /** Total observations, including failed ones. */
  seen: number;
  /** Observations that landed on `to`. */
  ok: number;
  lastSeen: number;
  delta?: GraphDelta;
  /** Dialog labels that appeared between the action and the target screen. */
  guards?: string[];
  appVersion?: string;
  device?: string;
}

/** One verified hop of a graph path, with the guards to satisfy on the way. */
export interface GraphPathStep {
  from: string;
  to: string;
  action: GraphAction;
  guards: string[];
  delta?: GraphDelta;
}

/** Structural match returned by `ax graph find`. */
export interface GraphFindHit {
  screenId: string;
  /** Absent for screen-level hits (label or fingerprint match). */
  node?: GraphNodeSummary;
  matched: "label" | "id" | "role" | "gid";
}

/** `ax graph build` limits; every bound is optional except the app. */
export interface GraphBuildOptions {
  /** Package or label resolved through the bridge `apps` op. */
  app: string;
  maxScreens?: number;
  maxActions?: number;
  maxDepth?: number;
  /** Wall-clock budget in milliseconds; the partial graph is saved on exhaustion. */
  budgetMs?: number;
  dryRun?: boolean;
  /** Flip switches/checkboxes during crawl; default records but does not flip. */
  allowToggles?: boolean;
  /** Persist vetted static UI labels; default stores structure only. */
  persistLabels?: boolean;
}

/** Why a crawl candidate was not followed or a transition was rejected. */
export interface GraphBuildFailure {
  screenId?: string;
  gid?: string;
  label?: string;
  reason: string;
}

export interface GraphBuildResult {
  pkg: string;
  dryRun: boolean;
  /** Screens observed (new or existing). */
  screens: number;
  /** Verified edges observed. */
  edges: number;
  /** Controls deliberately not followed (destructive, input, toggle). */
  skipped: number;
  failures: GraphBuildFailure[];
  elapsedMs: number;
  /** False for `--dry-run` or when persistence failed. */
  saved: boolean;
}

/** On-disk graph document: `<device>-<pkg>.json`, schema-versioned. */
export interface GraphFile {
  /** Bump on breaking shape changes; loaders ignore other versions. */
  schema: number;
  device: string;
  pkg: string;
  appVersion?: string;
  updatedAt: number;
  screens: GraphScreen[];
  edges: GraphEdge[];
}
