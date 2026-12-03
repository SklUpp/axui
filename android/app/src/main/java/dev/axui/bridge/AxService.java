package dev.axui.bridge;

import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.AccessibilityServiceInfo;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.graphics.Rect;
import android.hardware.display.DisplayManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.view.Display;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;

import org.json.JSONObject;

import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;

/** AccessibilityService that owns the loopback bridge server. */
public final class AxService extends AccessibilityService {
    static final String VERSION = "0.3.0";
    static final String HOST = "127.0.0.1";
    static final int PORT = 9318;

    private static final String TAG = "axbridge";
    private static final long UI_COALESCE_MS = 250L;
    private static final long INPUT_DEDUPE_MS = 150L;
    private static final String CHANNEL_ID = "axbridge_status";
    /** Legacy channel id from older builds; removed on startup. */
    private static final String LEGACY_CHANNEL_ID = "axbridge";
    /** SharedPreferences shared with TokenStore, Hud and MainActivity. */
    static final String PREFS_NAME = "axbridge";
    static final String PREF_FLOATING_BADGE = "floating_badge";
    private static final int NOTIFICATION_ID = 1;
    /** Notification action: same shutdown as the `disable` op. */
    static final String ACTION_STOP = "dev.axui.bridge.STOP";
    /** Notification action: remove the input-lock overlay. */
    static final String ACTION_UNLOCK = "dev.axui.bridge.UNLOCK";
    /** Notification action: lock input for one minute. */
    static final String ACTION_LOCK = "dev.axui.bridge.LOCK";
    /** App-scoped broadcast from MainActivity: lock input for one minute. */
    static final String ACTION_LOCK_INPUT = "dev.axui.bridge.LOCK_INPUT";
    /** App-scoped broadcast from MainActivity: remove the input lock. */
    static final String ACTION_UNLOCK_INPUT = "dev.axui.bridge.UNLOCK_INPUT";
    /** App-scoped broadcast from MainActivity: toggle the floating badge. */
    static final String ACTION_SET_BADGE = "dev.axui.bridge.SET_BADGE";
    static final String EXTRA_BADGE_ENABLED = "enabled";
    /** Notification deleteIntent: repost after a vendor ROM or swipe dismissal. */
    static final String ACTION_REPOST = "dev.axui.bridge.REPOST";
    private static final long LOCK_ACTION_TIMEOUT_MS = 60000L;
    /** Signature permission guarding the in-app control broadcasts. */
    static final String CONTROL_PERMISSION = "dev.axui.bridge.permission.CONTROL";

    /**
     * Event types restored while a client request/stream, the HUD or the input
     * lock is active. onServiceConnected replaces this with the configured mask
     * (typeAllMask in the XML), so no delivered type is lost after idle.
     */
    private static final int DEFAULT_ACTIVE_EVENT_TYPES = AccessibilityEvent.TYPES_ALL_MASK;
    /** Idle only tracks the foreground package/activity; no tree or hash work. */
    private static final int EVENT_MASK_IDLE = AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED;
    /**
     * Keep the full mask briefly after the last client activity so a polling
     * client that just finished one request does not miss the next event.
     */
    private static final long IDLE_LINGER_MS = 5000L;

    private static volatile AxService instance;

    private volatile String lastPkg = "";
    private volatile String lastClass = "";
    private volatile String lastClassPkg = "";
    private volatile long lastSeen;
    private volatile long lastAccessibilityEventMs;
    private volatile boolean foreground;
    private volatile String appVersion = "";
    private volatile long appVersionCode;
    private long startedAt;
    /**
     * Window id -> AccessibilityWindowInfo type, so active-mask events do not
     * each pay a getWindows() round trip. Main thread only; cleared whenever
     * the window list may have changed.
     */
    private final Map<Integer, Integer> windowTypes = new HashMap<Integer, Integer>();

    private String lastInputKey = "";
    private long lastInputAt;

    private Events events;
    private DisplayManager displayManager;
    private DisplayManager.DisplayListener displayListener;
    private volatile String lastConfigSignature = "";
    private ApiServer server;
    private volatile OverlayLock overlayLock;
    private volatile Hud hud;
    /** Set by the HUD Abort button (or an unlock while it is showing). */
    private volatile boolean aborted;
    private BroadcastReceiver controlReceiver;
    /** False once the service starts tearing down; blocks new overlays. */
    private volatile boolean accepting = true;

    private long lastUiAt;
    private String lastUiSignature = "";

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final AtomicInteger clientRequests = new AtomicInteger();
    private final AtomicInteger openStreams = new AtomicInteger();
    private volatile boolean hudShown;
    private volatile boolean lockShown;
    private volatile boolean idleEvents;
    private volatile long lastActivityAt;
    private volatile int activeEventTypes = DEFAULT_ACTIVE_EVENT_TYPES;
    /** ServiceInfo copy with only eventTypes changed; never mutated in place. */
    private volatile AccessibilityServiceInfo eventInfo;

    private final Runnable applyEventMode = new Runnable() {
        @Override
        public void run() {
            scheduleEventMode();
        }
    };

    private final Runnable goIdle = new Runnable() {
        @Override
        public void run() {
            if (eventBusy()) {
                return;
            }
            long remaining = IDLE_LINGER_MS
                    - (System.currentTimeMillis() - lastActivityAt);
            if (remaining > 0L) {
                mainHandler.postDelayed(goIdle, remaining);
            } else {
                setIdleEvents(true);
            }
        }
    };

    static AxService get() {
        return instance;
    }

    @Override
    protected void onServiceConnected() {
        super.onServiceConnected();
        instance = this;
        accepting = true;
        hudShown = false;
        lockShown = false;
        idleEvents = false;
        lastActivityAt = 0L;
        eventInfo = null;
        overlayLock = new OverlayLock(this);
        hud = new Hud(this);
        try {
            SharedPreferences prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            if (prefs.getBoolean(PREF_FLOATING_BADGE, false)) {
                hud.setPersistent(true);
            }
        } catch (RuntimeException e) {
            Log.w(TAG, "cannot restore the floating badge", e);
        }
        aborted = false;
        registerControlReceiver();
        startedAt = System.currentTimeMillis();
        lastSeen = startedAt;
        lastAccessibilityEventMs = startedAt;
        lastUiAt = 0L;
        lastUiSignature = "";
        lastConfigSignature = "";
        readAppInfo();

        enterForeground();
        ApiServer previous = server;
        server = null;
        if (previous != null) {
            previous.stop();
        }

        Events ring = new Events();
        events = ring;
        JSONObject hello = Json.obj();
        Json.put(hello, "pkg", lastPkg);
        Json.put(hello, "sdk", Build.VERSION.SDK_INT);
        Json.put(hello, "model", Build.MODEL == null ? "" : Build.MODEL);
        Json.put(hello, "ready", true);
        ring.add("hello", hello);
        registerDisplayListener();

        AccessibilityServiceInfo currentInfo = getServiceInfo();
        if (currentInfo != null && currentInfo.eventTypes != 0 && currentInfo.eventTypes != EVENT_MASK_IDLE) {
            activeEventTypes = currentInfo.eventTypes;
        }
        eventInfo = currentInfo == null ? null : copyServiceInfo(currentInfo);
        mainHandler.removeCallbacks(applyEventMode);
        mainHandler.removeCallbacks(goIdle);
        scheduleEventMode();

        try {
            ApiServer api = new ApiServer(this, new TokenStore(this).get(), ring);
            api.start();
            server = api;
            Log.i(TAG, "API server listening on " + HOST + ":" + PORT);
        } catch (Exception e) {
            Log.e(TAG, "cannot start API server", e);
        }
    }

    @Override
    public void onConfigurationChanged(Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        Hud current = hud;
        if (current != null) {
            current.onConfigurationChanged();
        }
        emitConfiguration();
    }

    /**
     * Watches the display for rotation/resize changes that arrive without a
     * configuration change (e.g. a foldable posture switch).
     */
    private void registerDisplayListener() {
        if (displayListener != null) {
            return;
        }
        DisplayManager manager =
                (DisplayManager) getSystemService(Context.DISPLAY_SERVICE);
        if (manager == null) {
            return;
        }
        DisplayManager.DisplayListener listener = new DisplayManager.DisplayListener() {
            @Override
            public void onDisplayAdded(int displayId) {
                // No event: adding a display does not change the bridge display.
            }

            @Override
            public void onDisplayRemoved(int displayId) {
                // No event: the default display cannot be removed.
            }

            @Override
            public void onDisplayChanged(int displayId) {
                if (displayId == Display.DEFAULT_DISPLAY) {
                    Hud current = hud;
                    if (current != null) {
                        current.onConfigurationChanged();
                    }
                    emitConfiguration();
                }
            }
        };
        try {
            manager.registerDisplayListener(listener, new Handler(Looper.getMainLooper()));
            displayManager = manager;
            displayListener = listener;
        } catch (RuntimeException e) {
            Log.w(TAG, "cannot watch display changes", e);
        }
    }

    private void unregisterDisplayListener() {
        DisplayManager manager = displayManager;
        DisplayManager.DisplayListener listener = displayListener;
        displayManager = null;
        displayListener = null;
        if (manager == null || listener == null) {
            return;
        }
        try {
            manager.unregisterDisplayListener(listener);
        } catch (RuntimeException e) {
            Log.w(TAG, "cannot stop watching display changes", e);
        }
    }

    /** Emits one `configuration` event per distinct geometry/posture. */
    private void emitConfiguration() {
        Events ring = events;
        if (ring == null) {
            return;
        }
        DisplayState display = DisplayState.read(this);
        String fold = DisplayState.fold(this);
        String signature = display.key() + "|" + fold;
        if (signature.equals(lastConfigSignature)) {
            return;
        }
        lastConfigSignature = signature;
        ring.add("configuration", display.configuration(this));
    }

    @Override
    public void onAccessibilityEvent(AccessibilityEvent event) {
        if (event == null) {
            return;
        }
        lastSeen = System.currentTimeMillis();
        lastAccessibilityEventMs = lastSeen;
        int type = event.getEventType();
        if (type == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED
                || type == AccessibilityEvent.TYPE_WINDOWS_CHANGED) {
            windowTypes.clear();
        }

        // IMEs, the notification shade and other system windows must not become
        // the "current app": they only briefly steal focus. Track package and
        // class exclusively from application windows.
        boolean appWindow = isApplicationWindow(event);
        String pkg = appWindow ? UiTree.text(event.getPackageName()) : "";
        String cls = appWindow ? UiTree.text(event.getClassName()) : "";
        boolean pkgChanged = !pkg.isEmpty() && !pkg.equals(lastPkg);
        if (!pkg.isEmpty()) {
            lastPkg = pkg;
        }
        // Only window-state transitions carry Activity/Dialog class names;
        // scroll/click/content events carry widget classes like ListView or ViewPager.
        if (type == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED && !cls.isEmpty()) {
            lastClass = cls;
            lastClassPkg = pkg.isEmpty() ? lastPkg : pkg;
        }

        // Idle: the foreground pkg/activity above is all the bridge needs.
        // Ring, ui hash and input parsing wait until a client/HUD/lock is back.
        if (idleEvents) {
            return;
        }

        Events ring = events;
        if (ring == null) {
            return;
        }
        String activeCls = activityHint(lastPkg);
        if (pkgChanged) {
            JSONObject app = Json.obj();
            Json.put(app, "pkg", lastPkg);
            Json.put(app, "cls", activeCls);
            ring.add("app", app);
        }

        if (type == AccessibilityEvent.TYPE_NOTIFICATION_STATE_CHANGED) {
            emitNotification(ring, event);
        } else if (type == AccessibilityEvent.TYPE_VIEW_CLICKED) {
            emitInputEvent(ring, "click", event);
        } else if (type == AccessibilityEvent.TYPE_VIEW_LONG_CLICKED) {
            emitInputEvent(ring, "longClick", event);
        } else if (type == AccessibilityEvent.TYPE_VIEW_TEXT_CHANGED) {
            emitInputEvent(ring, "text", event);
        }

        long now = System.currentTimeMillis();
        if (appWindow && now - lastUiAt >= UI_COALESCE_MS) {
            lastUiAt = now;
            AccessibilityNodeInfo root = UiTree.activeRoot(this);
            String hash = root == null ? "" : UiTree.visibleTextHash(root);
            String signature = lastPkg + "|" + activeCls + "|" + hash;
            if (!signature.equals(lastUiSignature)) {
                lastUiSignature = signature;
                JSONObject ui = Json.obj();
                Json.put(ui, "pkg", lastPkg);
                Json.put(ui, "cls", activeCls);
                Json.put(ui, "hash", hash);
                ring.add("ui", ui);
            }
        }
    }

    /** True when the event belongs to an application window (not IME/system UI). */
    private boolean isApplicationWindow(AccessibilityEvent event) {
        int windowId = event.getWindowId();
        if (windowId < 0) {
            return true;
        }
        Integer cached = windowTypes.get(windowId);
        if (cached != null) {
            return cached.intValue() == AccessibilityWindowInfo.TYPE_APPLICATION;
        }
        try {
            for (AccessibilityWindowInfo window : getWindows()) {
                if (window != null && window.getId() == windowId) {
                    int type = window.getType();
                    windowTypes.put(windowId, type);
                    return type == AccessibilityWindowInfo.TYPE_APPLICATION;
                }
            }
        } catch (RuntimeException ignored) {
            // Fall through: unknown windows keep the previous behaviour.
        }
        return true;
    }

    /**
     * Best-effort toast/notification capture. Event text may carry sensitive
     * content (message bodies, one-time codes); it is only recorded while the
     * full event mask is active, never while idle. No NotificationListenerService.
     */
    private void emitNotification(Events ring, AccessibilityEvent event) {
        try {
            StringBuilder text = new StringBuilder();
            java.util.List<CharSequence> parts = event.getText();
            if (parts != null) {
                for (CharSequence part : parts) {
                    if (part == null) {
                        continue;
                    }
                    if (text.length() > 0) {
                        text.append(' ');
                    }
                    text.append(part);
                }
            }
            JSONObject data = Json.obj();
            Json.put(data, "pkg", UiTree.text(event.getPackageName()));
            Json.put(data, "text", text.toString());
            ring.add("notification", data);
        } catch (RuntimeException e) {
            Log.w(TAG, "cannot emit notification event", e);
        }
    }

    /**
     * Adds a recorder event for a click/long-click/text change. Everything is
     * copied off the source node before it is recycled; failures never escape.
     */
    private void emitInputEvent(Events ring, String kind, AccessibilityEvent event) {
        AccessibilityNodeInfo source = null;
        try {
            try {
                source = event.getSource();
            } catch (RuntimeException e) {
                return;
            }
            String text = source == null ? "" : UiTree.text(source.getText());
            String desc = "";
            String id = "";
            String cls = UiTree.text(event.getClassName());
            boolean clickable = false;
            boolean editable = false;
            Rect bounds = new Rect();
            if (source != null) {
                desc = UiTree.text(source.getContentDescription());
                String resource = source.getViewIdResourceName();
                id = resource == null ? "" : resource;
                String nodeClass = UiTree.text(source.getClassName());
                if (!nodeClass.isEmpty()) {
                    cls = nodeClass;
                }
                clickable = source.isClickable();
                editable = source.isEditable();
                source.getBoundsInScreen(bounds);
            }
            if (text.isEmpty() && source == null) {
                java.util.List<CharSequence> parts = event.getText();
                if (parts != null && !parts.isEmpty() && parts.get(0) != null) {
                    text = parts.get(0).toString();
                }
            }

            long now = System.currentTimeMillis();
            String dedupeKey = kind + "|" + text + "|" + id + "|"
                    + bounds.left + "," + bounds.top + "," + bounds.right + "," + bounds.bottom;
            if (dedupeKey.equals(lastInputKey) && now - lastInputAt < INPUT_DEDUPE_MS) {
                return;
            }
            lastInputKey = dedupeKey;
            lastInputAt = now;

            JSONObject data = Json.obj();
            Json.put(data, "text", text);
            Json.put(data, "desc", desc);
            Json.put(data, "id", id);
            Json.put(data, "bounds", UiTree.boundsArray(bounds));
            Json.put(data, "cls", cls);
            Json.put(data, "clickable", clickable);
            Json.put(data, "editable", editable);
            ring.add(kind, data);
        } catch (RuntimeException e) {
            Log.w(TAG, "cannot emit " + kind + " event", e);
        } finally {
            if (source != null) {
                try {
                    source.recycle();
                } catch (RuntimeException ignored) {
                    // Already recycled by the framework.
                }
            }
        }
    }

    @Override
    public void onInterrupt() {
        // Nothing to recover: the bridge is stateless between requests.
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null) {
            String action = intent.getAction();
            if (ACTION_UNLOCK.equals(action)) {
                unlockInput();
            } else if (ACTION_LOCK.equals(action)) {
                applyLock(LOCK_ACTION_TIMEOUT_MS);
            } else if (ACTION_STOP.equals(action)) {
                stopBridge();
            } else if (ACTION_REPOST.equals(action)) {
                repostForeground();
            }
        }
        return START_NOT_STICKY;
    }

    @Override
    public boolean onUnbind(Intent intent) {
        accepting = false;
        unregisterControlReceiver();
        unregisterDisplayListener();
        removeOverlay();
        removeHud();
        stopEventMode();
        stopServer();
        if (instance == this) {
            instance = null;
        }
        return super.onUnbind(intent);
    }

    @Override
    public void onDestroy() {
        accepting = false;
        unregisterControlReceiver();
        unregisterDisplayListener();
        removeOverlay();
        removeHud();
        stopEventMode();
        stopServer();
        exitForeground();
        if (instance == this) {
            instance = null;
        }
        super.onDestroy();
    }

    /** Runs the bridge as a foreground service so background activity launches stay permitted. */
    private void enterForeground() {
        try {
            NotificationManager manager =
                    (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (manager != null) {
                // Older builds used IMPORTANCE_LOW on "axbridge"; MIUI and
                // Android 14+ hide that, so switch to a default-importance
                // channel and drop the legacy one.
                manager.deleteNotificationChannel(LEGACY_CHANNEL_ID);
                if (manager.getNotificationChannel(CHANNEL_ID) == null) {
                    NotificationChannel channel = new NotificationChannel(
                            CHANNEL_ID, "axbridge", NotificationManager.IMPORTANCE_DEFAULT);
                    channel.setDescription("Accessibility bridge connection status");
                    channel.setSound(null, null);
                    channel.enableVibration(false);
                    channel.setShowBadge(false);
                    manager.createNotificationChannel(channel);
                }
            }
            startForeground(NOTIFICATION_ID, buildNotification());
            foreground = true;
            Log.i(TAG, "foreground notification posted");
        } catch (RuntimeException e) {
            Log.e(TAG, "cannot enter foreground", e);
        }
    }

    /** Re-posts the ongoing notification after a vendor ROM or swipe dismissal. */
    private void repostForeground() {
        if (!accepting || !foreground) {
            return;
        }
        try {
            startForeground(NOTIFICATION_ID, buildNotification());
        } catch (RuntimeException e) {
            Log.w(TAG, "cannot repost the foreground notification", e);
        }
    }

    private void exitForeground() {
        foreground = false;
        try {
            stopForeground(STOP_FOREGROUND_REMOVE);
        } catch (RuntimeException e) {
            Log.e(TAG, "cannot leave foreground", e);
        }
    }

    private Notification buildNotification() {
        boolean locked = overlayLock != null && overlayLock.isLocked();
        Intent launch = new Intent(this, MainActivity.class);
        PendingIntent content = PendingIntent.getActivity(this, 0, launch,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Intent stop = new Intent(this, AxService.class).setAction(ACTION_STOP);
        PendingIntent stopIntent = PendingIntent.getService(this, 1, stop,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Intent unlock = new Intent(this, AxService.class).setAction(ACTION_UNLOCK);
        PendingIntent unlockIntent = PendingIntent.getService(this, 2, unlock,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Intent lock = new Intent(this, AxService.class).setAction(ACTION_LOCK);
        PendingIntent lockIntent = PendingIntent.getService(this, 3, lock,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Intent repost = new Intent(this, AxService.class).setAction(ACTION_REPOST);
        PendingIntent repostIntent = PendingIntent.getService(this, 4, repost,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder builder = new Notification.Builder(this, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.stat_notify_sync)
                .setContentTitle("axbridge")
                .setContentText(locked
                        ? "Input locked — automation running"
                        : "Accessibility bridge connected")
                .setContentIntent(content)
                .setDeleteIntent(repostIntent)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setShowWhen(false)
                .setCategory(Notification.CATEGORY_SERVICE)
                .setPriority(Notification.PRIORITY_DEFAULT);
        if (Build.VERSION.SDK_INT >= 31) {
            builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
        }
        builder.addAction(new Notification.Action.Builder(
                android.R.drawable.ic_lock_lock,
                locked ? "Unlock" : "Lock 1 min",
                locked ? unlockIntent : lockIntent).build());
        Notification notification = builder
                .addAction(new Notification.Action.Builder(
                        android.R.drawable.ic_menu_close_clear_cancel, "Stop", stopIntent).build())
                .build();
        notification.flags |= Notification.FLAG_NO_CLEAR | Notification.FLAG_ONGOING_EVENT;
        return notification;
    }

    /**
     * Listens for the in-app buttons. The receiver requires the signature-level
     * {@link #CONTROL_PERMISSION} on every API (26+ overload with a broadcast
     * permission) and additionally RECEIVER_NOT_EXPORTED on 33+, so neither an
     * implicit broadcast nor another app can trigger a lock.
     */
    private void registerControlReceiver() {
        if (controlReceiver != null) {
            return;
        }
        BroadcastReceiver receiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                String action = intent == null ? null : intent.getAction();
                if (ACTION_LOCK_INPUT.equals(action)) {
                    applyLock(LOCK_ACTION_TIMEOUT_MS);
                } else if (ACTION_UNLOCK_INPUT.equals(action)) {
                    unlockInput();
                } else if (ACTION_SET_BADGE.equals(action)) {
                    Hud current = hud;
                    if (current != null) {
                        try {
                            current.setPersistent(
                                    intent.getBooleanExtra(EXTRA_BADGE_ENABLED, false));
                        } catch (RuntimeException e) {
                            Log.w(TAG, "cannot toggle the floating badge", e);
                        }
                    }
                }
            }
        };
        IntentFilter filter = new IntentFilter();
        filter.addAction(ACTION_LOCK_INPUT);
        filter.addAction(ACTION_UNLOCK_INPUT);
        filter.addAction(ACTION_SET_BADGE);
        try {
            if (Build.VERSION.SDK_INT >= 33) {
                registerReceiver(receiver, filter, CONTROL_PERMISSION, null,
                        Context.RECEIVER_NOT_EXPORTED);
            } else {
                registerReceiver(receiver, filter, CONTROL_PERMISSION, null);
            }
            controlReceiver = receiver;
        } catch (RuntimeException e) {
            Log.w(TAG, "cannot register the input-lock receiver", e);
        }
    }

    private void unregisterControlReceiver() {
        BroadcastReceiver receiver = controlReceiver;
        controlReceiver = null;
        if (receiver == null) {
            return;
        }
        try {
            unregisterReceiver(receiver);
        } catch (RuntimeException e) {
            Log.w(TAG, "cannot unregister the input-lock receiver", e);
        }
    }

    /** Applies a timed lock; used by the notification and the app buttons. */
    private void applyLock(long timeoutMs) {
        OverlayLock lock = overlayLock;
        if (lock == null || !accepting) {
            return;
        }
        try {
            lock.apply(Boolean.TRUE, "", timeoutMs);
        } catch (RuntimeException e) {
            Log.w(TAG, "cannot lock input", e);
        }
    }

    private void stopServer() {
        ApiServer api = server;
        server = null;
        if (api != null) {
            api.stop();
        }
    }

    /**
     * The remote off switch: close the loopback port, drop the foreground
     * notification, and turn the accessibility service off. Idempotent.
     */
    void stopBridge() {
        accepting = false;
        aborted = false;
        removeOverlay();
        removeHud();
        stopEventMode();
        stopServer();
        exitForeground();
        try {
            disableSelf();
        } catch (RuntimeException e) {
            Log.e(TAG, "cannot disable the accessibility service", e);
        }
    }

    String lastPkg() {
        return lastPkg;
    }

    /** Latest event class, used with the active package to format `activity`. */
    String lastEventClass() {
        return lastClass;
    }

    /** The last event class when it belongs to pkg, else "". */
    String activityHint(String pkg) {
        String cls = lastClass;
        if (cls == null || cls.isEmpty()) {
            return "";
        }
        String clsPkg = lastClassPkg;
        if (pkg != null && !pkg.isEmpty() && clsPkg != null && !clsPkg.isEmpty()
                && !clsPkg.equals(pkg)) {
            return "";
        }
        return cls;
    }

    long startedAt() {
        return startedAt;
    }

    long lastSeen() {
        return lastSeen;
    }

    /** Wall-clock time of the most recent accessibility event (idle detection). */
    long lastAccessibilityEventMs() {
        return lastAccessibilityEventMs;
    }

    /** True while the accessibility service holds its foreground notification. */
    boolean inForeground() {
        return foreground;
    }

    String appVersion() {
        return appVersion;
    }

    long appVersionCode() {
        return appVersionCode;
    }

    private void readAppInfo() {
        try {
            PackageInfo info = getPackageManager().getPackageInfo(getPackageName(), 0);
            if (info != null) {
                appVersion = info.versionName == null ? "" : info.versionName;
                appVersionCode = Build.VERSION.SDK_INT >= 28
                        ? info.getLongVersionCode()
                        : info.versionCode;
            }
        } catch (PackageManager.NameNotFoundException | RuntimeException ignored) {
            appVersion = "";
            appVersionCode = 0L;
        }
    }
    /** One HTTP request entered a handler (streams stay counted until they close). */
    void clientRequestStarted() {
        clientRequests.incrementAndGet();
        lastActivityAt = System.currentTimeMillis();
        updateEventMode();
    }

    void clientRequestFinished() {
        clientRequests.decrementAndGet();
        lastActivityAt = System.currentTimeMillis();
        updateEventMode();
    }

    /** An SSE stream opened/closed; it keeps the service active independently. */
    void streamStarted() {
        openStreams.incrementAndGet();
        lastActivityAt = System.currentTimeMillis();
        updateEventMode();
    }

    void streamFinished() {
        openStreams.decrementAndGet();
        lastActivityAt = System.currentTimeMillis();
        updateEventMode();
    }

    /** Called on every HUD visibility transition. */
    void onHudChanged(boolean shown) {
        hudShown = shown;
        lastActivityAt = System.currentTimeMillis();
        updateEventMode();
    }

    /** HUD, input lock and any client request all need the full event mask. */
    private boolean eventBusy() {
        return clientRequests.get() > 0 || openStreams.get() > 0 || hudShown || lockShown;
    }

    private void updateEventMode() {
        if (eventInfo == null) {
            return;
        }
        mainHandler.removeCallbacks(applyEventMode);
        mainHandler.post(applyEventMode);
    }

    /** Main thread: restore full events now, or arm the idle linger. */
    private void scheduleEventMode() {
        mainHandler.removeCallbacks(goIdle);
        boolean busy = eventBusy();
        long remaining = IDLE_LINGER_MS
                - (System.currentTimeMillis() - lastActivityAt);
        if (busy || remaining > 0L) {
            setIdleEvents(false);
            if (!busy) {
                mainHandler.postDelayed(goIdle, remaining);
            }
        } else {
            setIdleEvents(true);
        }
    }

    /** AccessibilityServiceInfo has no copy constructor; keep its policy fields. */
    private static AccessibilityServiceInfo copyServiceInfo(AccessibilityServiceInfo base) {
        AccessibilityServiceInfo info = new AccessibilityServiceInfo();
        info.eventTypes = base.eventTypes;
        info.feedbackType = base.feedbackType;
        info.flags = base.flags;
        info.notificationTimeout = base.notificationTimeout;
        info.packageNames = base.packageNames;
        return info;
    }

    /** Main thread: switch the service info without mutating the live object. */
    private void setIdleEvents(boolean idle) {
        // A mask change can hide WINDOW_STATE_CHANGED; drop cached window types.
        windowTypes.clear();
        AccessibilityServiceInfo current = eventInfo;
        if (!accepting || current == null) {
            return;
        }
        int mask = idle ? EVENT_MASK_IDLE : activeEventTypes;
        if (idleEvents == idle && current.eventTypes == mask) {
            return;
        }
        AccessibilityServiceInfo next = copyServiceInfo(current);
        next.eventTypes = mask;
        try {
            setServiceInfo(next);
            eventInfo = next;
            idleEvents = idle;
        } catch (RuntimeException e) {
            Log.w(TAG, "cannot update the accessibility event mask", e);
        }
    }

    private void stopEventMode() {
        eventInfo = null;
        mainHandler.removeCallbacks(applyEventMode);
        mainHandler.removeCallbacks(goIdle);
    }

    /**
     * Applies the input lock (`lock` op). `on` null reports the state.
     * Throws UnsupportedOperationException when no overlay window type works
     * and IllegalStateException while the service is tearing down.
     */
    JSONObject setLock(Boolean on, String message, long timeoutMs) {
        OverlayLock lock = overlayLock;
        if (lock == null) {
            throw new IllegalStateException("accessibility service is not connected");
        }
        if (!accepting && Boolean.TRUE.equals(on)) {
            throw new IllegalStateException("accessibility service is stopping");
        }
        JSONObject state = lock.apply(on, message, timeoutMs);
        if (Boolean.FALSE.equals(on)) {
            markUnlocked();
        }
        return state;
    }

    /**
     * Applies the HUD state (`hud` op). `on` null reports the state. Throws
     * UnsupportedOperationException when no overlay type works and
     * IllegalStateException while the service is tearing down.
     */
    JSONObject setHud(Boolean on, String text, long timeoutMs) {
        Hud current = hud;
        if (current == null) {
            throw new IllegalStateException("accessibility service is not connected");
        }
        if (!accepting && Boolean.TRUE.equals(on)) {
            throw new IllegalStateException("accessibility service is stopping");
        }
        return current.apply(on, text, timeoutMs);
    }

    /**
     * Hides the overlay for a screenshot; returns true only when a visible
     * overlay was hidden and must be restored afterwards.
     */
    boolean setBadgeHiddenForScreenshot(boolean hidden) {
        Hud current = hud;
        return current != null && current.setHiddenForScreenshot(hidden);
    }

    /** Reports the abort flag, or clears it with `clear:true`. */
    JSONObject abortOp(Boolean clear) {
        if (Boolean.TRUE.equals(clear)) {
            aborted = false;
        }
        JSONObject out = Json.obj();
        Json.put(out, "aborted", aborted);
        return out;
    }

    /** HUD Abort button: stop the run, say so, and release the input lock. */
    void requestAbort() {
        aborted = true;
        Hud current = hud;
        if (current != null) {
            current.aborting();
        }
        removeOverlay();
    }

    /** Overlay Unlock button: unlocking input during a HUD run aborts it. */
    void onOverlayUnlockPressed() {
        markUnlocked();
    }

    /** Removes the input lock and treats an active HUD as aborted by the user. */
    private void unlockInput() {
        removeOverlay();
        markUnlocked();
    }

    private void markUnlocked() {
        Hud current = hud;
        if (current != null && current.isShown()) {
            aborted = true;
            // Collapse to the persistent badge when enabled; removes the
            // window only when the badge is off.
            current.apply(Boolean.FALSE, null, 0L);
        }
    }

    private void removeHud() {
        Hud current = hud;
        hud = null;
        if (current != null) {
            current.remove();
        }
    }

    /** True until the service starts tearing down (blocks orphan overlays). */
    boolean accepting() {
        return accepting;
    }

    /** Keeps the ongoing notification and the event mask in sync with the lock. */
    void onLockChanged(boolean locked) {
        lockShown = locked;
        lastActivityAt = System.currentTimeMillis();
        updateEventMode();
        Hud current = hud;
        if (current != null) {
            current.onLockChanged(locked);
        }
        if (!foreground) {
            return;
        }
        try {
            NotificationManager manager =
                    (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (manager != null) {
                manager.notify(NOTIFICATION_ID, buildNotification());
            }
        } catch (RuntimeException e) {
            Log.w(TAG, "cannot refresh the lock notification", e);
        }
    }

    private void removeOverlay() {
        OverlayLock lock = overlayLock;
        if (lock != null) {
            lock.remove();
        }
    }

    /** True while the input-lock overlay is showing. */
    boolean lockActive() {
        OverlayLock lock = overlayLock;
        return lock != null && lock.isLocked();
    }

    /** True when the system grants "Display over other apps" to this app. */
    boolean overlayGranted() {
        try {
            return android.provider.Settings.canDrawOverlays(this);
        } catch (RuntimeException e) {
            return false;
        }
    }

    /**
     * Why the ongoing foreground notification may be invisible, for /health.
     * Reads system state only; a missing manager or a security exception reports
     * the notification as disabled instead of failing the request.
     */
    JSONObject notificationState() {
        JSONObject out = Json.obj();
        try {
            NotificationManager manager =
                    (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (manager == null) {
                return notificationState(out, false, false, -1, "unknown");
            }
            boolean enabled = manager.areNotificationsEnabled();
            NotificationChannel channel = manager.getNotificationChannel(CHANNEL_ID);
            int importance = channel == null
                    ? NotificationManager.IMPORTANCE_NONE
                    : channel.getImportance();
            return notificationState(out, enabled, channel != null, importance,
                    importanceName(importance));
        } catch (RuntimeException e) {
            Log.w(TAG, "cannot read notification state", e);
            return notificationState(out, false, false, -1, "unknown");
        }
    }

    private static JSONObject notificationState(JSONObject out, boolean enabled, boolean channel,
            int importance, String importanceName) {
        Json.put(out, "enabled", enabled);
        Json.put(out, "channel", channel);
        Json.put(out, "importance", importance);
        Json.put(out, "importanceName", importanceName);
        return out;
    }

    private static String importanceName(int importance) {
        switch (importance) {
            case NotificationManager.IMPORTANCE_NONE:
                return "none";
            case NotificationManager.IMPORTANCE_MIN:
                return "min";
            case NotificationManager.IMPORTANCE_LOW:
                return "low";
            case NotificationManager.IMPORTANCE_DEFAULT:
                return "default";
            case NotificationManager.IMPORTANCE_HIGH:
                return "high";
            default:
                return "unknown";
        }
    }

    void touch() {
        lastSeen = System.currentTimeMillis();
    }
}
