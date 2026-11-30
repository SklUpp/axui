package dev.axui.bridge;

import android.accessibilityservice.AccessibilityService;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.util.Log;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;

import org.json.JSONObject;

/** AccessibilityService that owns the loopback bridge server. */
public final class AxService extends AccessibilityService {
    static final String VERSION = "0.2.0";
    static final String HOST = "127.0.0.1";
    static final int PORT = 9318;

    private static final String TAG = "axbridge";
    private static final long UI_COALESCE_MS = 250L;
    private static final String CHANNEL_ID = "axbridge";
    private static final int NOTIFICATION_ID = 1;

    private static volatile AxService instance;

    private volatile String lastPkg = "";
    private volatile String lastClass = "";
    private volatile String lastClassPkg = "";
    private volatile long lastSeen;
    private volatile long lastAccessibilityEventMs;
    private long startedAt;

    private Events events;
    private ApiServer server;

    private long lastUiAt;
    private String lastUiSignature = "";

    static AxService get() {
        return instance;
    }

    @Override
    protected void onServiceConnected() {
        super.onServiceConnected();
        instance = this;
        startedAt = System.currentTimeMillis();
        lastSeen = startedAt;
        lastAccessibilityEventMs = startedAt;
        lastUiAt = 0L;
        lastUiSignature = "";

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
    public void onAccessibilityEvent(AccessibilityEvent event) {
        if (event == null) {
            return;
        }
        lastSeen = System.currentTimeMillis();
        lastAccessibilityEventMs = lastSeen;

        String pkg = UiTree.text(event.getPackageName());
        String cls = UiTree.text(event.getClassName());
        boolean pkgChanged = !pkg.isEmpty() && !pkg.equals(lastPkg);
        if (!pkg.isEmpty()) {
            lastPkg = pkg;
        }
        if (!cls.isEmpty()) {
            lastClass = cls;
            lastClassPkg = pkg.isEmpty() ? lastPkg : pkg;
        }

        Events ring = events;
        if (ring == null) {
            return;
        }
        if (pkgChanged) {
            JSONObject app = Json.obj();
            Json.put(app, "pkg", lastPkg);
            Json.put(app, "cls", lastClass);
            ring.add("app", app);
        }

        long now = System.currentTimeMillis();
        if (now - lastUiAt >= UI_COALESCE_MS) {
            lastUiAt = now;
            AccessibilityNodeInfo root = UiTree.activeRoot(this);
            String hash = root == null ? "" : UiTree.visibleTextHash(root);
            String signature = lastPkg + "|" + lastClass + "|" + hash;
            if (!signature.equals(lastUiSignature)) {
                lastUiSignature = signature;
                JSONObject ui = Json.obj();
                Json.put(ui, "pkg", lastPkg);
                Json.put(ui, "cls", lastClass);
                Json.put(ui, "hash", hash);
                ring.add("ui", ui);
            }
        }
    }

    @Override
    public void onInterrupt() {
        // Nothing to recover: the bridge is stateless between requests.
    }

    @Override
    public boolean onUnbind(Intent intent) {
        stopServer();
        if (instance == this) {
            instance = null;
        }
        return super.onUnbind(intent);
    }

    @Override
    public void onDestroy() {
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
            if (manager != null && manager.getNotificationChannel(CHANNEL_ID) == null) {
                NotificationChannel channel = new NotificationChannel(
                        CHANNEL_ID, "axbridge", NotificationManager.IMPORTANCE_LOW);
                channel.setDescription("Accessibility bridge connection status");
                channel.setSound(null, null);
                channel.enableVibration(false);
                channel.setShowBadge(false);
                manager.createNotificationChannel(channel);
            }
            startForeground(NOTIFICATION_ID, buildNotification());
            Log.i(TAG, "foreground notification posted");
        } catch (RuntimeException e) {
            Log.e(TAG, "cannot enter foreground", e);
        }
    }

    private void exitForeground() {
        try {
            stopForeground(STOP_FOREGROUND_REMOVE);
        } catch (RuntimeException e) {
            Log.e(TAG, "cannot leave foreground", e);
        }
    }

    private Notification buildNotification() {
        Intent launch = new Intent(this, MainActivity.class);
        PendingIntent content = PendingIntent.getActivity(this, 0, launch,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        return new Notification.Builder(this, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.stat_notify_sync)
                .setContentTitle("axbridge")
                .setContentText("Accessibility bridge connected")
                .setContentIntent(content)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setSilent(true)
                .setShowWhen(false)
                .setCategory(Notification.CATEGORY_SERVICE)
                .setPriority(Notification.PRIORITY_LOW)
                .build();
    }

    private void stopServer() {
        ApiServer api = server;
        server = null;
        if (api != null) {
            api.stop();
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

    void touch() {
        lastSeen = System.currentTimeMillis();
    }
}
