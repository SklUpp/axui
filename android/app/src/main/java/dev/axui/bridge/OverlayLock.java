package dev.axui.bridge;

import android.accessibilityservice.AccessibilityService;
import android.content.Context;
import android.graphics.Color;
import android.graphics.PixelFormat;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.util.Log;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

import org.json.JSONObject;

import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * Full-screen touch-blocking overlay plus the matching notification state.
 * All WindowManager work runs on the main thread; device ops may call from the
 * executor and block briefly for the result.
 */
final class OverlayLock {
    private static final String TAG = "axbridge";
    static final long DEFAULT_TIMEOUT_MS = 300000L;
    static final long MAX_TIMEOUT_MS = 600000L;
    static final String DEFAULT_MESSAGE = "Automation running";

    private final AccessibilityService service;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Runnable expire = new Runnable() {
        @Override
        public void run() {
            removeLocked();
        }
    };

    private View view;
    private TextView detail;
    private WindowManager manager;
    private String overlayType;
    private volatile boolean locked;
    private String message = "";
    private long expiresAt;

    OverlayLock(AccessibilityService service) {
        this.service = service;
    }

    boolean isLocked() {
        return locked;
    }

    /**
     * Applies a lock state. `on` null reports the current state without changing
     * anything. Throws UnsupportedOperationException when no overlay type works.
     */
    JSONObject apply(final Boolean on, final String text, final long timeoutMs) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            return applyMain(on, text, timeoutMs);
        }
        final JSONObject[] result = new JSONObject[1];
        final RuntimeException[] failure = new RuntimeException[1];
        final CountDownLatch latch = new CountDownLatch(1);
        main.post(new Runnable() {
            @Override
            public void run() {
                try {
                    result[0] = applyMain(on, text, timeoutMs);
                } catch (RuntimeException e) {
                    failure[0] = e;
                } finally {
                    latch.countDown();
                }
            }
        });
        try {
            if (!latch.await(5000L, TimeUnit.MILLISECONDS)) {
                throw new IllegalStateException("overlay window manager did not respond");
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("interrupted while locking input");
        }
        if (failure[0] != null) {
            throw failure[0];
        }
        if (result[0] == null) {
            throw new IllegalStateException("overlay window manager returned no state");
        }
        return result[0];
    }

    /** Removes the overlay from any thread; safe to call repeatedly. */
    void remove() {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            removeLocked();
        } else {
            main.post(new Runnable() {
                @Override
                public void run() {
                    removeLocked();
                }
            });
        }
    }

    private JSONObject applyMain(Boolean on, String text, long timeoutMs) {
        if (on == null) {
            return state();
        }
        if (on.booleanValue()) {
            message = text == null ? "" : text;
            long timeout = timeoutMs < 1L ? DEFAULT_TIMEOUT_MS : Math.min(timeoutMs, MAX_TIMEOUT_MS);
            if (view == null) {
                ensureOverlay();
            } else if (detail != null) {
                detail.setText(message);
                detail.setVisibility(message.isEmpty() ? View.GONE : View.VISIBLE);
            }
            locked = true;
            expiresAt = System.currentTimeMillis() + timeout;
            main.removeCallbacks(expire);
            main.postDelayed(expire, timeout);
            service.onLockChanged(true);
        } else {
            removeLocked();
        }
        return state();
    }

    private JSONObject state() {
        JSONObject out = Json.obj();
        Json.put(out, "locked", locked);
        Json.put(out, "overlay", locked ? overlayType : JSONObject.NULL);
        if (locked) {
            Json.put(out, "expiresAt", expiresAt);
        }
        return out;
    }

    private void ensureOverlay() {
        RuntimeException accessibilityFailure = null;
        try {
            addOverlay(WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY, "accessibility");
            return;
        } catch (RuntimeException e) {
            accessibilityFailure = e;
            Log.w(TAG, "accessibility overlay rejected; trying application overlay", e);
        }
        if (Settings.canDrawOverlays(service)) {
            try {
                addOverlay(WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY, "application");
                return;
            } catch (RuntimeException e) {
                Log.w(TAG, "application overlay rejected", e);
            }
        }
        throw new UnsupportedOperationException(
                accessibilityFailure == null
                        ? "no overlay type available (grant Display over other apps)"
                        : "no overlay type available: " + accessibilityFailure.getClass().getSimpleName());
    }

    private void addOverlay(int type, String name) {
        WindowManager windows =
                (WindowManager) service.getSystemService(Context.WINDOW_SERVICE);
        if (windows == null) {
            throw new IllegalStateException("window manager unavailable");
        }
        FrameLayout root = buildView();
        WindowManager.LayoutParams params = new WindowManager.LayoutParams(
                WindowManager.LayoutParams.MATCH_PARENT,
                WindowManager.LayoutParams.MATCH_PARENT,
                type,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                        | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN
                        | WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
                PixelFormat.TRANSLUCENT);
        params.gravity = Gravity.TOP | Gravity.START;
        windows.addView(root, params);
        manager = windows;
        view = root;
        overlayType = name;
    }

    private FrameLayout buildView() {
        FrameLayout root = new FrameLayout(service);
        root.setBackgroundColor(Color.argb(224, 0, 0, 0));
        // The window must stay touchable so it consumes user input; every touch
        // is swallowed here instead of reaching the app underneath.
        root.setClickable(true);
        root.setFocusable(false);
        root.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View ignored) {
                // Consume taps outside the controls.
            }
        });

        LinearLayout column = new LinearLayout(service);
        column.setOrientation(LinearLayout.VERTICAL);
        column.setGravity(Gravity.CENTER);
        int pad = dp(28);
        column.setPadding(pad, pad, pad, pad);

        TextView title = new TextView(service);
        title.setText(DEFAULT_MESSAGE);
        title.setTextColor(Color.WHITE);
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 24);
        title.setGravity(Gravity.CENTER);
        column.addView(title);

        detail = new TextView(service);
        detail.setText(message);
        detail.setTextColor(Color.LTGRAY);
        detail.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16);
        detail.setGravity(Gravity.CENTER);
        detail.setVisibility(message.isEmpty() ? View.GONE : View.VISIBLE);
        LinearLayout.LayoutParams detailParams = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        detailParams.topMargin = dp(12);
        column.addView(detail, detailParams);

        Button unlock = new Button(service);
        unlock.setText("Unlock");
        unlock.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View ignored) {
                removeLocked();
            }
        });
        LinearLayout.LayoutParams unlockParams = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        unlockParams.topMargin = dp(28);
        column.addView(unlock, unlockParams);

        TextView hint = new TextView(service);
        hint.setText("Touches are blocked. Hardware Back and Home still work. "
                + "Unlock here, from the axbridge notification, or with `ax lock off`.");
        hint.setTextColor(Color.GRAY);
        hint.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        hint.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams hintParams = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        hintParams.topMargin = dp(18);
        column.addView(hint, hintParams);

        FrameLayout.LayoutParams columnParams = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.WRAP_CONTENT);
        columnParams.gravity = Gravity.CENTER;
        root.addView(column, columnParams);
        return root;
    }

    private void removeLocked() {
        boolean wasLocked = locked;
        main.removeCallbacks(expire);
        View current = view;
        view = null;
        detail = null;
        overlayType = null;
        locked = false;
        expiresAt = 0L;
        if (current != null && manager != null) {
            try {
                manager.removeViewImmediate(current);
            } catch (RuntimeException e) {
                Log.w(TAG, "cannot remove overlay view", e);
            }
        }
        manager = null;
        if (wasLocked) {
            service.onLockChanged(false);
        }
    }

    private int dp(int value) {
        return Math.round(TypedValue.applyDimension(
                TypedValue.COMPLEX_UNIT_DIP, value, service.getResources().getDisplayMetrics()));
    }
}
