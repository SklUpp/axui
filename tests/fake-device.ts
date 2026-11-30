/* In-process test double of the axbridge APK: same HTTP surface as docs/PROTOCOL.md.
 * Deterministic fake Android screen so CLI/flow tests run without a phone.
 */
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
export const TOKEN = "0123456789abcdef";

export interface FakeState {
  pkg: string;
  screen: "login" | "welcome" | "settings" | "generic";
  fields: Record<string, string>;
  focusedKey: string;
  toast: string | null;
  lastAction: string | null;
}

export function createFakeState(overrides: Partial<FakeState> = {}): FakeState {
  return {
    pkg: PKG,
    screen: "login",
    fields: { username: "", password: "" },
    focusedKey: "",
    toast: null,
    lastAction: null,
    ...overrides,
  };
}

function node(p: Partial<UiNode> & { cls: string }, children: UiNode[] = []): UiNode {
  return {
    key: "",
    idx: 0,
    depth: 0,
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

const SCREEN = { width: 1080, height: 2400 };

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

function settingsScreen(): UiNode {
  return node({ cls: "android.widget.FrameLayout", bounds: [0, 0, 1080, 2400] }, [
    node({ cls: "android.widget.TextView", text: "Settings", bounds: [100, 200, 980, 320] }),
    node({
      cls: "android.widget.Button",
      text: "Network & internet",
      clickable: true,
      bounds: [100, 400, 980, 520],
    }),
    node({ cls: "android.widget.Button", text: "Wi-Fi", clickable: true, bounds: [100, 560, 980, 680] }),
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

export function buildTree(state: FakeState, visibleOnly = true): TreeInfo {
  const root =
    state.screen === "login"
      ? loginScreen(state)
      : state.screen === "welcome"
        ? welcomeScreen(state)
        : state.screen === "settings"
          ? settingsScreen()
          : genericScreen(state.pkg);
  indexNode(root, state.pkg, "0", 0);
  if (visibleOnly) prune(root);
  return {
    pkg: state.pkg,
    activity: `${state.pkg}/.Main`,
    screen: SCREEN,
    rotation: 0,
    ts: Date.now(),
    root,
  };
}

export function byKey(root: UiNode, key: string): UiNode | null {
  const parts = key.split(".");
  let cur: UiNode = root;
  for (const part of parts.slice(1)) {
    const idx = Number(part);
    if (!Number.isInteger(idx) || idx < 0 || idx >= cur.children.length) return null;
    cur = cur.children[idx];
  }
  return cur;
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
  if (n.text === "Login") {
    if (state.fields.username) {
      state.screen = "welcome";
      state.toast = null;
    } else {
      state.toast = "Enter username";
    }
  } else if (n.text === "Logout") {
    state.screen = "login";
    state.fields = { username: "", password: "" };
  } else if (n.text === "Network & internet") {
    state.toast = "Opening network settings";
  } else if (n.text === "OK") {
    state.toast = "ok";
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

export function handleOp(state: FakeState, op: OpName, args: Record<string, unknown> = {}): OpResult {
  const tree = buildTree(state, boolOf(args, "visibleOnly") !== false);
  switch (op) {
    case "ping":
      return { ok: true, value: { ready: true, sdk: 31, model: "fake-2109119DG", version: "fake" } };
    case "tree":
      return { ok: true, value: tree };
    case "click": {
      const long = boolOf(args, "long") === true;
      const x = numOf(args, "x");
      const y = numOf(args, "y");
      if (x !== undefined && y !== undefined) {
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
      tap(state, found);
      if (long) state.lastAction = `long:${found.text}`;
      return {
        ok: true,
        value: { clicked: { key: found.key, text: found.text, bounds: found.bounds, byCoord: false }, ms: 1 },
      };
    }
    case "setText": {
      const key = textOf(args, "key") || state.focusedKey;
      if (!key) return { ok: false, code: "not_found", error: "no focused editable" };
      const found = byKey(tree.root, key);
      if (!found) return { ok: false, code: "stale_key", error: `no node at key ${key}` };
      if (!found.editable) return { ok: false, code: "not_found", error: `${key} is not editable` };
      const text = textOf(args, "text") ?? "";
      state.fields[found.id] = text;
      state.lastAction = `setText:${found.id}=${text}`;
      return { ok: true, value: { key: found.key, text } };
    }
    case "swipe":
      state.lastAction = `swipe:${numOf(args, "x1")},${numOf(args, "y1")},${numOf(args, "x2")},${numOf(args, "y2")}`;
      return { ok: true, value: { ms: numOf(args, "ms") ?? 300 } };
    case "gesture": {
      const raw = args.points;
      const points = Array.isArray(raw) ? raw : [];
      state.lastAction = `gesture:${points.length}`;
      return { ok: true, value: { ms: numOf(args, "ms") ?? 300 } };
    }
    case "key": {
      const name = textOf(args, "name") ?? "";
      state.lastAction = `key:${name}`;
      if (name === "back") {
        if (state.screen === "welcome") state.screen = "login";
        else if (state.screen === "settings") state.screen = "generic";
      }
      return { ok: true, value: { name } };
    }
    case "launch": {
      const pkg = textOf(args, "pkg");
      if (!pkg) return { ok: false, code: "bad_request", error: "pkg required" };
      state.pkg = pkg;
      state.screen = pkg === PKG ? "login" : pkg === SETTINGS ? "settings" : "generic";
      state.toast = null;
      return { ok: true, value: { pkg, ms: 1 } };
    }
    case "currentApp":
      return { ok: true, value: { pkg: state.pkg, activity: `${state.pkg}/.Main` } };
    case "screenshot":
      return { ok: true, value: { png: ONE_PX_PNG, width: 1, height: 1 } };
    case "clipboard": {
      const set = textOf(args, "set");
      return { ok: true, value: { text: set ?? "" } };
    }
    case "apps":
      return { ok: true, value: { apps: [{ pkg: PKG, label: "Example" }, { pkg: SETTINGS, label: "Settings" }] } };
    default:
      return { ok: false, code: "bad_request", error: `unknown op ${String(op)}` };
  }
}

const ONE_PX_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

export function signature(state: FakeState): string {
  return JSON.stringify([state.pkg, state.screen, state.fields, state.focusedKey, state.toast]);
}

export interface FakeBridge {
  url: string;
  token: string;
  stop(): void;
  state: FakeState;
  events: Event[];
}

/** Starts an HTTP server that behaves like the axbridge app. */
export function startFakeBridge(opts: { token?: string; malformedClick?: boolean } = {}): FakeBridge {
  const token = opts.token ?? TOKEN;
  const malformedClick = opts.malformedClick === true;
  const state = createFakeState();
  const events: Event[] = [];
  const waiters = new Set<() => void>();
  let nextId = 1;
  let lastSig = signature(state);
  let lastEmit = 0;

  const emit = (kind: Event['kind'], data: Record<string, unknown>) => {
    const e: Event = { id: nextId++, kind, ts: Date.now(), data };
    events.push(e);
    if (events.length > 200) events.shift();
    for (const wake of waiters) wake();
    return e;
  };

  const noticeUi = () => {
    const sig = signature(state);
    const now = Date.now();
    if (sig === lastSig || now - lastEmit < 50) return;
    lastSig = sig;
    lastEmit = now;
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

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 60,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/") return json({ name: "axbridge", version: "fake", ops: [] });
      if (req.headers.get("x-ax-token") !== token) {
        return json({ ok: false, code: "unauthorized", error: "bad token" }, 401);
      }
      if (url.pathname === "/health" && req.method === "GET") {
        const health: Health = {
          ok: true,
          version: "fake",
          uptimeMs: 1,
          agent: {
            connected: true,
            ready: true,
            pkg: state.pkg,
            sdk: 31,
            model: "fake-2109119DG",
            lastSeen: Date.now(),
          },
        };
        return json(health);
      }
      if (url.pathname === "/tree" && req.method === "GET") {
        const visibleOnly = url.searchParams.get("visibleOnly") !== "false";
        return json({ ok: true, value: buildTree(state, visibleOnly), ms: 1 });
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
        const args =
          cmd.args && typeof cmd.args === "object" ? (cmd.args as Record<string, unknown>) : {};
        if (op === "launch" && typeof args.pkg !== "string") {
          return json({ ok: false, code: "not_found", error: "package not launchable" }, 200);
        }
        const result = handleOp(state, op, args);
        noticeUi();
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
    stop() {
      server.stop(true);
    },
  };
}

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
};
