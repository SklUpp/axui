package dev.axui.bridge;

import android.accessibilityservice.AccessibilityService;
import android.content.Context;
import android.graphics.Rect;
import android.hardware.display.DisplayManager;
import android.util.DisplayMetrics;
import android.view.Display;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.List;

/** Dumps the platform accessibility tree into the wire format of src/types.ts. */
final class UiTree {
    /** Keys must stay re-resolvable, so traversal never uses pruned child indexes. */
    private static final int MAX_DEPTH = 200;
    private static final int MAX_NODES = 20000;

    private UiTree() {
    }

    /**
     * Returns a TreeInfo object or null when there is no readable window.
     * maxDepth < 0 means unlimited; visibleOnly prunes invisible subtrees.
     */
    static JSONObject dump(AccessibilityService service, int maxDepth, boolean visibleOnly,
                           String hintPkg, String hintCls) {
        AccessibilityNodeInfo root = activeRoot(service);
        if (root == null) {
            return null;
        }
        String pkg = text(root.getPackageName());
        if (pkg.isEmpty()) {
            pkg = hintPkg == null ? "" : hintPkg;
        }
        String cls = hintCls == null ? "" : hintCls;
        if (hintPkg == null || !hintPkg.equals(pkg)) {
            cls = "";
        }

        JSONObject tree = Json.obj();
        Json.put(tree, "pkg", pkg);
        Json.put(tree, "activity", activity(pkg, cls));

        int width = 0;
        int height = 0;
        try {
            DisplayMetrics metrics = service.getResources().getDisplayMetrics();
            width = metrics.widthPixels;
            height = metrics.heightPixels;
        } catch (RuntimeException ignored) {
            // Keep zeroes when metrics are unavailable.
        }
        JSONObject screen = Json.obj();
        Json.put(screen, "width", width);
        Json.put(screen, "height", height);
        Json.put(tree, "screen", screen);
        Json.put(tree, "rotation", rotation(service));
        Json.put(tree, "ts", System.currentTimeMillis());

        int limit = maxDepth < 0 ? Integer.MAX_VALUE : maxDepth;
        JSONObject rootJson = node(root, "0", 0, 0, limit, visibleOnly, new int[]{MAX_NODES}, true);
        if (rootJson == null) {
            rootJson = Json.obj();
        }
        Json.put(tree, "root", rootJson);
        return tree;
    }

    static AccessibilityNodeInfo activeRoot(AccessibilityService service) {
        AccessibilityNodeInfo root = null;
        try {
            root = service.getRootInActiveWindow();
        } catch (RuntimeException ignored) {
            root = null;
        }
        if (root != null) {
            return root;
        }
        try {
            List<AccessibilityWindowInfo> windows = service.getWindows();
            if (windows != null) {
                AccessibilityWindowInfo best = null;
                for (int i = 0; i < windows.size(); i++) {
                    AccessibilityWindowInfo window = windows.get(i);
                    if (window == null) {
                        continue;
                    }
                    if (window.isActive()) {
                        best = window;
                        break;
                    }
                    if (best == null && window.getType() == AccessibilityWindowInfo.TYPE_APPLICATION) {
                        best = window;
                    }
                }
                if (best != null) {
                    AccessibilityNodeInfo candidate = best.getRoot();
                    if (candidate != null) {
                        return candidate;
                    }
                }
                for (int i = 0; i < windows.size(); i++) {
                    AccessibilityWindowInfo window = windows.get(i);
                    if (window == null) {
                        continue;
                    }
                    AccessibilityNodeInfo candidate = window.getRoot();
                    if (candidate != null) {
                        return candidate;
                    }
                }
            }
        } catch (RuntimeException ignored) {
            // No windows reachable.
        }
        return null;
    }

    private static JSONObject node(AccessibilityNodeInfo n, String key, int idx, int depth,
                                   int maxDepth, boolean visibleOnly, int[] budget, boolean force) {
        boolean visible = n.isVisibleToUser();
        if (visibleOnly && !visible && !force) {
            return null;
        }
        if (budget[0] <= 0) {
            return null;
        }
        budget[0]--;

        JSONObject out = Json.obj();
        Json.put(out, "key", key);
        Json.put(out, "idx", idx);
        Json.put(out, "depth", depth);
        Json.put(out, "cls", text(n.getClassName()));
        Json.put(out, "id", text(n.getViewIdResourceName()));
        Json.put(out, "text", text(n.getText()));
        Json.put(out, "desc", text(n.getContentDescription()));
        Json.put(out, "pkg", text(n.getPackageName()));
        Rect bounds = new Rect();
        n.getBoundsInScreen(bounds);
        Json.put(out, "bounds", boundsArray(bounds));
        Json.put(out, "clickable", n.isClickable());
        Json.put(out, "longClickable", n.isLongClickable());
        Json.put(out, "scrollable", n.isScrollable());
        Json.put(out, "editable", n.isEditable());
        Json.put(out, "checkable", n.isCheckable());
        Json.put(out, "checked", n.isChecked());
        Json.put(out, "selected", n.isSelected());
        Json.put(out, "enabled", n.isEnabled());
        Json.put(out, "visible", visible);

        JSONArray children = Json.arr();
        if (depth < maxDepth && depth < MAX_DEPTH) {
            int count = n.getChildCount();
            for (int i = 0; i < count; i++) {
                AccessibilityNodeInfo child;
                try {
                    child = n.getChild(i);
                } catch (RuntimeException e) {
                    child = null;
                }
                if (child == null) {
                    continue;
                }
                JSONObject childJson = node(child, key + "." + i, i, depth + 1, maxDepth,
                        visibleOnly, budget, false);
                if (childJson != null) {
                    Json.add(children, childJson);
                }
            }
        }
        Json.put(out, "children", children);
        return out;
    }

    /** Resolves a dot-joined idx path against a fresh tree; null when absent. */
    static AccessibilityNodeInfo resolve(AccessibilityNodeInfo root, String key) {
        if (root == null || key == null) {
            return null;
        }
        String[] parts = key.split("\\.");
        if (parts.length == 0 || !"0".equals(parts[0])) {
            return null;
        }
        AccessibilityNodeInfo current = root;
        for (int i = 1; i < parts.length; i++) {
            int index;
            try {
                index = Integer.parseInt(parts[i]);
            } catch (NumberFormatException e) {
                return null;
            }
            if (index < 0) {
                return null;
            }
            AccessibilityNodeInfo next;
            try {
                next = current.getChild(index);
            } catch (RuntimeException e) {
                return null;
            }
            if (next == null) {
                return null;
            }
            current = next;
        }
        return current;
    }

    /** Finds the key path for a node instance, or null. */
    static String findKey(AccessibilityNodeInfo root, AccessibilityNodeInfo target) {
        if (root == null || target == null) {
            return null;
        }
        return findKey(root, "0", 0, target, new int[]{MAX_NODES});
    }

    private static String findKey(AccessibilityNodeInfo node, String key, int depth,
                                  AccessibilityNodeInfo target, int[] budget) {
        if (budget[0] <= 0) {
            return null;
        }
        budget[0]--;
        if (node == target || node.equals(target)) {
            return key;
        }
        if (depth >= MAX_DEPTH) {
            return null;
        }
        int count = node.getChildCount();
        for (int i = 0; i < count; i++) {
            AccessibilityNodeInfo child;
            try {
                child = node.getChild(i);
            } catch (RuntimeException e) {
                child = null;
            }
            if (child == null) {
                continue;
            }
            String found = findKey(child, key + "." + i, depth + 1, target, budget);
            if (found != null) {
                return found;
            }
        }
        return null;
    }

    /** FNV-1a over the visible text of the active window (bounded traversal). */
    static String visibleTextHash(AccessibilityNodeInfo root) {
        if (root == null) {
            return "";
        }
        StringBuilder builder = new StringBuilder();
        collectText(root, builder, new int[]{600});
        int hash = 0x811c9dc5;
        for (int i = 0; i < builder.length(); i++) {
            hash ^= builder.charAt(i);
            hash *= 0x01000193;
        }
        String hex = Integer.toHexString(hash);
        while (hex.length() < 8) {
            hex = "0" + hex;
        }
        return hex;
    }

    private static void collectText(AccessibilityNodeInfo node, StringBuilder builder, int[] budget) {
        if (budget[0] <= 0) {
            return;
        }
        budget[0]--;
        try {
            if (node.isVisibleToUser()) {
                CharSequence text = node.getText();
                if (text != null) {
                    builder.append(text).append('\u0001');
                }
                CharSequence desc = node.getContentDescription();
                if (desc != null) {
                    builder.append(desc).append('\u0001');
                }
            }
            int count = node.getChildCount();
            for (int i = 0; i < count; i++) {
                AccessibilityNodeInfo child = node.getChild(i);
                if (child != null) {
                    collectText(child, builder, budget);
                }
            }
        } catch (RuntimeException ignored) {
            // A window vanished mid-walk; hash whatever was collected.
        }
    }

    /** Verifies the staleness guard sent with a keyed action. */
    static boolean matches(AccessibilityNodeInfo node, JSONObject expect) {
        if (expect == null) {
            return true;
        }
        String text = Json.optString(expect, "text");
        if (text != null && !text.equals(text(node.getText()))) {
            return false;
        }
        String id = Json.optString(expect, "id");
        if (id != null && !id.equals(text(node.getViewIdResourceName()))) {
            return false;
        }
        String cls = Json.optString(expect, "cls");
        if (cls != null && !cls.equals(text(node.getClassName()))) {
            return false;
        }
        JSONArray expected = Json.optArr(expect, "bounds");
        if (expected != null) {
            if (expected.length() != 4) {
                return false;
            }
            Rect actual = new Rect();
            node.getBoundsInScreen(actual);
            if (numberAt(expected, 0) != actual.left
                    || numberAt(expected, 1) != actual.top
                    || numberAt(expected, 2) != actual.right
                    || numberAt(expected, 3) != actual.bottom) {
                return false;
            }
        }
        return true;
    }

    private static int numberAt(JSONArray array, int index) {
        Object value = array.opt(index);
        return value instanceof Number ? ((Number) value).intValue() : Integer.MIN_VALUE;
    }

    static JSONArray boundsArray(Rect rect) {
        return boundsArray(rect.left, rect.top, rect.right, rect.bottom);
    }

    static JSONArray boundsArray(int left, int top, int right, int bottom) {
        JSONArray array = Json.arr();
        Json.add(array, left);
        Json.add(array, top);
        Json.add(array, right);
        Json.add(array, bottom);
        return array;
    }

    static String text(CharSequence value) {
        return value == null ? "" : value.toString();
    }

    static String textOf(AccessibilityNodeInfo node) {
        return text(node.getText());
    }

    /** Formats "pkg/.Class" when the class belongs to pkg, else pkg. */
    static String activity(String pkg, String cls) {
        if (pkg == null) {
            pkg = "";
        }
        if (cls == null) {
            cls = "";
        }
        if (cls.isEmpty() || cls.equals(pkg)) {
            return pkg;
        }
        if (cls.startsWith(".")) {
            return pkg + "/" + cls;
        }
        if (!pkg.isEmpty() && cls.startsWith(pkg + ".")) {
            return pkg + "/." + cls.substring(pkg.length() + 1);
        }
        if (pkg.isEmpty()) {
            return cls;
        }
        return pkg + "/" + cls;
    }

    private static int rotation(AccessibilityService service) {
        try {
            DisplayManager manager =
                    (DisplayManager) service.getSystemService(Context.DISPLAY_SERVICE);
            if (manager != null) {
                Display display = manager.getDisplay(Display.DEFAULT_DISPLAY);
                if (display != null) {
                    return display.getRotation();
                }
            }
        } catch (RuntimeException ignored) {
            // Fall back to 0 below.
        }
        return 0;
    }
}
