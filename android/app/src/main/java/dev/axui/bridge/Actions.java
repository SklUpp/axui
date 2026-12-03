package dev.axui.bridge;

import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.GestureDescription;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ActivityInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.graphics.Bitmap;
import android.graphics.Path;
import android.graphics.Rect;
import android.hardware.HardwareBuffer;
import android.media.AudioManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.Settings;
import android.util.Base64;
import android.view.Display;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executor;
import java.util.concurrent.TimeUnit;

/** Executes the protocol ops against the accessibility service. */
final class Actions {
    static final String[] OPS = {
            "ping", "tree", "click", "setText", "swipe", "gesture", "key",
            "launch", "currentApp", "screenshot", "clipboard", "apps",
            "idle", "act", "scrollUntil", "windows", "batch", "disable", "lock", "hud", "abort"
    };

    private static final long DEFAULT_CMD_TIMEOUT_MS = 10000L;
    private static final long MAX_CMD_TIMEOUT_MS = 60000L;
    private static final int IDEMPOTENCY_CAPACITY = 128;
    private static final int SNAPSHOT_CAPACITY = 4;
    /** Floor between idle hash samples so quietMs=0 cannot spin the CPU. */
    private static final long MIN_IDLE_GAP_MS = 80L;

    /** sid -> label for the last SNAPSHOT_CAPACITY hashes, used by `since` deltas. */
    private final Map<String, Map<String, String>> snapshots =
            new LinkedHashMap<String, Map<String, String>>(8, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(
                        Map.Entry<String, Map<String, String>> eldest) {
                    return size() > SNAPSHOT_CAPACITY;
                }
            };

    private final AxService service;
    private final Map<String, JSONObject> idempotent = new LinkedHashMap<String, JSONObject>(
            16, 0.75f, true) {
        @Override
        protected boolean removeEldestEntry(Map.Entry<String, JSONObject> eldest) {
            return size() > IDEMPOTENCY_CAPACITY;
        }
    };

    Actions(AxService service) {
        this.service = service;
    }

    static final class Result {
        final boolean ok;
        final JSONObject value;
        final String code;
        final String error;
        final int status;

        private Result(boolean ok, JSONObject value, String code, String error, int status) {
            this.ok = ok;
            this.value = value;
            this.code = code;
            this.error = error;
            this.status = status;
        }

        static Result ok(JSONObject value) {
            return new Result(true, value, null, null, 200);
        }

        static Result fail(String code, String error) {
            return new Result(false, null, code, error, 200);
        }

        static Result fail(String code, String error, int status) {
            return new Result(false, null, code, error, status);
        }
    }

    static JSONObject toJson(Result result, long ms) {
        JSONObject out = Json.obj();
        Json.put(out, "ok", result.ok);
        if (result.value != null) {
            Json.put(out, "value", result.value);
        }
        if (result.code != null) {
            Json.put(out, "code", result.code);
        }
        if (result.error != null) {
            Json.put(out, "error", result.error);
        }
        Json.put(out, "ms", ms);
        return out;
    }

    static boolean isOp(String op) {
        for (String known : OPS) {
            if (known.equals(op)) {
                return true;
            }
        }
        return false;
    }

    Result execute(String op, JSONObject args) {
        JSONObject a = args != null ? args : Json.obj();
        service.touch();
        if ("ping".equals(op)) {
            return ping();
        }
        if ("tree".equals(op)) {
            return treeOp(a);
        }
        if ("click".equals(op)) {
            return click(a);
        }
        if ("setText".equals(op)) {
            return setText(a);
        }
        if ("swipe".equals(op)) {
            return swipe(a);
        }
        if ("gesture".equals(op)) {
            return gestureOp(a);
        }
        if ("key".equals(op)) {
            return key(a);
        }
        if ("launch".equals(op)) {
            return launch(a);
        }
        if ("currentApp".equals(op)) {
            return currentApp();
        }
        if ("screenshot".equals(op)) {
            return screenshot(a);
        }
        if ("clipboard".equals(op)) {
            return clipboard(a);
        }
        if ("apps".equals(op)) {
            return apps();
        }
        if ("idle".equals(op)) {
            return idle(a);
        }
        if ("act".equals(op)) {
            return act(a);
        }
        if ("scrollUntil".equals(op)) {
            return scrollUntil(a);
        }
        if ("windows".equals(op)) {
            return windows();
        }
        if ("batch".equals(op)) {
            return batch(a);
        }
        if ("lock".equals(op)) {
            return lockOp(a);
        }
        if ("hud".equals(op)) {
            return hudOp(a);
        }
        if ("abort".equals(op)) {
            return abortOp(a);
        }
        return Result.fail("bad_request", "unknown op " + op, 400);
    }

    JSONObject tree(int maxDepth, boolean visibleOnly, boolean interactiveOnly,
                    boolean includeActions) {
        return tree(maxDepth, visibleOnly, interactiveOnly, includeActions, null, null);
    }

    private JSONObject tree(int maxDepth, boolean visibleOnly, boolean interactiveOnly,
                            boolean includeActions, String knownHash) {
        return tree(maxDepth, visibleOnly, interactiveOnly, includeActions, knownHash, null);
    }

    private JSONObject tree(int maxDepth, boolean visibleOnly, boolean interactiveOnly,
                            boolean includeActions, String knownHash, Integer windowId) {
        String pkg = service.lastPkg();
        return UiTree.dump(service, maxDepth, visibleOnly, interactiveOnly, includeActions,
                pkg, service.activityHint(pkg), knownHash, windowId);
    }

    private Result ping() {
        JSONObject value = Json.obj();
        Json.put(value, "ready", true);
        Json.put(value, "sdk", Build.VERSION.SDK_INT);
        Json.put(value, "model", Build.MODEL == null ? "" : Build.MODEL);
        Json.put(value, "manufacturer", Build.MANUFACTURER == null ? "" : Build.MANUFACTURER);
        Json.put(value, "brand", Build.BRAND == null ? "" : Build.BRAND);
        Json.put(value, "version", AxService.VERSION);
        if (!service.appVersion().isEmpty()) {
            Json.put(value, "appVersion", service.appVersion());
            Json.put(value, "appVersionCode", service.appVersionCode());
        }
        return Result.ok(value);
    }

    private Result lockOp(JSONObject a) {
        Boolean on = Json.optBool(a, "on");
        if (a.has("on") && on == null) {
            return Result.fail("bad_request", "on must be a boolean", 400);
        }
        String message = Json.optString(a, "message");
        long timeoutMs = OverlayLock.DEFAULT_TIMEOUT_MS;
        Double requested = Json.optDouble(a, "timeoutMs");
        if (requested != null) {
            timeoutMs = Math.round(requested.doubleValue());
            if (timeoutMs < 1L || timeoutMs > OverlayLock.MAX_TIMEOUT_MS) {
                return Result.fail("bad_request", "timeoutMs must be 1..600000", 400);
            }
        }
        try {
            return Result.ok(service.setLock(on, message, timeoutMs));
        } catch (UnsupportedOperationException e) {
            String detail = e.getMessage();
            return Result.fail("unsupported",
                    detail == null || detail.isEmpty() ? "no overlay type available" : detail);
        } catch (RuntimeException e) {
            return Result.fail("device_error", message(e));
        }
    }

    private Result hudOp(JSONObject a) {
        Boolean on = Json.optBool(a, "on");
        if (on == null) {
            return Result.fail("bad_request", "on must be a boolean", 400);
        }
        String text = Json.optString(a, "text");
        long timeoutMs = Hud.DEFAULT_TIMEOUT_MS;
        Double requested = Json.optDouble(a, "timeoutMs");
        if (requested != null) {
            long value = Math.round(requested.doubleValue());
            if (value < 1L) {
                value = Hud.DEFAULT_TIMEOUT_MS;
            }
            timeoutMs = Math.min(value, Hud.MAX_TIMEOUT_MS);
        }
        try {
            return Result.ok(service.setHud(on, text, timeoutMs));
        } catch (UnsupportedOperationException e) {
            String detail = e.getMessage();
            return Result.fail("unsupported",
                    detail == null || detail.isEmpty() ? "no overlay type available" : detail);
        } catch (RuntimeException e) {
            return Result.fail("device_error", message(e));
        }
    }

    private Result abortOp(JSONObject a) {
        Boolean clear = Json.optBool(a, "clear");
        if (a.has("clear") && clear == null) {
            return Result.fail("bad_request", "clear must be a boolean", 400);
        }
        return Result.ok(service.abortOp(clear));
    }

    private Result treeOp(JSONObject a) {
        int depth = -1;
        Integer requested = Json.optInt(a, "depth");
        if (requested != null) {
            if (requested.intValue() < 0) {
                return Result.fail("bad_request", "depth must be >= 0", 400);
            }
            depth = requested.intValue();
        }
        Boolean visible = Json.optBool(a, "visibleOnly");
        boolean visibleOnly = visible == null || visible.booleanValue();
        boolean includeActions = Boolean.TRUE.equals(Json.optBool(a, "includeActions"));
        boolean interactiveOnly = Boolean.TRUE.equals(Json.optBool(a, "interactiveOnly"));
        String since = Json.optString(a, "since");
        Integer windowId = Json.optInt(a, "windowId");
        if (a.has("windowId") && windowId == null) {
            return Result.fail("bad_request", "windowId must be an integer", 400);
        }

        // The hash and sid labels always come from the full, unpruned tree.
        JSONObject full = tree(-1, false, false, false, null, windowId);
        if (full == null) {
            return Result.fail("device_error", "no active window");
        }
        String currentHash = Json.optString(full, "hash");
        if (currentHash == null) {
            currentHash = "";
        }
        Map<String, String> labels = new LinkedHashMap<String, String>();
        collectLabels(full.optJSONObject("root"), labels);

        if (since != null && since.equals(currentHash)) {
            remember(currentHash, labels);
            JSONObject value = Json.obj();
            Json.put(value, "unchanged", true);
            Json.put(value, "hash", currentHash);
            return Result.ok(value);
        }

        JSONObject display;
        if (!visibleOnly && !interactiveOnly && depth < 0 && !includeActions) {
            display = full;
        } else {
            // One Android read serves the hash and the display view; the second
            // traversal is only needed when actions must be read or the full
            // dump was truncated by MAX_NODES.
            display = includeActions ? null : UiTree.prune(full, depth, visibleOnly, interactiveOnly);
            if (display == null) {
                display = tree(depth, visibleOnly, interactiveOnly, includeActions,
                        currentHash, windowId);
                if (display == null) {
                    return Result.fail("device_error", "no active window");
                }
            }
        }
        Json.put(display, "hash", currentHash);

        if (since != null && !since.isEmpty()) {
            Map<String, String> previous = snapshots.get(since);
            if (previous != null) {
                Json.put(display, "delta", delta(previous, labels, since));
            }
        }
        remember(currentHash, labels);
        return Result.ok(display);
    }

    private void remember(String hash, Map<String, String> labels) {
        if (hash.isEmpty()) {
            return;
        }
        snapshots.put(hash, labels);
    }

    private static void collectLabels(JSONObject node, Map<String, String> out) {
        if (node == null) {
            return;
        }
        String sid = Json.optString(node, "sid");
        if (sid != null && !sid.isEmpty()) {
            out.put(sid, label(node));
        }
        JSONArray children = node.optJSONArray("children");
        if (children == null) {
            return;
        }
        for (int i = 0; i < children.length(); i++) {
            collectLabels(children.optJSONObject(i), out);
        }
    }

    private static String label(JSONObject node) {
        if (node == null) {
            return "";
        }
        String text = Json.optString(node, "text");
        if (text != null && !text.isEmpty()) {
            return text;
        }
        String desc = Json.optString(node, "desc");
        if (desc != null && !desc.isEmpty()) {
            return desc;
        }
        JSONArray children = node.optJSONArray("children");
        if (children != null) {
            for (int i = 0; i < children.length(); i++) {
                String child = label(children.optJSONObject(i));
                if (!child.isEmpty()) {
                    return child;
                }
            }
        }
        return "";
    }

    private static JSONObject delta(Map<String, String> previous, Map<String, String> current,
                                    String prevHash) {
        JSONArray added = Json.arr();
        for (Map.Entry<String, String> entry : current.entrySet()) {
            if (!previous.containsKey(entry.getKey())) {
                JSONObject item = Json.obj();
                Json.put(item, "sid", entry.getKey());
                Json.put(item, "label", entry.getValue());
                Json.add(added, item);
            }
        }
        JSONArray removed = Json.arr();
        for (String sid : previous.keySet()) {
            if (!current.containsKey(sid)) {
                Json.add(removed, sid);
            }
        }
        JSONObject delta = Json.obj();
        Json.put(delta, "prevHash", prevHash);
        Json.put(delta, "added", added);
        Json.put(delta, "removed", removed);
        return delta;
    }

    private Result click(JSONObject a) {
        long started = System.currentTimeMillis();
        Double x = Json.optDouble(a, "x");
        Double y = Json.optDouble(a, "y");
        boolean longPress = Boolean.TRUE.equals(Json.optBool(a, "long"));

        if (x != null && y != null) {
            if (service.lockActive()) {
                return Result.fail("locked", "coordinate clicks are unavailable while input is locked");
            }
            if (!finite(x.doubleValue()) || !finite(y.doubleValue())) {
                return Result.fail("bad_request", "x,y must be finite", 400);
            }
            if (!gestureTap(x.floatValue(), y.floatValue(), longPress ? 600L : 40L)) {
                return Result.fail("device_error", "gesture failed");
            }
            JSONObject clicked = Json.obj();
            Json.put(clicked, "key", "");
            Json.put(clicked, "text", "");
            Json.put(clicked, "bounds", UiTree.boundsArray(
                    Math.round(x.floatValue()), Math.round(y.floatValue()),
                    Math.round(x.floatValue()), Math.round(y.floatValue())));
            Json.put(clicked, "byCoord", true);
            return clickValue(clicked, started);
        }

        String key = Json.optString(a, "key");
        if (key == null || key.isEmpty()) {
            return Result.fail("bad_request", "click needs key or x,y", 400);
        }
        AccessibilityNodeInfo root = activeRoot();
        if (root == null) {
            return Result.fail("device_error", "no active window");
        }
        AccessibilityNodeInfo node = UiTree.resolve(root, key);
        if (node == null) {
            return Result.fail("stale_key", "no node at key " + key, 409);
        }
        JSONObject expect = Json.optObj(a, "expect");
        if (expect != null && !UiTree.matches(node, expect)) {
            return Result.fail("stale_key", "node " + key + " changed", 409);
        }
        Rect bounds = new Rect();
        node.getBoundsInScreen(bounds);
        boolean allowCoord = expect == null || Json.optString(expect, "pkg") == null;
        ClickOutcome outcome = clickNode(node, longPress, allowCoord);
        if (!outcome.done) {
            return Result.fail(outcome.code, outcome.message);
        }
        JSONObject clicked = Json.obj();
        Json.put(clicked, "key", key);
        Json.put(clicked, "text", UiTree.textOf(node));
        Json.put(clicked, "bounds", UiTree.boundsArray(bounds));
        Json.put(clicked, "byCoord", outcome.byCoord);
        return clickValue(clicked, started);
    }

    /** Shared click/long-click ladder: ACTION_*, then ancestor when locked, else a coordinate tap. */
    private static final class ClickOutcome {
        final boolean done;
        final boolean byCoord;
        final String code;
        final String message;

        ClickOutcome(boolean done, boolean byCoord, String code, String message) {
            this.done = done;
            this.byCoord = byCoord;
            this.code = code;
            this.message = message;
        }
    }

    private ClickOutcome clickNode(AccessibilityNodeInfo node, boolean longPress) {
        return clickNode(node, longPress, true);
    }

    private ClickOutcome clickNode(AccessibilityNodeInfo node, boolean longPress, boolean allowCoord) {
        boolean done = node.performAction(longPress
                ? AccessibilityNodeInfo.ACTION_LONG_CLICK
                : AccessibilityNodeInfo.ACTION_CLICK);
        if (done) {
            return new ClickOutcome(true, false, null, null);
        }
        if (!allowCoord) {
            return new ClickOutcome(false, false, "stale_key",
                    "package-bound click could not run on accessibility node");
        }
        if (service.lockActive()) {
            done = performOnClickableAncestor(node, longPress);
            if (!done) {
                return new ClickOutcome(false, false, "locked",
                        "coordinate clicks are unavailable while input is locked");
            }
            return new ClickOutcome(true, false, null, null);
        }
        Rect bounds = new Rect();
        node.getBoundsInScreen(bounds);
        done = gestureTap(bounds.centerX(), bounds.centerY(), longPress ? 600L : 40L);
        return done
                ? new ClickOutcome(true, true, null, null)
                : new ClickOutcome(false, true, "device_error", "click failed");
    }

    private static Result clickValue(JSONObject clicked, long started) {
        JSONObject value = Json.obj();
        Json.put(value, "clicked", clicked);
        Json.put(value, "ms", System.currentTimeMillis() - started);
        return Result.ok(value);
    }

    private Result setText(JSONObject a) {
        String text = Json.optString(a, "text");
        if (text == null) {
            return Result.fail("bad_request", "text required", 400);
        }
        String key = Json.optString(a, "key");
        JSONObject expect = Json.optObj(a, "expect");
        if (expect != null && (key == null || key.isEmpty())) {
            return Result.fail("bad_request", "expect is only valid with key", 400);
        }

        AccessibilityNodeInfo root = activeRoot();
        if (root == null) {
            return Result.fail("device_error", "no active window");
        }
        AccessibilityNodeInfo node;
        String outKey;
        if (key != null && !key.isEmpty()) {
            node = UiTree.resolve(root, key);
            if (node == null) {
                return Result.fail("stale_key", "no node at key " + key, 409);
            }
            if (expect != null && !UiTree.matches(node, expect)) {
                return Result.fail("stale_key", "node " + key + " changed", 409);
            }
            outKey = key;
        } else {
            AccessibilityNodeInfo focused = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
            if (focused == null) {
                return Result.fail("not_found", "no focused editable");
            }
            node = focused;
            String found = UiTree.findKey(root, focused);
            outKey = found != null ? found : "";
        }
        if (!node.isEditable()) {
            return Result.fail("not_found", outKey + " is not editable");
        }
        // ACTION_SET_TEXT replaces the whole field; a separate clear pass only
        // adds a second TextWatcher cycle and can race custom editors.
        if (!performSetText(node, text)) {
            return Result.fail("device_error", "set text failed");
        }
        JSONObject value = Json.obj();
        Json.put(value, "key", outKey);
        Json.put(value, "text", text);
        return Result.ok(value);
    }

    /**
     * When a node rejects an action while input is locked, a clickable ancestor
     * still works through accessibility and avoids the blocked coordinate path.
     */
    private static boolean performOnClickableAncestor(AccessibilityNodeInfo node, boolean longPress) {
        AccessibilityNodeInfo parent = node.getParent();
        for (int depth = 0; parent != null && depth < 30; depth++) {
            boolean done;
            try {
                if (longPress) {
                    done = parent.isLongClickable()
                            && parent.performAction(AccessibilityNodeInfo.ACTION_LONG_CLICK);
                } else {
                    done = parent.isClickable()
                            && parent.performAction(AccessibilityNodeInfo.ACTION_CLICK);
                }
                if (done) {
                    return true;
                }
                parent = parent.getParent();
            } catch (RuntimeException e) {
                return false;
            }
        }
        return false;
    }

    private static boolean performSetText(AccessibilityNodeInfo node, String text) {
        Bundle arguments = new Bundle();
        arguments.putCharSequence(
                AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text);
        return node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, arguments);
    }

    private Result swipe(JSONObject a) {
        if (service.lockActive()) {
            return Result.fail("locked", "gestures are unavailable while input is locked");
        }
        Double x1 = Json.optDouble(a, "x1");
        Double y1 = Json.optDouble(a, "y1");
        Double x2 = Json.optDouble(a, "x2");
        Double y2 = Json.optDouble(a, "y2");
        if (x1 == null || y1 == null || x2 == null || y2 == null) {
            return Result.fail("bad_request", "x1,y1,x2,y2 required", 400);
        }
        if (!finite(x1.doubleValue()) || !finite(y1.doubleValue())
                || !finite(x2.doubleValue()) || !finite(y2.doubleValue())) {
            return Result.fail("bad_request", "coordinates must be finite", 400);
        }
        long ms = duration(a, 300L);
        Path path = new Path();
        path.moveTo(x1.floatValue(), y1.floatValue());
        path.lineTo(x2.floatValue(), y2.floatValue());
        if (!gesture(path, ms)) {
            return Result.fail("device_error", "gesture failed");
        }
        JSONObject value = Json.obj();
        Json.put(value, "ms", ms);
        return Result.ok(value);
    }

    private Result gestureOp(JSONObject a) {
        if (service.lockActive()) {
            return Result.fail("locked", "gestures are unavailable while input is locked");
        }
        JSONArray points = Json.optArr(a, "points");
        if (points == null || points.length() < 2) {
            return Result.fail("bad_request", "points needs at least two [x,y] entries", 400);
        }
        Path path = new Path();
        for (int i = 0; i < points.length(); i++) {
            JSONArray point = points.optJSONArray(i);
            if (point == null || point.length() < 2) {
                return Result.fail("bad_request", "invalid point at index " + i, 400);
            }
            Double px = numberAt(point, 0);
            Double py = numberAt(point, 1);
            if (px == null || py == null || !finite(px.doubleValue()) || !finite(py.doubleValue())) {
                return Result.fail("bad_request", "invalid point at index " + i, 400);
            }
            if (i == 0) {
                path.moveTo(px.floatValue(), py.floatValue());
            } else {
                path.lineTo(px.floatValue(), py.floatValue());
            }
        }
        long ms = duration(a, 300L);
        if (!gesture(path, ms)) {
            return Result.fail("device_error", "gesture failed");
        }
        JSONObject value = Json.obj();
        Json.put(value, "ms", ms);
        return Result.ok(value);
    }

    private Result key(JSONObject a) {
        String name = Json.optString(a, "name");
        if (name == null || name.isEmpty()) {
            return Result.fail("bad_request", "name required", 400);
        }
        if ("volumeUp".equals(name)) {
            return volume(AudioManager.ADJUST_RAISE, name);
        }
        if ("volumeDown".equals(name)) {
            return volume(AudioManager.ADJUST_LOWER, name);
        }

        int globalAction;
        if ("back".equals(name)) {
            globalAction = AccessibilityService.GLOBAL_ACTION_BACK;
        } else if ("home".equals(name)) {
            globalAction = AccessibilityService.GLOBAL_ACTION_HOME;
        } else if ("recents".equals(name)) {
            globalAction = AccessibilityService.GLOBAL_ACTION_RECENTS;
        } else if ("notifications".equals(name)) {
            globalAction = AccessibilityService.GLOBAL_ACTION_NOTIFICATIONS;
        } else if ("quickSettings".equals(name)) {
            globalAction = AccessibilityService.GLOBAL_ACTION_QUICK_SETTINGS;
        } else if ("powerDialog".equals(name)) {
            globalAction = AccessibilityService.GLOBAL_ACTION_POWER_DIALOG;
        } else if ("splitScreen".equals(name)) {
            globalAction = AccessibilityService.GLOBAL_ACTION_TOGGLE_SPLIT_SCREEN;
        } else {
            return Result.fail("bad_request", "unknown key name " + name, 400);
        }
        if (!service.performGlobalAction(globalAction)) {
            return Result.fail("device_error", "global action failed");
        }
        JSONObject value = Json.obj();
        Json.put(value, "name", name);
        return Result.ok(value);
    }

    private Result volume(int direction, String name) {
        AudioManager audio = (AudioManager) service.getSystemService(Context.AUDIO_SERVICE);
        if (audio == null) {
            return Result.fail("device_error", "no audio service");
        }
        try {
            audio.adjustStreamVolume(AudioManager.STREAM_MUSIC, direction,
                    AudioManager.FLAG_SHOW_UI);
        } catch (RuntimeException e) {
            return Result.fail("device_error", message(e));
        }
        JSONObject value = Json.obj();
        Json.put(value, "name", name);
        return Result.ok(value);
    }

    /** Launches a package, or an http(s) URI via ACTION_VIEW when {@code uri} is set. */
    private Result launch(JSONObject a) {
        String pkg = Json.optString(a, "pkg");
        String uri = Json.optString(a, "uri");
        long limit = Math.min(timeoutMs(a, DEFAULT_CMD_TIMEOUT_MS), 58000L);
        Intent intent;
        // target != null waits for that package; null waits for a non-axbridge foreground change.
        String target;
        String fireLabel;
        String before = null;
        if (uri != null && !uri.isEmpty()) {
            Uri parsed;
            try {
                parsed = Uri.parse(uri);
            } catch (RuntimeException e) {
                return Result.fail("bad_request", "invalid uri", 400);
            }
            String rawScheme = parsed.getScheme();
            if (rawScheme == null || !rawScheme.matches("[A-Za-z][A-Za-z0-9+.-]*")) {
                return Result.fail("bad_request", "invalid uri", 400);
            }
            String scheme = rawScheme.toLowerCase(Locale.ROOT);
            if (!"http".equals(scheme) && !"https".equals(scheme)) {
                return Result.fail("bad_request", "unsupported uri scheme: " + scheme, 400);
            }
            String host = parsed.getHost();
            if (host == null || host.isEmpty() || hasUnsafeHostChar(host)) {
                return Result.fail("bad_request", "invalid uri", 400);
            }
            // Schemes are case-insensitive; normalize so ACTION_VIEW sees "https", not "HTTPS".
            Uri normalized = parsed.buildUpon().scheme(scheme).build();
            intent = new Intent(Intent.ACTION_VIEW, normalized);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            if (pkg != null && !pkg.isEmpty()) {
                intent.setPackage(pkg);
                target = pkg;
                fireLabel = pkg;
            } else {
                target = null;
                fireLabel = scheme + "://" + host;
            }
            // before may be null (no active window); then any non-axbridge foreground counts.
            before = activePkg();
        } else {
            if (pkg == null || pkg.isEmpty()) {
                return Result.fail("bad_request", "pkg required", 400);
            }
            try {
                intent = service.getPackageManager().getLaunchIntentForPackage(pkg);
            } catch (RuntimeException e) {
                intent = null;
            }
            if (intent == null) {
                return Result.fail("not_found", "package not launchable");
            }
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            target = pkg;
            fireLabel = pkg;
        }
        String launchError = fireLaunch(intent, fireLabel);
        if (launchError != null) {
            return Result.fail("not_found", "cannot launch " + fireLabel + ": " + launchError);
        }

        long started = System.currentTimeMillis();
        boolean canOverlay = Settings.canDrawOverlays(service);
        boolean balHint = false;
        boolean resent = false;
        boolean homed = false;
        String lastError = null;
        while (true) {
            long elapsed = System.currentTimeMillis() - started;
            String active = target != null && pkgActive(target) ? target : null;
            if (active == null && target == null) {
                String now = activePkg();
                if (now != null && !now.equals(before) && !now.equals(service.getPackageName())) {
                    active = now;
                }
            }
            if (active != null) {
                JSONObject value = Json.obj();
                Json.put(value, "pkg", active);
                Json.put(value, "ms", elapsed);
                return Result.ok(value);
            }
            if (target != null && !canOverlay && elapsed >= 2500L) {
                balHint = true;
            }
            if (elapsed >= limit) {
                break;
            }
            if (target != null && !resent && elapsed >= 2500L) {
                resent = true;
                String error = fireLaunch(intent, fireLabel);
                if (error != null) {
                    lastError = error;
                }
            } else if (target != null && !homed && elapsed >= 5000L) {
                homed = true;
                service.performGlobalAction(AccessibilityService.GLOBAL_ACTION_HOME);
                String error = fireLaunch(intent, fireLabel);
                if (error != null) {
                    lastError = error;
                }
            }
            if (Thread.currentThread().isInterrupted()) {
                return Result.fail("timeout", "launch interrupted", 504);
            }
            try {
                Thread.sleep(Math.min(100L, Math.max(1L, limit - elapsed)));
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return Result.fail("timeout", "launch interrupted", 504);
            }
        }
        String detail = target != null ? "package did not become active" : "uri did not open";
        if (lastError != null) {
            detail = detail + " (" + lastError + ")";
        }
        if (balHint) {
            detail = detail
                    + "; grant 'Display over other apps' to axbridge (background activity launch is blocked)";
        }
        return Result.fail("timeout", detail, 504);
    }

    /** True when the host contains whitespace or control characters. */
    private static boolean hasUnsafeHostChar(String host) {
        for (int i = 0; i < host.length(); i++) {
            char c = host.charAt(i);
            if (c <= 0x20 || c == 0x7F) {
                return true;
            }
        }
        return false;
    }

    /** Starts an intent and returns the failure message, or null on success. */
    private String fireLaunch(Intent intent, String pkg) {
        try {
            service.startActivity(intent);
            return null;
        } catch (RuntimeException e) {
            String detail = message(e);
            return detail == null || detail.isEmpty() ? "startActivity failed for " + pkg : detail;
        }
    }

    /** True when pkg is the active root or owns an active/focused window. */
    private boolean pkgActive(String pkg) {
        if (pkg.equals(activePkg())) {
            return true;
        }
        List<AccessibilityWindowInfo> windows;
        try {
            windows = service.getWindows();
        } catch (RuntimeException e) {
            return false;
        }
        if (windows == null) {
            return false;
        }
        for (int i = 0; i < windows.size(); i++) {
            AccessibilityWindowInfo window = windows.get(i);
            if (window == null) {
                continue;
            }
            boolean foreground;
            try {
                foreground = window.isActive() || window.isFocused();
            } catch (RuntimeException e) {
                continue;
            }
            if (!foreground) {
                continue;
            }
            AccessibilityNodeInfo root;
            try {
                root = window.getRoot();
            } catch (RuntimeException e) {
                root = null;
            }
            if (root != null && pkg.equals(UiTree.text(root.getPackageName()))) {
                return true;
            }
        }
        return false;
    }

    private Result currentApp() {
        String pkg = activePkg();
        if (pkg == null) {
            pkg = "";
        }
        JSONObject value = Json.obj();
        Json.put(value, "pkg", pkg);
        Json.put(value, "activity", UiTree.activity(pkg, service.activityHint(pkg)));
        return Result.ok(value);
    }

    private String activePkg() {
        AccessibilityNodeInfo root = UiTree.applicationRoot(service);
        if (root != null) {
            CharSequence pkg = root.getPackageName();
            if (pkg != null && pkg.length() > 0) {
                return pkg.toString();
            }
        }
        try {
            root = service.getRootInActiveWindow();
        } catch (RuntimeException e) {
            root = null;
        }
        if (root != null) {
            CharSequence pkg = root.getPackageName();
            if (pkg != null && pkg.length() > 0 && !pkg.toString().equals(service.getPackageName())) {
                return pkg.toString();
            }
        }
        return service.lastPkg();
    }

    private Result screenshot(JSONObject a) {
        if (Build.VERSION.SDK_INT < 30) {
            return Result.fail("unsupported", "screenshot requires Android 11 or newer", 400);
        }
        double scale = 1.0;
        Double requested = Json.optDouble(a, "scale");
        if (requested != null) {
            scale = requested.doubleValue();
            if (!(scale > 0.0) || !(scale <= 1.0)) {
                return Result.fail("bad_request", "scale must be in (0,1]", 400);
            }
        }

        // Crop is expressed in raw display bitmap pixels and applied before any
        // scaling, so the scaling factor keeps the same meaning for crops.
        boolean cropPresent = a.has("crop");
        JSONObject crop = Json.optObj(a, "crop");
        if (cropPresent && crop == null) {
            return Result.fail("bad_request", "crop must be an object with integer x, y, width and height", 400);
        }
        final Integer cropX;
        final Integer cropY;
        final Integer cropWidth;
        final Integer cropHeight;
        if (crop != null) {
            cropX = Json.optInt(crop, "x");
            cropY = Json.optInt(crop, "y");
            cropWidth = Json.optInt(crop, "width");
            cropHeight = Json.optInt(crop, "height");
            if (cropX == null || cropY == null || cropWidth == null || cropHeight == null) {
                return Result.fail("bad_request", "crop needs integer x, y, width and height", 400);
            }
            if (cropX < 0 || cropY < 0 || cropWidth <= 0 || cropHeight <= 0) {
                return Result.fail("bad_request", "crop x,y must be >= 0 and width,height > 0", 400);
            }
        } else {
            cropX = null;
            cropY = null;
            cropWidth = null;
            cropHeight = null;
        }

        final CountDownLatch latch = new CountDownLatch(1);
        final Bitmap[] shot = new Bitmap[1];
        final String[] error = new String[1];
        Executor direct = new Executor() {
            @Override
            public void execute(Runnable command) {
                command.run();
            }
        };

        boolean hidBadge = service.setBadgeHiddenForScreenshot(true);
        try {
            // AccessibilityService.takeScreenshot(int, Executor, TakeScreenshotCallback)
            // is asynchronous and returns void on API 30+.
            try {
                service.takeScreenshot(Display.DEFAULT_DISPLAY, direct,
                        new AccessibilityService.TakeScreenshotCallback() {
                            @Override
                            public void onSuccess(AccessibilityService.ScreenshotResult result) {
                                HardwareBuffer buffer = null;
                                try {
                                    buffer = result.getHardwareBuffer();
                                    if (buffer == null) {
                                        error[0] = "empty screenshot";
                                        return;
                                    }
                                    Bitmap raw = Bitmap.wrapHardwareBuffer(
                                            buffer, result.getColorSpace());
                                    if (raw == null) {
                                        error[0] = "cannot read screenshot";
                                        return;
                                    }
                                    Bitmap copy = raw.copy(Bitmap.Config.ARGB_8888, false);
                                    if (copy == null) {
                                        error[0] = "cannot copy screenshot";
                                        return;
                                    }
                                    shot[0] = copy;
                                } catch (Exception e) {
                                    error[0] = message(e);
                                } finally {
                                    if (buffer != null) {
                                        try {
                                            buffer.close();
                                        } catch (Exception ignored) {
                                            // Already invalidated.
                                        }
                                    }
                                    latch.countDown();
                                }
                            }

                            @Override
                            public void onFailure(int errorCode) {
                                error[0] = "screenshot error " + errorCode;
                                latch.countDown();
                            }
                        });
            } catch (SecurityException e) {
                return Result.fail("permission", message(e));
            } catch (IllegalStateException e) {
                return Result.fail("unsupported", "screenshot unavailable: " + message(e));
            } catch (RuntimeException e) {
                return Result.fail("device_error", message(e));
            }
            try {
                if (!latch.await(10L, TimeUnit.SECONDS)) {
                    return Result.fail("timeout", "screenshot timed out", 504);
                }
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return Result.fail("device_error", "interrupted");
            }
        } finally {
            if (hidBadge) {
                service.setBadgeHiddenForScreenshot(false);
            }
        }
        Bitmap bitmap = shot[0];
        if (bitmap == null) {
            String detail = error[0] == null ? "screenshot failed" : error[0];
            return Result.fail("device_error", detail);
        }

        try {
            int rawWidth = bitmap.getWidth();
            int rawHeight = bitmap.getHeight();
            Bitmap cropped = bitmap;
            Bitmap output = bitmap;
            try {
                if (crop != null) {
                    long right = (long) cropX + (long) cropWidth;
                    long bottom = (long) cropY + (long) cropHeight;
                    if (right > rawWidth || bottom > rawHeight) {
                        return Result.fail(
                                "bad_request",
                                "crop [" + cropX + "," + cropY + " " + cropWidth + "x" + cropHeight
                                        + "] exceeds the " + rawWidth + "x" + rawHeight + " screenshot",
                                400);
                    }
                    cropped = Bitmap.createBitmap(bitmap, cropX, cropY, cropWidth, cropHeight);
                    if (cropped == null) {
                        return Result.fail("device_error", "cannot crop screenshot");
                    }
                }
                int width = cropped.getWidth();
                int height = cropped.getHeight();
                if (scale < 1.0) {
                    width = Math.max(1, (int) Math.round(width * scale));
                    height = Math.max(1, (int) Math.round(height * scale));
                }
                output = (width == cropped.getWidth() && height == cropped.getHeight())
                        ? cropped
                        : Bitmap.createScaledBitmap(cropped, width, height, true);
                ByteArrayOutputStream stream = new ByteArrayOutputStream();
                if (!output.compress(Bitmap.CompressFormat.PNG, 100, stream)) {
                    return Result.fail("device_error", "png encoding failed");
                }
                String png = Base64.encodeToString(stream.toByteArray(), Base64.NO_WRAP);
                JSONObject value = Json.obj();
                Json.put(value, "png", png);
                Json.put(value, "width", output.getWidth());
                Json.put(value, "height", output.getHeight());
                // The bitmap's own geometry, before cropping/scaling; tree.screen
                // describes the accessibility window and can differ (insets,
                // rotation timing).
                JSONObject screen = Json.obj();
                Json.put(screen, "width", rawWidth);
                Json.put(screen, "height", rawHeight);
                Json.put(value, "screen", screen);
                if (crop != null) {
                    JSONObject applied = Json.obj();
                    Json.put(applied, "x", cropX);
                    Json.put(applied, "y", cropY);
                    Json.put(applied, "width", cropWidth);
                    Json.put(applied, "height", cropHeight);
                    Json.put(value, "crop", applied);
                }
                return Result.ok(value);
            } finally {
                // PNG bytes are complete; drop crop/scale copies, then the
                // full-screen source. createBitmap/createScaledBitmap may
                // return their input bitmap unchanged, so guard identities and
                // recycle only once.
                if (output != bitmap && output != null && !output.isRecycled()) {
                    output.recycle();
                }
                if (cropped != bitmap && cropped != output && cropped != null
                        && !cropped.isRecycled()) {
                    cropped.recycle();
                }
                if (!bitmap.isRecycled()) {
                    bitmap.recycle();
                }
            }
        } catch (RuntimeException e) {
            return Result.fail("device_error", message(e));
        }
    }

    private Result clipboard(JSONObject a) {
        // Clipboard IPC can construct a Handler internally; on API 26/27 calling it
        // from an /cmd worker can throw. Run the lookup and access on the main
        // looper. Reading the clip on API 29+ without window focus may return an
        // empty string (best effort).
        final String set = Json.optString(a, "set");
        final Boolean get = Json.optBool(a, "get");
        final String[] text = new String[1];
        final String[] failureCode = new String[1];
        final String[] failureMessage = new String[1];
        final CountDownLatch latch = new CountDownLatch(1);

        Handler main = new Handler(Looper.getMainLooper());
        main.post(new Runnable() {
            @Override
            public void run() {
                try {
                    ClipboardManager manager =
                            (ClipboardManager) service.getSystemService(Context.CLIPBOARD_SERVICE);
                    if (manager == null) {
                        failureCode[0] = "unsupported";
                        failureMessage[0] = "clipboard unavailable";
                        return;
                    }
                    String result = null;
                    if (set != null) {
                        manager.setPrimaryClip(ClipData.newPlainText("axbridge", set));
                        result = set;
                    }
                    if (result == null || Boolean.TRUE.equals(get)) {
                        ClipData clip = manager.getPrimaryClip();
                        if (clip != null && clip.getItemCount() > 0) {
                            CharSequence chars = clip.getItemAt(0).coerceToText(service);
                            result = chars == null ? "" : chars.toString();
                        } else {
                            result = "";
                        }
                    }
                    text[0] = result == null ? "" : result;
                } catch (SecurityException e) {
                    failureCode[0] = "permission";
                    failureMessage[0] = "clipboard access denied";
                } catch (RuntimeException e) {
                    failureCode[0] = "unsupported";
                    failureMessage[0] = message(e);
                } finally {
                    latch.countDown();
                }
            }
        });

        try {
            if (!latch.await(5L, TimeUnit.SECONDS)) {
                return Result.fail("unsupported", "clipboard timed out");
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return Result.fail("unsupported", "clipboard interrupted");
        }
        if (failureCode[0] != null) {
            return Result.fail(failureCode[0], failureMessage[0]);
        }
        JSONObject value = Json.obj();
        Json.put(value, "text", text[0] == null ? "" : text[0]);
        return Result.ok(value);
    }

    private Result apps() {
        PackageManager manager = service.getPackageManager();
        Intent intent = new Intent(Intent.ACTION_MAIN);
        intent.addCategory(Intent.CATEGORY_LAUNCHER);
        List<ResolveInfo> resolved;
        try {
            resolved = manager.queryIntentActivities(intent, 0);
        } catch (RuntimeException e) {
            return Result.fail("device_error", message(e));
        }
        Map<String, String> byPackage = new LinkedHashMap<>();
        for (int i = 0; i < resolved.size(); i++) {
            ResolveInfo info = resolved.get(i);
            ActivityInfo activity = info == null ? null : info.activityInfo;
            if (activity == null || activity.packageName == null
                    || byPackage.containsKey(activity.packageName)) {
                continue;
            }
            CharSequence label = null;
            try {
                label = info.loadLabel(manager);
            } catch (RuntimeException ignored) {
                // Fall back to the package name.
            }
            byPackage.put(activity.packageName,
                    label == null ? activity.packageName : label.toString());
        }
        JSONArray array = Json.arr();
        for (Map.Entry<String, String> entry : byPackage.entrySet()) {
            JSONObject app = Json.obj();
            Json.put(app, "pkg", entry.getKey());
            Json.put(app, "label", entry.getValue());
            PackageInfo pi = null;
            try {
                pi = manager.getPackageInfo(entry.getKey(), 0);
            } catch (PackageManager.NameNotFoundException | RuntimeException ignored) {
                // Uninstalled or inaccessible packages simply omit version data.
            }
            if (pi != null) {
                Json.put(app, "versionName", pi.versionName != null ? pi.versionName : "");
                Json.put(app, "versionCode", Build.VERSION.SDK_INT >= 28
                        ? pi.getLongVersionCode() : (long) pi.versionCode);
            }
            Json.add(array, app);
        }
        JSONObject value = Json.obj();
        Json.put(value, "apps", array);
        return Result.ok(value);
    }

    private Result idle(JSONObject a) {
        long timeoutMs = clampMillis(a, "timeoutMs", 2000L, 1L, 58000L);
        long quietMs = clampMillis(a, "quietMs", 300L, 0L, MAX_CMD_TIMEOUT_MS);
        JSONObject settled = idleWait(timeoutMs, quietMs, null);
        if (settled == null) {
            return Result.fail("timeout", "idle interrupted", 504);
        }
        return Result.ok(settled);
    }

    /** Shared idle sample loop; null means the thread was interrupted. */
    private JSONObject idleWait(long timeoutMs, long quietMs, Integer windowId) {
        long started = System.currentTimeMillis();
        long deadline = started + timeoutMs;
        long gap = Math.max(quietMs, MIN_IDLE_GAP_MS);
        String lastHash = "";
        try {
            for (;;) {
                // Wait until accessibility has been quiet for quietMs, or the
                // deadline; the event timestamp is cheaper than hashing.
                for (;;) {
                    long now = System.currentTimeMillis();
                    long quietAt = service.lastAccessibilityEventMs() + quietMs;
                    if (now >= quietAt || now >= deadline) {
                        break;
                    }
                    Thread.sleep(Math.min(quietAt, deadline) - now);
                }
                String first = screenHash(windowId);
                lastHash = first;
                long now = System.currentTimeMillis();
                if (now >= deadline) {
                    return idleValue(false, lastHash, now - started);
                }
                // Two hashes separated by (at least) quietMs: equal values are
                // only stable if no event arrived during that gap either.
                Thread.sleep(Math.min(deadline, now + gap) - now);
                String second = screenHash(windowId);
                lastHash = second;
                now = System.currentTimeMillis();
                long sinceEvent = now - service.lastAccessibilityEventMs();
                if (now < deadline && first.equals(second) && sinceEvent >= quietMs) {
                    return idleValue(true, second, now - started);
                }
                if (now >= deadline) {
                    return idleValue(false, lastHash, now - started);
                }
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return null;
        }
    }

    private String screenHash(Integer windowId) {
        AccessibilityNodeInfo root = windowRoot(windowId);
        return root == null ? "" : UiTree.hash(root, DisplayState.read(service));
    }

    private static JSONObject idleValue(boolean stable, String hash, long waitedMs) {
        JSONObject value = Json.obj();
        Json.put(value, "stable", stable);
        Json.put(value, "hash", hash == null ? "" : hash);
        Json.put(value, "waitedMs", waitedMs);
        return value;
    }

    private Result act(JSONObject a) {
        long startMs = SystemClock.uptimeMillis();
        long started = System.currentTimeMillis();
        String idem = Json.optString(a, "idempotencyKey");
        if (idem != null && !idem.isEmpty()) {
            JSONObject cached;
            synchronized (idempotent) {
                cached = idempotent.get(idem);
            }
            if (cached != null) {
                try {
                    JSONObject copy = new JSONObject(cached.toString());
                    Json.put(copy, "deduped", true);
                    return Result.ok(copy);
                } catch (Exception ignored) {
                    // Malformed cache entry cannot happen; act again instead.
                }
            }
        }

        String key = Json.optString(a, "key");
        String sid = Json.optString(a, "sid");
        boolean hasKey = key != null && !key.isEmpty();
        boolean hasSid = sid != null && !sid.isEmpty();
        if (hasKey == hasSid) {
            return Result.fail("bad_request", "act needs exactly one of key or sid", 400);
        }
        String action = Json.optString(a, "action");
        if (action == null || action.isEmpty()) {
            return Result.fail("bad_request", "action required", 400);
        }
        if (hasSid && Json.optObj(a, "expect") != null) {
            return Result.fail("bad_request", "expect is only valid with key", 400);
        }
        Integer windowId = Json.optInt(a, "windowId");
        if (a.has("windowId") && windowId == null) {
            return Result.fail("bad_request", "windowId must be an integer", 400);
        }

        AccessibilityNodeInfo root = windowId == null
                ? activeRoot() : UiTree.rootForWindow(service, windowId.intValue());
        if (root == null) {
            return Result.fail("device_error", "no active window");
        }
        AccessibilityNodeInfo node;
        String outKey;
        String outSid;
        if (hasKey) {
            node = UiTree.resolve(root, key);
            if (node == null) {
                return Result.fail("stale_key", "no node at key " + key, 409);
            }
            JSONObject expect = Json.optObj(a, "expect");
            if (expect != null && !UiTree.matches(node, expect)) {
                return Result.fail("stale_key", "node " + key + " changed", 409);
            }
            outKey = key;
            outSid = UiTree.sidOf(node);
        } else {
            node = UiTree.findBySid(root, sid);
            if (node == null) {
                return Result.fail("not_found", "no node with sid " + sid);
            }
            String found = UiTree.findKey(root, node);
            outKey = found == null ? "" : found;
            outSid = sid;
        }

        Rect bounds = new Rect();
        node.getBoundsInScreen(bounds);
        String actedText = UiTree.textOf(node);
        boolean byCoord = false;
        String failure = null;
        String failureCode = "device_error";

        if ("click".equals(action) || "longClick".equals(action)) {
            boolean longPress = "longClick".equals(action);
            ClickOutcome outcome = clickNode(node, longPress);
            if (!outcome.done) {
                failure = outcome.message;
                failureCode = outcome.code;
            } else {
                byCoord = outcome.byCoord;
            }
        } else if ("scroll".equals(action)) {
            AccessibilityNodeInfo scrollNode = node.isScrollable()
                    ? node : UiTree.scrollableAncestor(root, node);
            if (scrollNode == null) {
                scrollNode = UiTree.firstScrollable(root);
            }
            if (scrollNode == null) {
                failure = "no scrollable node";
                failureCode = "not_found";
            } else {
                String direction = Json.optString(a, "direction");
                if (direction == null || direction.isEmpty()) {
                    direction = "forward";
                }
                AccessibilityNodeInfo.AccessibilityAction scrollAction = null;
                if ("forward".equals(direction)) {
                    scrollAction = AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_FORWARD;
                } else if ("backward".equals(direction)) {
                    scrollAction = AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_BACKWARD;
                } else if ("left".equals(direction)) {
                    if (Build.VERSION.SDK_INT >= 23) {
                        scrollAction = AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_LEFT;
                    } else {
                        failure = "unsupported_action";
                    }
                } else if ("right".equals(direction)) {
                    if (Build.VERSION.SDK_INT >= 23) {
                        scrollAction = AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_RIGHT;
                    } else {
                        failure = "unsupported_action";
                    }
                } else {
                    failure = "unknown direction " + direction;
                    failureCode = "bad_request";
                }
                if (scrollAction != null && !scrollNode.performAction(scrollAction.getId())) {
                    failure = "scroll failed";
                }
            }
        } else if ("setText".equals(action)) {
            String text = Json.optString(a, "text");
            if (text == null) {
                return Result.fail("bad_request", "text required", 400);
            }
            if (!node.isEditable()) {
                failure = "not editable";
                failureCode = "not_found";
            } else {
                // ACTION_SET_TEXT replaces the whole field; clearing first is redundant.
                if (!performSetText(node, text)) {
                    failure = "set text failed";
                }
            }
        } else if ("check".equals(action)) {
            if (!node.isCheckable()) {
                failure = "not checkable";
            } else {
                Boolean requested = Json.optBool(a, "checked");
                boolean desired = requested == null || requested.booleanValue();
                if (node.isChecked() != desired) {
                    if (!node.performAction(AccessibilityNodeInfo.ACTION_CLICK)) {
                        failure = "check_failed";
                    } else if (!awaitChecked(outSid, outKey, desired, 1000L, windowId)) {
                        failure = "check_failed";
                    }
                }
            }
        } else if ("imeEnter".equals(action)) {
            if (Build.VERSION.SDK_INT < 30) {
                failure = "unsupported_action";
            } else {
                AccessibilityNodeInfo.AccessibilityAction imeAction =
                        AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER;
                if (!supportsAction(node, imeAction.getId())) {
                    failure = "unsupported_action";
                } else if (!node.performAction(imeAction.getId())) {
                    failure = "unsupported_action";
                }
            }
        } else if ("paste".equals(action)) {
            if (!node.performAction(AccessibilityNodeInfo.ACTION_PASTE)) {
                failure = "unsupported_action";
            }
        } else if ("copy".equals(action)) {
            if (!node.performAction(AccessibilityNodeInfo.ACTION_COPY)) {
                failure = "unsupported_action";
            }
        } else if ("cut".equals(action)) {
            if (!node.performAction(AccessibilityNodeInfo.ACTION_CUT)) {
                failure = "unsupported_action";
            }
        } else if ("focus".equals(action)) {
            if (!node.performAction(AccessibilityNodeInfo.ACTION_FOCUS)) {
                failure = "unsupported_action";
            }
        } else {
            return Result.fail("bad_request", "unknown action " + action, 400);
        }

        if (failure != null) {
            return Result.fail(failureCode, failure);
        }

        JSONObject verify = Json.optObj(a, "verify");
        boolean verified = verify == null || verifyConditions(verify, windowId);

        JSONObject settle = Json.optObj(a, "settle");
        JSONObject settled = null;
        if (settle != null) {
            long settleTimeout = clampMillis(settle, "timeoutMs", 700L, 0L, 10000L);
            long elapsed = SystemClock.uptimeMillis() - startMs;
            settleTimeout = Math.max(0L, Math.min(settleTimeout, 55000L - elapsed));
            settled = idleWait(
                    settleTimeout,
                    clampMillis(settle, "quietMs", 120L, 0L, 5000L),
                    windowId);
            if (settled == null) {
                return Result.fail("timeout", "settle interrupted", 504);
            }
        }

        JSONObject acted = Json.obj();
        Json.put(acted, "key", outKey);
        Json.put(acted, "sid", outSid);
        Json.put(acted, "action", action);
        Json.put(acted, "text", actedText);
        Json.put(acted, "bounds", UiTree.boundsArray(bounds));
        Json.put(acted, "byCoord", byCoord);

        JSONObject value = Json.obj();
        Json.put(value, "acted", acted);
        Json.put(value, "verified", verified);
        if (settled != null) {
            Json.put(value, "settled", settled);
        }
        Json.put(value, "observed", observed());
        Json.put(value, "ms", System.currentTimeMillis() - started);

        if (idem != null && !idem.isEmpty()) {
            synchronized (idempotent) {
                idempotent.put(idem, value);
            }
        }
        return Result.ok(value);
    }

    private Result scrollUntil(JSONObject a) {
        String text = Json.optString(a, "text");
        String textContains = Json.optString(a, "textContains");
        String desc = Json.optString(a, "desc");
        String descContains = Json.optString(a, "descContains");
        String id = Json.optString(a, "id");
        if (!nonEmpty(text) && !nonEmpty(textContains) && !nonEmpty(desc)
                && !nonEmpty(descContains) && !nonEmpty(id)) {
            return Result.fail("bad_request", "scrollUntil needs at least one match condition", 400);
        }
        String direction = Json.optString(a, "direction");
        if (direction == null || direction.isEmpty()) {
            direction = "forward";
        }
        if (!"forward".equals(direction) && !"backward".equals(direction)
                && !"left".equals(direction) && !"right".equals(direction)) {
            return Result.fail("bad_request", "unknown direction " + direction, 400);
        }
        int maxScrolls = 5;
        Integer requested = Json.optInt(a, "maxScrolls");
        if (a.has("maxScrolls") && requested == null) {
            return Result.fail("bad_request", "maxScrolls must be an integer", 400);
        }
        if (requested != null) {
            maxScrolls = requested.intValue();
            if (maxScrolls < 1) {
                maxScrolls = 1;
            }
            if (maxScrolls > 25) {
                maxScrolls = 25;
            }
        }
        Integer windowId = Json.optInt(a, "windowId");
        if (a.has("windowId") && windowId == null) {
            return Result.fail("bad_request", "windowId must be an integer", 400);
        }
        String key = Json.optString(a, "key");
        String sid = Json.optString(a, "sid");
        boolean explicitContainer = nonEmpty(key) || nonEmpty(sid);
        boolean vertical = !"left".equals(direction) && !"right".equals(direction);
        int scrolls = 0;
        AccessibilityNodeInfo root = windowRoot(windowId);
        if (root == null) {
            return Result.fail("device_error", "no active window");
        }
        AccessibilityNodeInfo explicitNode = null;
        AccessibilityNodeInfo targetContainer = null;
        if (explicitContainer) {
            explicitNode = nonEmpty(sid) ? UiTree.findBySid(root, sid) : UiTree.resolve(root, key);
            if (explicitNode == null) {
                return Result.fail("stale_key", "target node no longer exists", 409);
            }
            targetContainer = scrollContainer(root, explicitNode, vertical);
        }
        for (;;) {
            AccessibilityNodeInfo match = UiTree.findFirstMatch(root, text, textContains, desc,
                    descContains, id);
            if (match != null) {
                JSONObject node = UiTree.summarizeNode(root, match, DisplayState.read(service));
                return Result.ok(scrollUntilValue(true, scrolls, node));
            }
            if (scrolls >= maxScrolls) {
                break;
            }
            AccessibilityNodeInfo.AccessibilityAction action = scrollAction(direction);
            if (action == null) {
                break;
            }
            AccessibilityNodeInfo container = explicitContainer
                    ? targetContainer
                    : scrollContainer(root, null, vertical);
            if (container == null || !performScroll(container, action)) {
                // A recycled container is expected once the first scroll shifts
                // the bounds: refresh the tree and re-resolve it exactly once.
                AccessibilityNodeInfo freshRoot = windowRoot(windowId);
                if (freshRoot == null) {
                    return Result.fail("device_error", "no active window");
                }
                root = freshRoot;
                AccessibilityNodeInfo refreshed = explicitContainer
                        ? (nonEmpty(sid) ? UiTree.findBySid(root, sid) : UiTree.resolve(root, key))
                        : null;
                if (explicitContainer && refreshed == null) {
                    return Result.fail("stale_key", "target node no longer exists", 409);
                }
                AccessibilityNodeInfo retry = scrollContainer(root, refreshed, vertical);
                if (retry == null || !performScroll(retry, action)) {
                    break;
                }
                if (explicitContainer) {
                    targetContainer = retry;
                }
            }
            scrolls++;
            // Let layout settle before the next match check, then re-read the
            // tree so findFirstMatch always runs against post-scroll bounds.
            if (idleWait(350L, 80L, windowId) == null) {
                return Result.fail("timeout", "scrollUntil interrupted", 504);
            }
            root = windowRoot(windowId);
            if (root == null) {
                return Result.fail("device_error", "no active window");
            }
        }
        return Result.ok(scrollUntilValue(false, scrolls, null));
    }

    private static boolean performScroll(AccessibilityNodeInfo node,
                                         AccessibilityNodeInfo.AccessibilityAction action) {
        try {
            return node.performAction(action.getId());
        } catch (RuntimeException e) {
            return false;
        }
    }

    private static boolean nonEmpty(String value) {
        return value != null && !value.isEmpty();
    }

    private static AccessibilityNodeInfo scrollContainer(AccessibilityNodeInfo root,
                                                         AccessibilityNodeInfo node,
                                                         boolean vertical) {
        if (node != null) {
            AccessibilityNodeInfo scrollable = node.isScrollable()
                    ? node : UiTree.scrollableAncestor(root, node);
            if (scrollable != null) {
                return scrollable;
            }
        }
        return UiTree.firstScrollable(root, vertical);
    }

    private static AccessibilityNodeInfo.AccessibilityAction scrollAction(String direction) {
        if ("forward".equals(direction)) {
            return AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_FORWARD;
        }
        if ("backward".equals(direction)) {
            return AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_BACKWARD;
        }
        if ("left".equals(direction) && Build.VERSION.SDK_INT >= 23) {
            return AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_LEFT;
        }
        if ("right".equals(direction) && Build.VERSION.SDK_INT >= 23) {
            return AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_RIGHT;
        }
        return null;
    }

    private JSONObject scrollUntilValue(boolean found, int scrolls, JSONObject node) {
        JSONObject value = Json.obj();
        Json.put(value, "found", found);
        Json.put(value, "scrolls", scrolls);
        if (node != null) {
            Json.put(value, "node", node);
        }
        Json.put(value, "observed", observed());
        return value;
    }

    private Result windows() {
        List<AccessibilityWindowInfo> list;
        try {
            list = service.getWindows();
        } catch (RuntimeException e) {
            list = null;
        }
        JSONArray windows = Json.arr();
        int activeId = -1;
        if (list != null) {
            for (int i = 0; i < list.size(); i++) {
                AccessibilityWindowInfo window = list.get(i);
                if (window == null) {
                    continue;
                }
                JSONObject out = Json.obj();
                int id = window.getId();
                int type = window.getType();
                boolean active = false;
                boolean focused = false;
                try {
                    active = window.isActive();
                    focused = window.isFocused();
                } catch (RuntimeException ignored) {
                    // Treat an unreadable window as inactive.
                }
                if (active && activeId < 0) {
                    activeId = id;
                }
                AccessibilityNodeInfo root = null;
                try {
                    root = window.getRoot();
                } catch (RuntimeException ignored) {
                    root = null;
                }
                String pkg = root == null ? "" : UiTree.text(root.getPackageName());
                String title;
                try {
                    CharSequence raw = window.getTitle();
                    title = raw == null ? "" : raw.toString();
                } catch (RuntimeException e) {
                    title = "";
                }
                Rect bounds = new Rect();
                try {
                    window.getBoundsInScreen(bounds);
                } catch (RuntimeException ignored) {
                    bounds.set(0, 0, 0, 0);
                }
                Json.put(out, "id", id);
                Json.put(out, "type", type);
                Json.put(out, "typeName", windowTypeName(type));
                Json.put(out, "active", active);
                Json.put(out, "focused", focused);
                Json.put(out, "pkg", pkg);
                Json.put(out, "title", title);
                Json.put(out, "bounds", UiTree.boundsArray(bounds));
                Json.add(windows, out);
            }
        }
        JSONObject value = Json.obj();
        Json.put(value, "activeId", activeId);
        Json.put(value, "windows", windows);
        return Result.ok(value);
    }

    private Result batch(JSONObject a) {
        long started = System.currentTimeMillis();
        long budget = clampMillis(a, "timeoutMs", 15000L, 1L, 55000L);
        boolean continueOnError = Boolean.TRUE.equals(Json.optBool(a, "continueOnError"));
        JSONArray steps = a.optJSONArray("steps");
        if (steps == null || steps.length() < 1 || steps.length() > 50) {
            return Result.fail("bad_request", "steps must contain 1..50 entries", 400);
        }
        long deadline = started + budget;
        JSONArray results = Json.arr();
        boolean allOk = true;
        boolean timedOut = false;
        for (int i = 0; i < steps.length(); i++) {
            long now = System.currentTimeMillis();
            if (now >= deadline) {
                timedOut = true;
                allOk = false;
                break;
            }
            JSONObject step = steps.optJSONObject(i);
            String stepOp = step == null ? null : Json.optString(step, "op");
            JSONObject stepArgs = step == null ? null : step.optJSONObject("args");
            if (stepArgs == null) {
                stepArgs = Json.obj();
            }
            long stepStarted = System.currentTimeMillis();
            Result stepResult;
            if (stepOp == null || stepOp.isEmpty()) {
                stepResult = Result.fail("bad_request", "step op required", 400);
            } else if ("batch".equals(stepOp)) {
                stepResult = Result.fail("bad_request", "nested batch is not allowed", 400);
            } else if (!isBatchStepOp(stepOp) && !isBatchAlias(stepOp)) {
                stepResult = Result.fail("bad_request", "unknown step op " + stepOp, 400);
            } else if (isBatchAlias(stepOp)) {
                String argError = batchAliasArgError(stepOp, stepArgs);
                stepResult = argError == null
                        ? execute("act", batchAliasArgs(stepOp, stepArgs))
                        : Result.fail("bad_request", argError, 400);
            } else {
                stepResult = execute(stepOp, stepArgs);
            }
            JSONObject out = Json.obj();
            Json.put(out, "op", stepOp == null ? "" : stepOp);
            Json.put(out, "ok", stepResult.ok);
            Json.put(out, "ms", System.currentTimeMillis() - stepStarted);
            if (stepResult.value != null) {
                Json.put(out, "result", stepResult.value);
            }
            if (stepResult.code != null) {
                Json.put(out, "code", stepResult.code);
            }
            if (stepResult.error != null) {
                Json.put(out, "error", stepResult.error);
            }
            Json.add(results, out);
            if (!stepResult.ok) {
                allOk = false;
                if (!continueOnError) {
                    break;
                }
            }
        }
        JSONObject value = Json.obj();
        Json.put(value, "results", results);
        Json.put(value, "ok", allOk);
        Json.put(value, "ms", System.currentTimeMillis() - started);
        if (timedOut) {
            Json.put(value, "timedOut", true);
        }
        return Result.ok(value);
    }

    private static boolean isBatchStepOp(String op) {
        return "act".equals(op) || "idle".equals(op) || "swipe".equals(op)
                || "key".equals(op) || "tree".equals(op);
    }

    /** Batch convenience ops that execute through `act` without duplicating logic. */
    private static boolean isBatchAlias(String op) {
        return "click".equals(op) || "longClick".equals(op) || "setText".equals(op)
                || "focus".equals(op) || "scroll".equals(op) || "check".equals(op)
                || "uncheck".equals(op) || "imeEnter".equals(op) || "paste".equals(op)
                || "copy".equals(op) || "cut".equals(op);
    }

    /** Rejects alias args that the mapped act call would otherwise ignore. */
    private static String batchAliasArgError(String op, JSONObject args) {
        java.util.Iterator<String> keys = args.keys();
        while (keys.hasNext()) {
            String name = keys.next();
            if ("windowId".equals(name) && Json.optInt(args, name) == null) {
                return "step op " + op + " windowId must be an integer";
            }
            if (!batchAliasArgAllowed(op, name)) {
                return "step op " + op + " does not accept arg " + name;
            }
        }
        return null;
    }

    private static boolean batchAliasArgAllowed(String op, String name) {
        if ("windowId".equals(name)) {
            return true;
        }
        if ("click".equals(op) || "longClick".equals(op)) {
            return "key".equals(name) || "sid".equals(name) || "expect".equals(name)
                    || "verify".equals(name) || "idempotencyKey".equals(name);
        }
        if ("setText".equals(op)) {
            return "key".equals(name) || "sid".equals(name) || "expect".equals(name)
                    || "verify".equals(name) || "idempotencyKey".equals(name)
                    || "text".equals(name) || "clear".equals(name);
        }
        if ("scroll".equals(op)) {
            return "key".equals(name) || "sid".equals(name) || "expect".equals(name)
                    || "verify".equals(name) || "idempotencyKey".equals(name)
                    || "direction".equals(name);
        }
        return "key".equals(name) || "sid".equals(name) || "expect".equals(name)
                || "verify".equals(name) || "idempotencyKey".equals(name);
    }

    /** Builds the equivalent `act` args for a batch alias step. */
    private static JSONObject batchAliasArgs(String op, JSONObject args) {
        JSONObject act = Json.obj();
        String key = Json.optString(args, "key");
        if (key != null) {
            Json.put(act, "key", key);
        }
        String sid = Json.optString(args, "sid");
        if (sid != null) {
            Json.put(act, "sid", sid);
        }
        JSONObject expect = Json.optObj(args, "expect");
        if (expect != null) {
            Json.put(act, "expect", expect);
        }
        String text = Json.optString(args, "text");
        if (text != null) {
            Json.put(act, "text", text);
        }
        Boolean clear = Json.optBool(args, "clear");
        if (clear != null) {
            Json.put(act, "clear", clear.booleanValue());
        }
        String direction = Json.optString(args, "direction");
        if (direction != null) {
            Json.put(act, "direction", direction);
        }
        JSONObject verify = Json.optObj(args, "verify");
        if (verify != null) {
            Json.put(act, "verify", verify);
        }
        String idem = Json.optString(args, "idempotencyKey");
        if (idem != null) {
            Json.put(act, "idempotencyKey", idem);
        }
        Integer windowId = Json.optInt(args, "windowId");
        if (windowId != null) {
            Json.put(act, "windowId", windowId.intValue());
        }
        String action;
        if ("longClick".equals(op)) {
            action = "longClick";
        } else if ("uncheck".equals(op)) {
            action = "check";
            Json.put(act, "checked", false);
        } else if ("check".equals(op)) {
            action = "check";
        } else {
            action = op;
        }
        Json.put(act, "action", action);
        return act;
    }

    private static String windowTypeName(int type) {
        switch (type) {
            case AccessibilityWindowInfo.TYPE_APPLICATION:
                return "application";
            case AccessibilityWindowInfo.TYPE_INPUT_METHOD:
                return "inputMethod";
            case AccessibilityWindowInfo.TYPE_SYSTEM:
                return "system";
            case AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY:
                return "accessibilityOverlay";
            case AccessibilityWindowInfo.TYPE_SPLIT_SCREEN_DIVIDER:
                return "splitScreenDivider";
            default:
                return "unknown";
        }
    }

    private AccessibilityNodeInfo activeRoot() {
        return UiTree.activeRoot(service);
    }

    private AccessibilityNodeInfo windowRoot(Integer windowId) {
        return windowId == null ? activeRoot() : UiTree.rootForWindow(service, windowId.intValue());
    }

    private JSONObject observed() {
        AccessibilityNodeInfo root = activeRoot();
        String pkg = root == null ? service.lastPkg() : UiTree.text(root.getPackageName());
        if (pkg == null || pkg.isEmpty()) {
            pkg = service.lastPkg();
        }
        if (pkg == null) {
            pkg = "";
        }
        JSONObject out = Json.obj();
        Json.put(out, "pkg", pkg);
        Json.put(out, "activity", UiTree.activity(pkg, service.activityHint(pkg)));
        Json.put(out, "hash", root == null ? "" : UiTree.hash(root, DisplayState.read(service)));
        return out;
    }

    private boolean awaitChecked(String sid, String key, boolean desired, long limitMs,
                                 Integer windowId) {
        long deadline = System.currentTimeMillis() + limitMs;
        for (;;) {
            AccessibilityNodeInfo root = windowId == null
                    ? activeRoot() : UiTree.rootForWindow(service, windowId.intValue());
            AccessibilityNodeInfo node = sid != null && !sid.isEmpty()
                    ? UiTree.findBySid(root, sid)
                    : UiTree.resolve(root, key);
            if (node != null && node.isChecked() == desired) {
                return true;
            }
            long now = System.currentTimeMillis();
            if (now >= deadline) {
                return false;
            }
            try {
                Thread.sleep(Math.min(50L, Math.max(1L, deadline - now)));
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return false;
            }
        }
    }

    private static boolean supportsAction(AccessibilityNodeInfo node, int actionId) {
        List<AccessibilityNodeInfo.AccessibilityAction> list;
        try {
            list = node.getActionList();
        } catch (RuntimeException e) {
            return false;
        }
        if (list == null) {
            return false;
        }
        for (int i = 0; i < list.size(); i++) {
            AccessibilityNodeInfo.AccessibilityAction action = list.get(i);
            if (action != null && action.getId() == actionId) {
                return true;
            }
        }
        return false;
    }

    private boolean verifyConditions(JSONObject verify, Integer windowId) {
        long timeoutMs = clampMillis(verify, "timeoutMs", 3000L, 0L, 55000L);
        long deadline = System.currentTimeMillis() + timeoutMs;
        String goneKey = Json.optString(verify, "goneKey");
        String goneGid = Json.optString(verify, "goneGid");
        String appearText = Json.optString(verify, "appearText");
        String changedFromHash = Json.optString(verify, "changedFromHash");
        String pkg = Json.optString(verify, "pkg");
        for (;;) {
            if (verifySatisfied(goneKey, goneGid, appearText, changedFromHash, pkg, windowId)) {
                return true;
            }
            long now = System.currentTimeMillis();
            if (now >= deadline) {
                return false;
            }
            try {
                Thread.sleep(Math.min(120L, Math.max(1L, deadline - now)));
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return false;
            }
        }
    }

    private boolean verifySatisfied(String goneKey, String goneGid, String appearText,
                                    String changedFromHash, String pkg, Integer windowId) {
        AccessibilityNodeInfo root = windowId == null
                ? activeRoot() : UiTree.rootForWindow(service, windowId.intValue());
        if (goneKey != null && !goneKey.isEmpty()) {
            if (root != null && UiTree.resolve(root, goneKey) != null) {
                return false;
            }
        }
        if (goneGid != null && !goneGid.isEmpty()) {
            if (root != null && UiTree.containsGid(root, goneGid)) {
                return false;
            }
        }
        if (changedFromHash != null && !changedFromHash.isEmpty()) {
            AccessibilityNodeInfo active = activeRoot();
            if (active == null) {
                return false;
            }
            String hash = UiTree.hash(active, DisplayState.read(service));
            if (hash.equals(changedFromHash)) {
                return false;
            }
        }
        if (appearText != null && !appearText.isEmpty()) {
            if (root == null || !UiTree.containsText(root, appearText)) {
                return false;
            }
        }
        if (pkg != null && !pkg.isEmpty()) {
            String active = root == null ? service.lastPkg() : UiTree.text(root.getPackageName());
            if (active == null || active.isEmpty()) {
                active = service.lastPkg();
            }
            if (!pkg.equals(active)) {
                return false;
            }
        }
        return true;
    }

    private static long clampMillis(JSONObject a, String name, long fallback, long min, long max) {
        Double value = Json.optDouble(a, name);
        long ms = value == null ? fallback : Math.round(value.doubleValue());
        if (ms < min) {
            ms = min;
        }
        if (ms > max) {
            ms = max;
        }
        return ms;
    }

    private boolean gestureTap(float x, float y, long duration) {
        Path path = new Path();
        path.moveTo(x, y);
        // A moveTo-only path is a zero-length stroke that some OEM stacks reject;
        // one pixel of travel over the same duration is still a tap.
        path.lineTo(x + 1f, y);
        return gesture(path, duration);
    }

    private boolean gesture(Path path, long durationMs) {
        long duration = Math.max(1L, Math.min(durationMs, 60000L));
        GestureDescription.Builder builder = new GestureDescription.Builder();
        builder.addStroke(new GestureDescription.StrokeDescription(path, 0L, duration));
        final CountDownLatch latch = new CountDownLatch(1);
        final boolean[] completed = new boolean[1];
        try {
            boolean dispatched = service.dispatchGesture(
                    builder.build(),
                    new AccessibilityService.GestureResultCallback() {
                        @Override
                        public void onCompleted(GestureDescription description) {
                            completed[0] = true;
                            latch.countDown();
                        }

                        @Override
                        public void onCancelled(GestureDescription description) {
                            completed[0] = false;
                            latch.countDown();
                        }
                    },
                    null);
            if (!dispatched) {
                return false;
            }
        } catch (RuntimeException e) {
            return false;
        }
        try {
            latch.await(duration + 5000L, TimeUnit.MILLISECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return false;
        }
        return completed[0];
    }

    private static long duration(JSONObject a, long fallback) {
        Double value = Json.optDouble(a, "ms");
        long ms = value == null ? fallback : Math.round(value.doubleValue());
        if (ms < 1L) {
            ms = 1L;
        }
        if (ms > MAX_CMD_TIMEOUT_MS) {
            ms = MAX_CMD_TIMEOUT_MS;
        }
        return ms;
    }

    private static long timeoutMs(JSONObject a, long fallback) {
        Double value = Json.optDouble(a, "timeoutMs");
        long ms = value == null ? fallback : Math.round(value.doubleValue());
        if (ms < 1L) {
            ms = 1L;
        }
        if (ms > MAX_CMD_TIMEOUT_MS) {
            ms = MAX_CMD_TIMEOUT_MS;
        }
        return ms;
    }

    private static Double numberAt(JSONArray array, int index) {
        Object value = array.opt(index);
        return value instanceof Number ? Double.valueOf(((Number) value).doubleValue()) : null;
    }

    private static boolean finite(double value) {
        return !Double.isNaN(value) && !Double.isInfinite(value);
    }

    private static String message(Exception e) {
        String message = e.getMessage();
        return message == null || message.isEmpty() ? e.getClass().getSimpleName() : message;
    }
}
