package dev.axui.bridge;

import android.accessibilityservice.AccessibilityService;
import android.graphics.Rect;
import android.os.Build;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;

import org.json.JSONArray;
import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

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
                           boolean interactiveOnly, boolean includeActions,
                           String hintPkg, String hintCls) {
        return dump(service, maxDepth, visibleOnly, interactiveOnly, includeActions,
                hintPkg, hintCls, null, null);
    }

    /**
     * knownHash reuses a hash already computed from the same root, so a display
     * pass does not walk the Android tree a second time for it. Null computes it.
     */
    static JSONObject dump(AccessibilityService service, int maxDepth, boolean visibleOnly,
                           boolean interactiveOnly, boolean includeActions,
                           String hintPkg, String hintCls, String knownHash) {
        return dump(service, maxDepth, visibleOnly, interactiveOnly, includeActions,
                hintPkg, hintCls, knownHash, null);
    }

    /**
     * windowId restricts the dump to that accessibility window's root; absent or
     * unknown ids fall back to the active root. Windows are never merged.
     */
    static JSONObject dump(AccessibilityService service, int maxDepth, boolean visibleOnly,
                           boolean interactiveOnly, boolean includeActions,
                           String hintPkg, String hintCls, String knownHash, Integer windowId) {
        AccessibilityNodeInfo root = windowId == null
                ? activeRoot(service) : rootForWindow(service, windowId.intValue());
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

        DisplayState display = DisplayState.read(service);
        JSONObject screen = Json.obj();
        Json.put(screen, "width", display.width);
        Json.put(screen, "height", display.height);
        Json.put(tree, "screen", screen);
        Json.put(tree, "rotation", display.rotation);
        Json.put(tree, "density", display.density);
        Json.put(tree, "ts", System.currentTimeMillis());

        int limit = maxDepth < 0 ? Integer.MAX_VALUE : maxDepth;
        JSONObject rootJson = node(root, "0", 0, 0, limit, visibleOnly, includeActions,
                new int[]{MAX_NODES}, true, "", 0, 1);
        if (rootJson == null) {
            rootJson = Json.obj();
        }
        if (interactiveOnly) {
            JSONObject filtered = filterInteractive(rootJson, true);
            if (filtered != null) {
                rootJson = filtered;
            }
        }
        Json.put(tree, "root", rootJson);
        Json.put(tree, "hash", knownHash != null ? knownHash : hash(root, display));
        return tree;
    }

    /**
     * Display view of an unpruned, action-free dump. Applies depth, visibleOnly
     * and interactiveOnly in memory instead of a second Android traversal.
     * Returns null when the source hit MAX_NODES: the display pass has its own
     * node budget, so a truncated source cannot be pruned to the same node set.
     * Mutates and returns the given tree (its root is replaced).
     */
    static JSONObject prune(JSONObject tree, int maxDepth, boolean visibleOnly,
                            boolean interactiveOnly) {
        JSONObject root = tree.optJSONObject("root");
        if (root == null || countNodes(root) >= MAX_NODES) {
            return null;
        }
        pruneNode(root, maxDepth, visibleOnly);
        if (interactiveOnly) {
            JSONObject filtered = filterInteractive(root, true);
            if (filtered != null) {
                root = filtered;
            }
        }
        Json.put(tree, "root", root);
        return tree;
    }

    private static int countNodes(JSONObject node) {
        int count = 1;
        JSONArray children = node.optJSONArray("children");
        if (children != null) {
            for (int i = 0; i < children.length(); i++) {
                JSONObject child = children.optJSONObject(i);
                if (child != null) {
                    count += countNodes(child);
                    if (count >= MAX_NODES) {
                        return count;
                    }
                }
            }
        }
        return count;
    }

    /** Mirrors node(): the root is forced, descendants follow visibleOnly. */
    private static void pruneNode(JSONObject node, int maxDepth, boolean visibleOnly) {
        int depth = node.optInt("depth", 0);
        JSONArray kept = Json.arr();
        JSONArray children = node.optJSONArray("children");
        if (children != null && depth < MAX_DEPTH && (maxDepth < 0 || depth < maxDepth)) {
            for (int i = 0; i < children.length(); i++) {
                JSONObject child = children.optJSONObject(i);
                if (child == null) {
                    continue;
                }
                if (visibleOnly && !child.optBoolean("visible")) {
                    continue;
                }
                pruneNode(child, maxDepth, visibleOnly);
                Json.add(kept, child);
            }
        }
        Json.put(node, "children", kept);
    }

    /**
     * Keeps interactive nodes plus the ancestor chain. The root is always kept so
     * callers still get pkg/screen context even when nothing is interactive.
     */
    private static JSONObject filterInteractive(JSONObject node, boolean keepSelf) {
        JSONArray kept = Json.arr();
        JSONArray children = node.optJSONArray("children");
        if (children != null) {
            for (int i = 0; i < children.length(); i++) {
                JSONObject child = children.optJSONObject(i);
                if (child == null) {
                    continue;
                }
                JSONObject filtered = filterInteractive(child, false);
                if (filtered != null) {
                    Json.add(kept, filtered);
                }
            }
        }
        boolean interactive = node.optBoolean("clickable")
                || node.optBoolean("longClickable")
                || node.optBoolean("scrollable")
                || node.optBoolean("editable");
        if (!keepSelf && !interactive && kept.length() == 0) {
            return null;
        }
        Json.put(node, "children", kept);
        return node;
    }

    static AccessibilityNodeInfo activeRoot(AccessibilityService service) {
        String ownPkg = ownPackage(service);
        List<AccessibilityWindowInfo> windows = null;
        try {
            windows = service.getWindows();
        } catch (RuntimeException ignored) {
            windows = null;
        }
        AccessibilityNodeInfo root = null;
        try {
            root = service.getRootInActiveWindow();
        } catch (RuntimeException ignored) {
            root = null;
        }
        // Prefer the active root unless it is an overlay window. A transient
        // system-UI window can be active while the app is focused; the bridge's
        // own HUD/lock overlay must never become the dump target.
        if (root != null && !isExcludedRoot(root, windows, ownPkg)) {
            return root;
        }
        try {
            if (windows != null) {
                AccessibilityNodeInfo best = null;
                int bestRank = 0;
                for (int i = 0; i < windows.size(); i++) {
                    AccessibilityWindowInfo window = windows.get(i);
                    if (window == null || isAccessibilityOverlay(window)) {
                        continue;
                    }
                    AccessibilityNodeInfo candidate = window.getRoot();
                    if (candidate == null) {
                        continue;
                    }
                    // The bridge's own overlay windows are excluded; its normal
                    // application window is a valid target (self-inspection).
                    boolean own = !isForeignRoot(candidate, ownPkg);
                    if (own && window.getType() != AccessibilityWindowInfo.TYPE_APPLICATION) {
                        continue;
                    }
                    int rank;
                    if (window.getType() == AccessibilityWindowInfo.TYPE_APPLICATION) {
                        rank = window.isActive() ? 5 : window.isFocused() ? 4 : 3;
                    } else {
                        rank = window.isActive() ? 2 : 1;
                    }
                    if (rank > bestRank) {
                        best = candidate;
                        bestRank = rank;
                    }
                }
                if (best != null) {
                    return best;
                }
            }
        } catch (RuntimeException ignored) {
            // No windows reachable.
        }
        return null;
    }

    /** The requested window's own root, or the active root when the id is absent or unreadable. */
    static AccessibilityNodeInfo rootForWindow(AccessibilityService service, int windowId) {
        List<AccessibilityWindowInfo> windows = null;
        try {
            windows = service.getWindows();
        } catch (RuntimeException ignored) {
            windows = null;
        }
        if (windows != null) {
            for (int i = 0; i < windows.size(); i++) {
                AccessibilityWindowInfo window = windows.get(i);
                if (window == null) {
                    continue;
                }
                int id;
                try {
                    id = window.getId();
                } catch (RuntimeException ignored) {
                    continue;
                }
                if (id != windowId) {
                    continue;
                }
                try {
                    AccessibilityNodeInfo root = window.getRoot();
                    if (root != null) {
                        return root;
                    }
                } catch (RuntimeException ignored) {
                    // Fall through to the active root.
                }
                break;
            }
        }
        return activeRoot(service);
    }

    /** The bridge package owns lock/HUD windows that must never become the dump. */
    private static String ownPackage(AccessibilityService service) {
        String pkg = service.getPackageName();
        return pkg == null ? "" : pkg;
    }

    private static boolean isForeignRoot(AccessibilityNodeInfo root, String ownPkg) {
        return root != null && (ownPkg.isEmpty() || !ownPkg.equals(text(root.getPackageName())));
    }

    private static AccessibilityWindowInfo windowOf(AccessibilityNodeInfo root,
                                                List<AccessibilityWindowInfo> windows) {
        if (root == null || windows == null) {
            return null;
        }
        int id;
        try {
            id = root.getWindowId();
        } catch (RuntimeException ignored) {
            return null;
        }
        for (int i = 0; i < windows.size(); i++) {
            AccessibilityWindowInfo window = windows.get(i);
            if (window != null && window.getId() == id) {
                return window;
            }
        }
        return null;
    }

    /** Third-party accessibility overlays must not become the dump root either. */
    private static boolean isAccessibilityOverlayRoot(AccessibilityNodeInfo root,
                                                      List<AccessibilityWindowInfo> windows) {
        AccessibilityWindowInfo window = windowOf(root, windows);
        return window != null && isAccessibilityOverlay(window);
    }

    /**
     * Overlays must not become the dump root. Any window owned by the bridge
     * that is not its normal TYPE_APPLICATION window is an overlay (HUD, lock)
     * and is skipped; so are third-party accessibility overlays. Its normal
     * application window stays eligible for self-inspection.
     */
    private static boolean isExcludedRoot(AccessibilityNodeInfo root,
                                          List<AccessibilityWindowInfo> windows,
                                          String ownPkg) {
        AccessibilityWindowInfo window;
        try {
            window = root.getWindow();
        } catch (RuntimeException ignored) {
            window = null;
        }
        if (window == null) {
            return isAccessibilityOverlayRoot(root, windows);
        }
        int type;
        try {
            type = window.getType();
        } catch (RuntimeException ignored) {
            return isAccessibilityOverlayRoot(root, windows);
        }
        if (!isForeignRoot(root, ownPkg)) {
            return type != AccessibilityWindowInfo.TYPE_APPLICATION;
        }
        return type == AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY;
    }

    private static boolean isAccessibilityOverlay(AccessibilityWindowInfo window) {
        return window.getType() == AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY;
    }

    /**
     * Root of an application window, preferring the active one. System windows
     * (notification shade, IME, permission dialogs) can own the active root; the
     * "current app" must not become com.android.systemui because of them.
     */
    static AccessibilityNodeInfo applicationRoot(AccessibilityService service) {
        String ownPkg = ownPackage(service);
        try {
            List<AccessibilityWindowInfo> windows = service.getWindows();
            if (windows != null) {
                AccessibilityNodeInfo focused = null;
                AccessibilityNodeInfo any = null;
                for (int i = 0; i < windows.size(); i++) {
                    AccessibilityWindowInfo window = windows.get(i);
                    if (window == null || window.getType() != AccessibilityWindowInfo.TYPE_APPLICATION) {
                        continue;
                    }
                    AccessibilityNodeInfo root = window.getRoot();
                    if (!isForeignRoot(root, ownPkg)) {
                        continue;
                    }
                    if (window.isActive()) {
                        return root;
                    }
                    if (focused == null && window.isFocused()) {
                        focused = root;
                    }
                    if (any == null) {
                        any = root;
                    }
                }
                if (focused != null) {
                    return focused;
                }
                if (any != null) {
                    return any;
                }
            }
        } catch (RuntimeException ignored) {
            // Fall back to the active root below.
        }
        return null;
    }

    private static JSONObject node(AccessibilityNodeInfo n, String key, int idx, int depth,
                                   int maxDepth, boolean visibleOnly, boolean includeActions,
                                   int[] budget, boolean force, String parentPath,
                                   int ordinal, int sameSigSiblings) {
        boolean visible = n.isVisibleToUser();
        if (visibleOnly && !visible && !force) {
            return null;
        }
        if (budget[0] <= 0) {
            return null;
        }
        budget[0]--;

        String cls = text(n.getClassName());
        String viewId = text(n.getViewIdResourceName());
        String textValue = text(n.getText());
        String desc = text(n.getContentDescription());
        String pkg = text(n.getPackageName());
        Rect bounds = new Rect();
        n.getBoundsInScreen(bounds);

        String gidPath = gidPathFor(gidSignature(cls, viewId), parentPath, ordinal,
                sameSigSiblings);
        String gid = sha1(gidPath, 12);

        JSONObject out = Json.obj();
        Json.put(out, "key", key);
        Json.put(out, "idx", idx);
        Json.put(out, "depth", depth);
        Json.put(out, "sid", sid(pkg, cls, viewId, textValue, desc, bounds));
        Json.put(out, "gid", gid);
        Json.put(out, "cls", cls);
        Json.put(out, "id", viewId);
        Json.put(out, "text", textValue);
        Json.put(out, "desc", desc);
        Json.put(out, "pkg", pkg);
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
        Json.put(out, "focused", n.isFocused());
        if (includeActions) {
            Json.put(out, "actions", actionNames(n));
        }

        JSONArray children = Json.arr();
        if (budget[0] > 0 && depth < maxDepth && depth < MAX_DEPTH) {
            int count = n.getChildCount();
            if (count == 1) {
                AccessibilityNodeInfo child;
                try {
                    child = n.getChild(0);
                } catch (RuntimeException e) {
                    child = null;
                }
                if (child != null) {
                    JSONObject childJson = node(child, key + ".0", 0, depth + 1, maxDepth,
                            visibleOnly, includeActions, budget, false, gidPath, 0, 1);
                    if (childJson != null) {
                        Json.add(children, childJson);
                    }
                }
            } else if (count > 1) {
                List<AccessibilityNodeInfo> childNodes = new ArrayList<AccessibilityNodeInfo>(count);
                List<Integer> childIndexes = new ArrayList<Integer>(count);
                List<String> childSignatures = new ArrayList<String>(count);
                Map<String, Integer> totals = new HashMap<String, Integer>();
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
                    String childSignature = gidSignatureOf(child);
                    childNodes.add(child);
                    childIndexes.add(Integer.valueOf(i));
                    childSignatures.add(childSignature);
                    Integer seen = totals.get(childSignature);
                    totals.put(childSignature, seen == null ? 1 : seen.intValue() + 1);
                }
                Map<String, Integer> used = new HashMap<String, Integer>();
                for (int j = 0; j < childNodes.size(); j++) {
                    String childSignature = childSignatures.get(j);
                    Integer seen = used.get(childSignature);
                    int childOrdinal = seen == null ? 0 : seen.intValue();
                    used.put(childSignature, childOrdinal + 1);
                    Integer total = totals.get(childSignature);
                    int index = childIndexes.get(j).intValue();
                    JSONObject childJson = node(childNodes.get(j), key + "." + index, index,
                            depth + 1, maxDepth, visibleOnly, includeActions, budget, false,
                            gidPath, childOrdinal, total == null ? 1 : total.intValue());
                    if (childJson != null) {
                        Json.add(children, childJson);
                    }
                }
            }
        }
        Json.put(out, "children", children);
        return out;
    }

    private static JSONArray actionNames(AccessibilityNodeInfo n) {
        JSONArray actions = Json.arr();
        List<AccessibilityNodeInfo.AccessibilityAction> list;
        try {
            list = n.getActionList();
        } catch (RuntimeException e) {
            return actions;
        }
        if (list == null) {
            return actions;
        }
        for (int i = 0; i < list.size(); i++) {
            String name = actionName(list.get(i));
            if (name != null) {
                Json.add(actions, name);
            }
        }
        return actions;
    }

    private static String actionName(AccessibilityNodeInfo.AccessibilityAction action) {
        if (action == null) {
            return null;
        }
        int id = action.getId();
        switch (id) {
            case AccessibilityNodeInfo.ACTION_CLICK:
                return "click";
            case AccessibilityNodeInfo.ACTION_LONG_CLICK:
                return "longClick";
            case AccessibilityNodeInfo.ACTION_SCROLL_FORWARD:
                return "scrollForward";
            case AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD:
                return "scrollBackward";
            case AccessibilityNodeInfo.ACTION_SET_TEXT:
                return "setText";
            case AccessibilityNodeInfo.ACTION_SELECT:
                return "select";
            case AccessibilityNodeInfo.ACTION_COPY:
                return "copy";
            case AccessibilityNodeInfo.ACTION_CUT:
                return "cut";
            case AccessibilityNodeInfo.ACTION_PASTE:
                return "paste";
            case AccessibilityNodeInfo.ACTION_FOCUS:
                return "focus";
            case AccessibilityNodeInfo.ACTION_EXPAND:
                return "expand";
            case AccessibilityNodeInfo.ACTION_COLLAPSE:
                return "collapse";
            default:
                break;
        }
        if (Build.VERSION.SDK_INT >= 23) {
            if (id == AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_LEFT.getId()) {
                return "scrollLeft";
            }
            if (id == AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_RIGHT.getId()) {
                return "scrollRight";
            }
        }
        if (Build.VERSION.SDK_INT >= 30
                && id == AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.getId()) {
            return "imeEnter";
        }
        return null;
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

    /**
     * True when any node in the tree carries this structural id. Walks the same
     * gidPath/sha1 math as node() so the check needs no JSON dump. The visible
     * pass finds on-screen nodes without spending budget on invisible subtrees;
     * the full pass still sees invisible nodes when the visible tree is large.
     */
    static boolean containsGid(AccessibilityNodeInfo root, String targetGid) {
        if (root == null || targetGid == null || targetGid.isEmpty()) {
            return false;
        }
        return locateGid(root, null, targetGid, "", 0, 1, 0, new int[]{MAX_NODES},
                true, true) != null
                || locateGid(root, null, targetGid, "", 0, 1, 0, new int[]{MAX_NODES},
                false, true) != null;
    }

    /** Structural id of a node instance, or "" when it is not in this tree. */
    static String gidOf(AccessibilityNodeInfo root, AccessibilityNodeInfo target) {
        if (root == null || target == null) {
            return "";
        }
        String gid = locateGid(root, target, null, "", 0, 1, 0, new int[]{MAX_NODES},
                false, true);
        return gid == null ? "" : gid;
    }

    /**
     * Returns the matched gid when the node equals {@code target}, or when the
     * node's gid equals {@code targetGid}; null otherwise. Child ordinals mirror
     * node() exactly so ids stay stable across a dump and this walk. visibleOnly
     * skips invisible subtrees before charging the node budget, matching dump().
     */
    private static String locateGid(AccessibilityNodeInfo node, AccessibilityNodeInfo target,
                                    String targetGid, String parentPath, int ordinal,
                                    int sameSigSiblings, int depth, int[] budget,
                                    boolean visibleOnly, boolean force) {
        if (visibleOnly && !force && !node.isVisibleToUser()) {
            return null;
        }
        if (budget[0] <= 0) {
            return null;
        }
        budget[0]--;
        String path = gidPathFor(gidSignatureOf(node), parentPath, ordinal, sameSigSiblings);
        String gid = sha1(path, 12);
        if (target != null ? (node == target || node.equals(target)) : targetGid.equals(gid)) {
            return gid;
        }
        if (depth >= MAX_DEPTH) {
            return null;
        }
        int count = node.getChildCount();
        if (count == 1) {
            AccessibilityNodeInfo child;
            try {
                child = node.getChild(0);
            } catch (RuntimeException e) {
                child = null;
            }
            if (child != null) {
                return locateGid(child, target, targetGid, path, 0, 1, depth + 1, budget,
                        visibleOnly, false);
            }
        } else if (count > 1) {
            List<AccessibilityNodeInfo> childNodes =
                    new ArrayList<AccessibilityNodeInfo>(count);
            List<String> childSignatures = new ArrayList<String>(count);
            Map<String, Integer> totals = new HashMap<String, Integer>();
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
                String childSignature = gidSignatureOf(child);
                childNodes.add(child);
                childSignatures.add(childSignature);
                Integer seen = totals.get(childSignature);
                totals.put(childSignature, seen == null ? 1 : seen.intValue() + 1);
            }
            Map<String, Integer> used = new HashMap<String, Integer>();
            for (int j = 0; j < childNodes.size(); j++) {
                String childSignature = childSignatures.get(j);
                Integer seen = used.get(childSignature);
                int childOrdinal = seen == null ? 0 : seen.intValue();
                used.put(childSignature, childOrdinal + 1);
                Integer total = totals.get(childSignature);
                String found = locateGid(childNodes.get(j), target, targetGid, path,
                        childOrdinal, total == null ? 1 : total.intValue(), depth + 1, budget,
                        visibleOnly, false);
                if (found != null) {
                    return found;
                }
            }
        }
        return null;
    }

    /**
     * First node (pre-order) matching every non-empty condition, or null.
     * Empty strings mean "no constraint".
     */
    static AccessibilityNodeInfo findFirstMatch(AccessibilityNodeInfo root, String text,
                                                String textContains, String desc,
                                                String descContains, String id) {
        if (root == null) {
            return null;
        }
        return findFirstMatch(root, text, textContains, desc, descContains, id, 0,
                new int[]{MAX_NODES});
    }

    private static AccessibilityNodeInfo findFirstMatch(AccessibilityNodeInfo node, String text,
                                                        String textContains, String desc,
                                                        String descContains, String id,
                                                        int depth, int[] budget) {
        if (budget[0] <= 0) {
            return null;
        }
        budget[0]--;
        if (node.isVisibleToUser()
                && matchesConditions(node, text, textContains, desc, descContains, id)) {
            return node;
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
            AccessibilityNodeInfo found = findFirstMatch(child, text, textContains, desc,
                    descContains, id, depth + 1, budget);
            if (found != null) {
                return found;
            }
        }
        return null;
    }

    private static boolean matchesConditions(AccessibilityNodeInfo node, String matchText,
                                             String matchTextContains, String matchDesc,
                                             String matchDescContains, String matchId) {
        String nodeText = text(node.getText());
        String nodeDesc = text(node.getContentDescription());
        if (matchText != null && !matchText.isEmpty() && !matchText.equals(nodeText)) {
            return false;
        }
        if (matchTextContains != null && !matchTextContains.isEmpty()
                && !nodeText.contains(matchTextContains)) {
            return false;
        }
        if (matchDesc != null && !matchDesc.isEmpty() && !matchDesc.equals(nodeDesc)) {
            return false;
        }
        if (matchDescContains != null && !matchDescContains.isEmpty()
                && !nodeDesc.contains(matchDescContains)) {
            return false;
        }
        if (matchId != null && !matchId.isEmpty()
                && !matchId.equals(text(node.getViewIdResourceName()))) {
            return false;
        }
        return true;
    }

    /** Compact in-process node summary; matches the `found` payload of scrollUntil. */
    static JSONObject summarizeNode(AccessibilityNodeInfo root, AccessibilityNodeInfo target,
                                    DisplayState display) {
        if (target == null) {
            return null;
        }
        String key = findKey(root, target);
        Rect bounds = new Rect();
        target.getBoundsInScreen(bounds);
        JSONObject out = Json.obj();
        Json.put(out, "key", key == null ? "" : key);
        Json.put(out, "sid", sidOf(target));
        Json.put(out, "gid", gidOf(root, target));
        Json.put(out, "cls", text(target.getClassName()));
        Json.put(out, "text", text(target.getText()));
        Json.put(out, "desc", text(target.getContentDescription()));
        Json.put(out, "bounds", boundsArray(bounds));
        return out;
    }

    // Mirrors shared/selector.js ROLE_CLASS/ROLE_WORD, minus the desc fallback:
    // gid must not depend on text/desc, so only class and id feed the role.
    private static final Map<String, String> ROLE_CLASS = new HashMap<String, String>();
    private static final Map<String, String> ROLE_WORD = new HashMap<String, String>();

    static {
        ROLE_CLASS.put("radiobutton", "radio");
        ROLE_CLASS.put("appcompatradiobutton", "radio");
        ROLE_CLASS.put("checkbox", "check");
        ROLE_CLASS.put("appcompatcheckbox", "check");
        ROLE_CLASS.put("materialcheckbox", "check");
        ROLE_CLASS.put("switch", "switch");
        ROLE_CLASS.put("switchcompat", "switch");
        ROLE_CLASS.put("switchmaterial", "switch");
        ROLE_CLASS.put("materialswitch", "switch");
        ROLE_CLASS.put("button", "button");
        ROLE_CLASS.put("imagebutton", "button");
        ROLE_CLASS.put("appcompatbutton", "button");
        ROLE_CLASS.put("materialbutton", "button");
        ROLE_CLASS.put("edittext", "edit");
        ROLE_CLASS.put("appcompatedittext", "edit");
        ROLE_CLASS.put("textinputedittext", "edit");
        ROLE_CLASS.put("autocompletetextview", "edit");
        ROLE_CLASS.put("multiautocompletetextview", "edit");
        ROLE_CLASS.put("textview", "text");
        ROLE_CLASS.put("appcompattextview", "text");
        ROLE_CLASS.put("materialtextview", "text");
        ROLE_CLASS.put("imageview", "image");
        ROLE_CLASS.put("appcompatimageview", "image");
        ROLE_CLASS.put("tabwidget", "tab");
        ROLE_CLASS.put("tablayout", "tab");
        ROLE_CLASS.put("tabitem", "tab");
        ROLE_CLASS.put("listview", "list");
        ROLE_CLASS.put("gridview", "list");
        ROLE_CLASS.put("recyclerview", "list");
        ROLE_CLASS.put("expandablelistview", "list");
        ROLE_CLASS.put("dialog", "dialog");
        ROLE_CLASS.put("toolbar", "toolbar");
        ROLE_CLASS.put("webview", "webview");

        ROLE_WORD.put("button", "button");
        ROLE_WORD.put("btn", "button");
        ROLE_WORD.put("edit", "edit");
        ROLE_WORD.put("edittext", "edit");
        ROLE_WORD.put("input", "edit");
        ROLE_WORD.put("textfield", "edit");
        ROLE_WORD.put("check", "check");
        ROLE_WORD.put("checkbox", "check");
        ROLE_WORD.put("radio", "radio");
        ROLE_WORD.put("radiobutton", "radio");
        ROLE_WORD.put("switch", "switch");
        ROLE_WORD.put("toggle", "switch");
        ROLE_WORD.put("tab", "tab");
        ROLE_WORD.put("list", "list");
        ROLE_WORD.put("listitem", "listitem");
        ROLE_WORD.put("text", "text");
        ROLE_WORD.put("label", "text");
        ROLE_WORD.put("image", "image");
        ROLE_WORD.put("icon", "image");
        ROLE_WORD.put("dialog", "dialog");
        ROLE_WORD.put("toolbar", "toolbar");
        ROLE_WORD.put("webview", "webview");
    }

    private static String gidSignatureOf(AccessibilityNodeInfo node) {
        return gidSignature(text(node.getClassName()), text(node.getViewIdResourceName()));
    }

    /** Same path math as node(): sibling ordinals only when signatures collide. */
    private static String gidPathFor(String signature, String parentPath, int ordinal,
                                     int sameSigSiblings) {
        if (sameSigSiblings > 1) {
            signature = signature + "[" + ordinal + "]";
        }
        return parentPath + lengthPrefix(signature);
    }

    private static String gidSignature(String cls, String id) {
        String role = gidRole(cls, id);
        return lengthPrefix(cls) + lengthPrefix(id) + lengthPrefix(role);
    }

    /** Length framing keeps adjacent fields and path levels unambiguous. */
    private static String lengthPrefix(String value) {
        String text = value == null ? "" : value;
        return text.length() + ":" + text;
    }

    private static String gidRole(String cls, String id) {
        if (cls == null) {
            cls = "";
        }
        String simple = simpleName(cls);
        String role = ROLE_CLASS.get(simple);
        if (role == null) {
            role = roleFromSuffix(simple);
        }
        if (role != null) {
            return role;
        }
        if (!cls.trim().toLowerCase(Locale.US).equals("android.view.view")) {
            return "unknown";
        }
        String fromId = roleFromWords(id);
        return fromId.isEmpty() ? "unknown" : fromId;
    }

    private static String simpleName(String cls) {
        String name = cls == null ? "" : cls.trim();
        int dot = name.lastIndexOf('.');
        return (dot >= 0 ? name.substring(dot + 1) : name).toLowerCase(Locale.US);
    }

    private static String roleFromSuffix(String name) {
        if (name.isEmpty()) {
            return null;
        }
        if (name.endsWith("listitem")) {
            return "listitem";
        }
        if (name.endsWith("dialog")) {
            return "dialog";
        }
        if (name.endsWith("toolbar")) {
            return "toolbar";
        }
        if (name.endsWith("webview")) {
            return "webview";
        }
        if (name.endsWith("radiobutton")) {
            return "radio";
        }
        if (name.endsWith("checkbox")) {
            return "check";
        }
        if (name.endsWith("autocompletetextview")) {
            return "edit";
        }
        if (name.endsWith("edittext")) {
            return "edit";
        }
        if (name.endsWith("textview")) {
            return "text";
        }
        if (name.endsWith("imageview")) {
            return "image";
        }
        if (name.endsWith("tablayout")) {
            return "tab";
        }
        if (name.endsWith("button")) {
            return "button";
        }
        if (name.endsWith("switch")) {
            return "switch";
        }
        return null;
    }

    private static String roleFromWords(String id) {
        String lower = id == null ? "" : id.toLowerCase(Locale.US);
        String[] tokens = lower.split("[^a-z0-9]+");
        for (int i = tokens.length - 1; i >= 0; i--) {
            String role = ROLE_WORD.get(tokens[i]);
            if (role != null) {
                return role;
            }
        }
        return "";
    }

    /** Stable node id: first 12 hex chars of SHA-1 over the node's visible identity. */
    static String sid(String pkg, String cls, String id, String text, String desc, Rect bounds) {
        return sha1(pkg + "|" + cls + "|" + id + "|" + text + "|" + desc + "|"
                + bounds.left + "|" + bounds.top + "|" + bounds.right + "|" + bounds.bottom, 12);
    }

    static String sidOf(AccessibilityNodeInfo node) {
        if (node == null) {
            return "";
        }
        Rect bounds = new Rect();
        node.getBoundsInScreen(bounds);
        return sid(text(node.getPackageName()), text(node.getClassName()),
                text(node.getViewIdResourceName()), text(node.getText()),
                text(node.getContentDescription()), bounds);
    }

    /**
     * Root hash: first 16 hex chars of SHA-1 over the display key plus a
     * canonical pre-order traversal. Geometry state is part of the hash so a
     * rotation/resize can never answer `since` with `unchanged`.
     */
    static String hash(AccessibilityNodeInfo root, DisplayState display) {
        String key = display == null ? "" : display.key() + '\u0001';
        if (root == null) {
            return sha1(key, 16);
        }
        StringBuilder out = new StringBuilder();
        canonical(root, "0", 0, out, new int[]{MAX_NODES});
        return sha1(key + out, 16);
    }

    private static void canonical(AccessibilityNodeInfo n, String key, int depth,
                                  StringBuilder out, int[] budget) {
        if (budget[0] <= 0) {
            return;
        }
        budget[0]--;
        Rect bounds = new Rect();
        n.getBoundsInScreen(bounds);
        if (out.length() > 0) {
            out.append('\u0001');
        }
        out.append(key).append('|')
                .append(text(n.getClassName())).append('|')
                .append(text(n.getViewIdResourceName())).append('|')
                .append(text(n.getText())).append('|')
                .append(text(n.getContentDescription())).append('|')
                .append(bounds.left).append(',').append(bounds.top).append(',')
                .append(bounds.right).append(',').append(bounds.bottom).append('|')
                .append(n.isClickable()).append('|')
                .append(n.isEditable()).append('|')
                .append(n.isChecked()).append('|')
                .append(n.isSelected()).append('|')
                .append(n.isEnabled()).append('|')
                .append(n.isVisibleToUser()).append('|')
                .append(n.isFocused());
        if (depth >= MAX_DEPTH) {
            return;
        }
        int count = n.getChildCount();
        for (int i = 0; i < count; i++) {
            AccessibilityNodeInfo child;
            try {
                child = n.getChild(i);
            } catch (RuntimeException e) {
                child = null;
            }
            if (child != null) {
                canonical(child, key + "." + i, depth + 1, out, budget);
            }
        }
    }

    private static String sha1(String input, int chars) {
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-1");
            byte[] bytes = digest.digest(input.getBytes(StandardCharsets.UTF_8));
            StringBuilder hex = new StringBuilder(bytes.length * 2);
            for (int i = 0; i < bytes.length; i++) {
                int value = bytes[i] & 0xff;
                if (value < 16) {
                    hex.append('0');
                }
                hex.append(Integer.toHexString(value));
            }
            return hex.length() > chars ? hex.substring(0, chars) : hex.toString();
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }

    /** First node (pre-order) whose sid matches; null when absent. */
    static AccessibilityNodeInfo findBySid(AccessibilityNodeInfo root, String sid) {
        if (root == null || sid == null || sid.isEmpty()) {
            return null;
        }
        return findBySid(root, sid, 0, new int[]{MAX_NODES});
    }

    private static AccessibilityNodeInfo findBySid(AccessibilityNodeInfo node, String sid, int depth,
                                                   int[] budget) {
        if (budget[0] <= 0) {
            return null;
        }
        budget[0]--;
        if (sid.equals(sidOf(node))) {
            return node;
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
            AccessibilityNodeInfo found = findBySid(child, sid, depth + 1, budget);
            if (found != null) {
                return found;
            }
        }
        return null;
    }

    /** True when any text or desc equals the needle, or else contains it. */
    static boolean containsText(AccessibilityNodeInfo root, String needle) {
        if (root == null || needle == null) {
            return false;
        }
        boolean[] exact = new boolean[1];
        boolean[] contains = new boolean[1];
        scanText(root, needle, exact, contains, 0, new int[]{MAX_NODES});
        return exact[0] || contains[0];
    }

    private static void scanText(AccessibilityNodeInfo node, String needle, boolean[] exact,
                                 boolean[] contains, int depth, int[] budget) {
        if (budget[0] <= 0) {
            return;
        }
        budget[0]--;
        String text = text(node.getText());
        String desc = text(node.getContentDescription());
        if (needle.equals(text) || needle.equals(desc)) {
            exact[0] = true;
            return;
        }
        if (!contains[0] && (text.contains(needle) || desc.contains(needle))) {
            contains[0] = true;
        }
        if (depth >= MAX_DEPTH) {
            return;
        }
        int count = node.getChildCount();
        for (int i = 0; i < count; i++) {
            AccessibilityNodeInfo child;
            try {
                child = node.getChild(i);
            } catch (RuntimeException e) {
                child = null;
            }
            if (child != null) {
                scanText(child, needle, exact, contains, depth + 1, budget);
            }
        }
    }

    /** Nearest scrollable ancestor of target (or target itself), else null. */
    static AccessibilityNodeInfo scrollableAncestor(AccessibilityNodeInfo root,
                                                    AccessibilityNodeInfo target) {
        if (root == null || target == null) {
            return null;
        }
        List<AccessibilityNodeInfo> path = new ArrayList<>();
        if (!pathTo(root, target, path, 0, new int[]{MAX_NODES})) {
            return null;
        }
        for (int i = path.size() - 1; i >= 0; i--) {
            AccessibilityNodeInfo node = path.get(i);
            if (node.isScrollable()) {
                return node;
            }
        }
        return null;
    }

    private static boolean pathTo(AccessibilityNodeInfo node, AccessibilityNodeInfo target,
                                  List<AccessibilityNodeInfo> path, int depth, int[] budget) {
        if (budget[0] <= 0) {
            return false;
        }
        budget[0]--;
        path.add(node);
        if (node == target || node.equals(target)) {
            return true;
        }
        if (depth < MAX_DEPTH) {
            int count = node.getChildCount();
            for (int i = 0; i < count; i++) {
                AccessibilityNodeInfo child;
                try {
                    child = node.getChild(i);
                } catch (RuntimeException e) {
                    child = null;
                }
                if (child != null && pathTo(child, target, path, depth + 1, budget)) {
                    return true;
                }
            }
        }
        path.remove(path.size() - 1);
        return false;
    }

    /** First scrollable node in pre-order, else null. */
    static AccessibilityNodeInfo firstScrollable(AccessibilityNodeInfo root) {
        return firstScrollable(root, 0, new int[]{MAX_NODES});
    }

    private static AccessibilityNodeInfo firstScrollable(AccessibilityNodeInfo node, int depth,
                                                         int[] budget) {
        if (budget[0] <= 0) {
            return null;
        }
        budget[0]--;
        if (node.isScrollable()) {
            return node;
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
            AccessibilityNodeInfo found = firstScrollable(child, depth + 1, budget);
            if (found != null) {
                return found;
            }
        }
        return null;
    }

    /**
     * First visible scrollable node advertising the requested axis, else the
     * first visible scrollable, else the first scrollable in pre-order.
     */
    static AccessibilityNodeInfo firstScrollable(AccessibilityNodeInfo root, boolean vertical) {
        if (root == null) {
            return null;
        }
        AccessibilityNodeInfo preferred =
                firstScrollable(root, vertical, true, 0, new int[]{MAX_NODES});
        if (preferred != null) {
            return preferred;
        }
        AccessibilityNodeInfo visible =
                firstScrollable(root, vertical, false, 0, new int[]{MAX_NODES});
        if (visible != null) {
            return visible;
        }
        return firstScrollable(root);
    }

    private static AccessibilityNodeInfo firstScrollable(AccessibilityNodeInfo node,
                                                         boolean vertical,
                                                         boolean matchDirection, int depth,
                                                         int[] budget) {
        if (budget[0] <= 0) {
            return null;
        }
        budget[0]--;
        if (node.isScrollable() && node.isVisibleToUser()
                && (!matchDirection || supportsScrollDirection(node, vertical))) {
            return node;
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
            AccessibilityNodeInfo found =
                    firstScrollable(child, vertical, matchDirection, depth + 1, budget);
            if (found != null) {
                return found;
            }
        }
        return null;
    }

    private static boolean supportsScrollDirection(AccessibilityNodeInfo node, boolean vertical) {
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
            if (action == null) {
                continue;
            }
            int id = action.getId();
            if (vertical) {
                if (id == AccessibilityNodeInfo.ACTION_SCROLL_FORWARD
                        || id == AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD) {
                    return true;
                }
            } else if (Build.VERSION.SDK_INT >= 23) {
                if (id == AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_LEFT.getId()
                        || id == AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_RIGHT
                        .getId()) {
                    return true;
                }
            }
        }
        return false;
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
        String pkg = Json.optString(expect, "pkg");
        if (pkg != null && !pkg.equals(text(node.getPackageName()))) {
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
}
