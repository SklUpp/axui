package dev.axui.bridge;

import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.GestureDescription;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ActivityInfo;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.graphics.Bitmap;
import android.graphics.Path;
import android.graphics.Rect;
import android.hardware.HardwareBuffer;
import android.media.AudioManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.view.Display;
import android.view.accessibility.AccessibilityNodeInfo;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executor;
import java.util.concurrent.TimeUnit;

/** Executes the protocol ops against the accessibility service. */
final class Actions {
    static final String[] OPS = {
            "ping", "tree", "click", "setText", "swipe", "gesture", "key",
            "launch", "currentApp", "screenshot", "clipboard", "apps"
    };

    private static final long DEFAULT_CMD_TIMEOUT_MS = 10000L;
    private static final long MAX_CMD_TIMEOUT_MS = 60000L;

    private final AxService service;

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
        return Result.fail("bad_request", "unknown op " + op, 400);
    }

    JSONObject tree(int maxDepth, boolean visibleOnly) {
        return UiTree.dump(service, maxDepth, visibleOnly,
                service.lastPkg(), service.lastEventClass());
    }

    private Result ping() {
        JSONObject value = Json.obj();
        Json.put(value, "ready", true);
        Json.put(value, "sdk", Build.VERSION.SDK_INT);
        Json.put(value, "model", Build.MODEL == null ? "" : Build.MODEL);
        Json.put(value, "version", AxService.VERSION);
        return Result.ok(value);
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
        JSONObject tree = tree(depth, visibleOnly);
        if (tree == null) {
            return Result.fail("device_error", "no active window");
        }
        return Result.ok(tree);
    }

    private Result click(JSONObject a) {
        long started = System.currentTimeMillis();
        Double x = Json.optDouble(a, "x");
        Double y = Json.optDouble(a, "y");
        boolean longPress = Boolean.TRUE.equals(Json.optBool(a, "long"));

        if (x != null && y != null) {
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
        AccessibilityNodeInfo root = service.getRootInActiveWindow();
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

        boolean byCoord = false;
        boolean done;
        if (longPress) {
            done = node.performAction(AccessibilityNodeInfo.ACTION_LONG_CLICK);
            if (!done) {
                done = gestureTap(bounds.centerX(), bounds.centerY(), 600L);
                byCoord = true;
            }
        } else {
            done = node.performAction(AccessibilityNodeInfo.ACTION_CLICK);
            if (!done) {
                done = gestureTap(bounds.centerX(), bounds.centerY(), 40L);
                byCoord = true;
            }
        }
        if (!done) {
            return Result.fail("device_error", "click failed");
        }
        JSONObject clicked = Json.obj();
        Json.put(clicked, "key", key);
        Json.put(clicked, "text", UiTree.textOf(node));
        Json.put(clicked, "bounds", UiTree.boundsArray(bounds));
        Json.put(clicked, "byCoord", byCoord);
        return clickValue(clicked, started);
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
        boolean clear = Boolean.TRUE.equals(Json.optBool(a, "clear"));
        String key = Json.optString(a, "key");

        AccessibilityNodeInfo root = service.getRootInActiveWindow();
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
        if (clear) {
            performSetText(node, "");
        }
        if (!performSetText(node, text)) {
            return Result.fail("device_error", "set text failed");
        }
        JSONObject value = Json.obj();
        Json.put(value, "key", outKey);
        Json.put(value, "text", text);
        return Result.ok(value);
    }

    private static boolean performSetText(AccessibilityNodeInfo node, String text) {
        Bundle arguments = new Bundle();
        arguments.putCharSequence(
                AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text);
        return node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, arguments);
    }

    private Result swipe(JSONObject a) {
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

    private Result launch(JSONObject a) {
        String pkg = Json.optString(a, "pkg");
        if (pkg == null || pkg.isEmpty()) {
            return Result.fail("bad_request", "pkg required", 400);
        }
        long limit = timeoutMs(a, DEFAULT_CMD_TIMEOUT_MS);
        Intent intent;
        try {
            intent = service.getPackageManager().getLaunchIntentForPackage(pkg);
        } catch (RuntimeException e) {
            intent = null;
        }
        if (intent == null) {
            return Result.fail("not_found", "package not launchable");
        }
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            service.startActivity(intent);
        } catch (RuntimeException e) {
            return Result.fail("not_found", "cannot launch " + pkg);
        }

        long started = System.currentTimeMillis();
        while (System.currentTimeMillis() - started < limit) {
            if (pkg.equals(activePkg())) {
                JSONObject value = Json.obj();
                Json.put(value, "pkg", pkg);
                Json.put(value, "ms", System.currentTimeMillis() - started);
                return Result.ok(value);
            }
            if (Thread.currentThread().isInterrupted()) {
                return Result.fail("timeout", "launch interrupted", 504);
            }
            try {
                Thread.sleep(100L);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return Result.fail("timeout", "launch interrupted", 504);
            }
        }
        return Result.fail("timeout", "package did not become active", 504);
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
        AccessibilityNodeInfo root;
        try {
            root = service.getRootInActiveWindow();
        } catch (RuntimeException e) {
            root = null;
        }
        if (root != null) {
            CharSequence pkg = root.getPackageName();
            if (pkg != null && pkg.length() > 0) {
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

        final CountDownLatch latch = new CountDownLatch(1);
        final Bitmap[] shot = new Bitmap[1];
        final String[] error = new String[1];
        Executor direct = new Executor() {
            @Override
            public void execute(Runnable command) {
                command.run();
            }
        };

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
        Bitmap bitmap = shot[0];
        if (bitmap == null) {
            String detail = error[0] == null ? "screenshot failed" : error[0];
            return Result.fail("device_error", detail);
        }

        try {
            int width = bitmap.getWidth();
            int height = bitmap.getHeight();
            if (scale < 1.0) {
                width = Math.max(1, (int) Math.round(width * scale));
                height = Math.max(1, (int) Math.round(height * scale));
            }
            Bitmap output = (width == bitmap.getWidth() && height == bitmap.getHeight())
                    ? bitmap
                    : Bitmap.createScaledBitmap(bitmap, width, height, true);
            ByteArrayOutputStream stream = new ByteArrayOutputStream();
            if (!output.compress(Bitmap.CompressFormat.PNG, 100, stream)) {
                return Result.fail("device_error", "png encoding failed");
            }
            String png = Base64.encodeToString(stream.toByteArray(), Base64.NO_WRAP);
            JSONObject value = Json.obj();
            Json.put(value, "png", png);
            Json.put(value, "width", output.getWidth());
            Json.put(value, "height", output.getHeight());
            return Result.ok(value);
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
            Json.add(array, app);
        }
        JSONObject value = Json.obj();
        Json.put(value, "apps", array);
        return Result.ok(value);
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
