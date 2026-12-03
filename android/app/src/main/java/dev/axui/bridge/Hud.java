package dev.axui.bridge;

import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.PixelFormat;
import android.graphics.drawable.GradientDrawable;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.text.TextUtils;
import android.util.DisplayMetrics;
import android.util.Log;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewConfiguration;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

import org.json.JSONObject;

import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * Small, non-blocking status window. Two modes share one overlay window:
 *
 * - run mode ({@code --hud}): "ax: text" plus the Abort button.
 * - badge mode (persistent): a compact "ax" pill with a dot that opens
 *   MainActivity on tap and can be dragged; its position is remembered.
 *
 * Only run mode counts as "shown": the passive badge must not keep the
 * accessibility event mask busy or make an unlock abort a run.
 *
 * All WindowManager work runs on the main thread; device ops may call from the
 * executor and block briefly for the result.
 */
final class Hud {
    private static final String TAG = "axbridge";
    static final long DEFAULT_TIMEOUT_MS = 600000L;
    static final long MAX_TIMEOUT_MS = 600000L;
    private static final int MAX_WIDTH_DP = 260;
    private static final String PREF_X = "badge_x";
    private static final String PREF_Y = "badge_y";
    private static final int COLOR_UNLOCKED = Color.rgb(76, 175, 80);
    private static final int COLOR_LOCKED = Color.rgb(251, 140, 0);
    /** Let SurfaceFlinger drop the overlay before a screenshot is taken. */
    private static final long HIDE_SETTLE_MS = 35L;

    private final AxService service;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final int touchSlop;
    private final Runnable expire = new Runnable() {
        @Override
        public void run() {
            collapseMain();
        }
    };

    private volatile LinearLayout root;
    private volatile TextView status;
    private volatile TextView badgeDot;
    private volatile Button abort;
    private volatile View view;
    private volatile WindowManager.LayoutParams params;
    private WindowManager manager;
    /** An explicit {@code --hud} run is active. */
    private volatile boolean runActive;
    /** Show the idle compact badge. */
    private volatile boolean persistent;
    private volatile String text = "";
    private volatile long expiresAt;

    Hud(AxService service) {
        this.service = service;
        this.touchSlop = ViewConfiguration.get(service).getScaledTouchSlop();
    }

    /** True only while an explicit HUD run is showing, never for the badge. */
    boolean isShown() {
        return runActive;
    }

    /**
     * Shows, refreshes or collapses the HUD. Every mutation is serialized on
     * the main thread; a non-main caller posts and waits so a successful
     * response means the window is actually installed (or gone).
     */
    JSONObject apply(final Boolean on, final String next, final long timeoutMs) {
        if (on == null) {
            return state();
        }
        if (Looper.myLooper() == Looper.getMainLooper()) {
            return applyMain(on, next, timeoutMs);
        }
        final JSONObject[] result = new JSONObject[1];
        final RuntimeException[] failure = new RuntimeException[1];
        final CountDownLatch latch = new CountDownLatch(1);
        main.post(new Runnable() {
            @Override
            public void run() {
                try {
                    result[0] = applyMain(on, next, timeoutMs);
                } catch (RuntimeException e) {
                    failure[0] = e;
                } finally {
                    latch.countDown();
                }
            }
        });
        try {
            if (!latch.await(5000L, TimeUnit.MILLISECONDS)) {
                throw new IllegalStateException("hud window manager did not respond within 5000 ms");
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("interrupted while updating the hud");
        }
        if (failure[0] != null) {
            throw failure[0];
        }
        if (result[0] == null) {
            throw new IllegalStateException("hud window manager returned no state");
        }
        return result[0];
    }

    /** Enables or disables the idle floating badge; safe from any thread. */
    void setPersistent(final boolean on) {
        runOnMain(new Runnable() {
            @Override
            public void run() {
                setPersistentMain(on);
            }
        });
    }

    /** Refreshes the badge indicator after a lock change; safe from any thread. */
    void onLockChanged(final boolean locked) {
        runOnMain(new Runnable() {
            @Override
            public void run() {
                onLockChangedMain(locked);
            }
        });
    }

    /** Re-clamps the badge after rotation/resize; safe from any thread. */
    void onConfigurationChanged() {
        runOnMain(new Runnable() {
            @Override
            public void run() {
                onConfigurationChangedMain();
            }
        });
    }

    private void onConfigurationChangedMain() {
        if (runActive) {
            return;
        }
        WindowManager.LayoutParams current = params;
        View anchor = root;
        if (current == null || anchor == null) {
            return;
        }
        current.gravity = Gravity.TOP | Gravity.LEFT;
        clampCompactPosition(current, anchor);
        updateLayout();
    }

    /**
     * Hides the overlay while a screenshot is captured and restores it on the
     * follow-up call. Returns true only when a visible overlay was hidden, so
     * the caller knows whether a restore is needed.
     */
    boolean setHiddenForScreenshot(final boolean hidden) {
        if (view == null) {
            return false;
        }
        final boolean[] changed = new boolean[1];
        final boolean[] cancelled = new boolean[1];
        final Object lock = new Object();
        Runnable task = new Runnable() {
            @Override
            public void run() {
                View current = view;
                if (current == null) {
                    return;
                }
                if (hidden) {
                    synchronized (lock) {
                        if (cancelled[0]) {
                            return;
                        }
                        changed[0] = true;
                        current.setVisibility(View.INVISIBLE);
                    }
                } else {
                    // A restore must always run: never cancel the visible call.
                    current.setVisibility(View.VISIBLE);
                }
            }
        };
        if (Looper.myLooper() == Looper.getMainLooper()) {
            task.run();
        } else {
            final CountDownLatch latch = new CountDownLatch(1);
            boolean posted = main.post(new Runnable() {
                @Override
                public void run() {
                    try {
                        task.run();
                    } finally {
                        latch.countDown();
                    }
                }
            });
            boolean completed = false;
            if (posted) {
                try {
                    completed = latch.await(2000L, TimeUnit.MILLISECONDS);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                }
            }
            if (!completed) {
                synchronized (lock) {
                    if (hidden) {
                        cancelled[0] = true;
                    }
                    return changed[0];
                }
            }
        }
        if (hidden && changed[0]) {
            try {
                Thread.sleep(HIDE_SETTLE_MS);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        }
        return hidden && changed[0];
    }

    /** Removes the overlay unconditionally; safe to call repeatedly. */
    void remove() {
        runOnMain(new Runnable() {
            @Override
            public void run() {
                removeWindowMain();
            }
        });
    }

    /** Replaces the status line with the abort notice; the window stays visible. */
    void aborting() {
        runOnMain(new Runnable() {
            @Override
            public void run() {
                if (!runActive) {
                    return;
                }
                text = "aborting\u2026";
                updateText();
            }
        });
    }

    private void runOnMain(Runnable task) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            task.run();
            return;
        }
        final CountDownLatch latch = new CountDownLatch(1);
        boolean posted = main.post(new Runnable() {
            @Override
            public void run() {
                try {
                    task.run();
                } finally {
                    latch.countDown();
                }
            }
        });
        if (!posted) {
            return;
        }
        try {
            latch.await(2000L, TimeUnit.MILLISECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    private void setPersistentMain(boolean on) {
        if (on && !service.accepting()) {
            return;
        }
        persistent = on;
        if (runActive) {
            return;
        }
        if (!on) {
            removeWindowMain();
            return;
        }
        if (view == null) {
            try {
                ensureOverlay();
            } catch (RuntimeException e) {
                persistent = false;
                Log.w(TAG, "cannot show the floating badge", e);
                throw e;
            }
        } else {
            updateMode();
            applyCompactPosition();
        }
    }

    private void onLockChangedMain(boolean locked) {
        if (runActive) {
            return;
        }
        TextView dot = badgeDot;
        if (dot != null) {
            dot.setTextColor(locked ? COLOR_LOCKED : COLOR_UNLOCKED);
        }
    }

    private JSONObject applyMain(Boolean on, String next, long timeoutMs) {
        if (on.booleanValue()) {
            if (!service.accepting()) {
                throw new IllegalStateException("accessibility service is stopping");
            }
            boolean wasRunActive = runActive;
            if (next != null) {
                text = next;
            }
            runActive = true;
            try {
                if (view == null) {
                    ensureOverlay();
                }
                updateMode();
                applyExpandedPosition();
            } catch (RuntimeException e) {
                runActive = wasRunActive;
                throw e;
            }
            long timeout = normalizeTimeout(timeoutMs);
            expiresAt = System.currentTimeMillis() + timeout;
            main.removeCallbacks(expire);
            main.postDelayed(expire, timeout);
            if (!wasRunActive) {
                service.onHudChanged(true);
            }
        } else {
            collapseMain();
        }
        return state();
    }

    /** Leaves run mode: back to the badge, or removes the window. */
    private void collapseMain() {
        if (!service.accepting()) {
            removeWindowMain();
            return;
        }
        boolean wasRunActive = runActive;
        runActive = false;
        text = "";
        expiresAt = 0L;
        main.removeCallbacks(expire);
        if (wasRunActive) {
            service.onHudChanged(false);
        }
        if (persistent) {
            if (view == null) {
                try {
                    ensureOverlay();
                } catch (RuntimeException e) {
                    Log.w(TAG, "cannot show the floating badge", e);
                }
            } else {
                updateMode();
                applyCompactPosition();
            }
        } else {
            removeWindowMain();
        }
    }

    private static long normalizeTimeout(long timeoutMs) {
        return timeoutMs < 1L ? DEFAULT_TIMEOUT_MS : Math.min(timeoutMs, MAX_TIMEOUT_MS);
    }

    private JSONObject state() {
        boolean active = runActive;
        JSONObject out = Json.obj();
        Json.put(out, "shown", active);
        if (active) {
            Json.put(out, "expiresAt", expiresAt);
        }
        Json.put(out, "persistent", persistent);
        return out;
    }

    private void updateText() {
        TextView current = status;
        if (current != null) {
            current.setText(runActive ? label() : "ax");
        }
    }

    private String label() {
        return text.isEmpty() ? "ax:" : "ax: " + text;
    }

    private void updateMode() {
        TextView labelView = status;
        if (labelView == null) {
            return;
        }
        boolean expanded = runActive;
        labelView.setText(expanded ? label() : "ax");
        TextView dot = badgeDot;
        if (dot != null) {
            dot.setVisibility(expanded ? View.GONE : View.VISIBLE);
            dot.setTextColor(service.lockActive() ? COLOR_LOCKED : COLOR_UNLOCKED);
        }
        Button button = abort;
        if (button != null) {
            button.setVisibility(expanded ? View.VISIBLE : View.GONE);
        }
    }

    private void applyExpandedPosition() {
        WindowManager.LayoutParams current = params;
        if (current == null) {
            return;
        }
        current.gravity = Gravity.TOP | Gravity.CENTER_HORIZONTAL;
        current.x = 0;
        current.y = dp(24);
        updateLayout();
    }

    private void applyCompactPosition() {
        WindowManager.LayoutParams current = params;
        if (current == null) {
            return;
        }
        current.gravity = Gravity.TOP | Gravity.LEFT;
        current.x = badgeX();
        current.y = badgeY();
        clampCompactPosition(current, root);
        updateLayout();
    }

    /** Keeps the compact badge fully on screen after a drag, rotation or resize. */
    private void clampCompactPosition(WindowManager.LayoutParams current, View anchor) {
        DisplayMetrics metrics = service.getResources().getDisplayMetrics();
        int width = anchor != null && anchor.getWidth() > 0 ? anchor.getWidth() : dp(56);
        int height = anchor != null && anchor.getHeight() > 0 ? anchor.getHeight() : dp(32);
        current.x = Math.max(0, Math.min(current.x, Math.max(0, metrics.widthPixels - width)));
        current.y = Math.max(0, Math.min(current.y, Math.max(0, metrics.heightPixels - height)));
    }

    private void updateLayout() {
        LinearLayout bar = root;
        WindowManager.LayoutParams current = params;
        if (bar == null || current == null || manager == null) {
            return;
        }
        try {
            manager.updateViewLayout(bar, current);
        } catch (RuntimeException e) {
            Log.w(TAG, "cannot position the hud", e);
        }
    }

    private int badgeX() {
        int value = prefs().getInt(PREF_X, Integer.MIN_VALUE);
        return value == Integer.MIN_VALUE ? dp(16) : value;
    }

    private int badgeY() {
        int value = prefs().getInt(PREF_Y, Integer.MIN_VALUE);
        return value == Integer.MIN_VALUE ? dp(120) : value;
    }

    private SharedPreferences prefs() {
        return service.getApplicationContext()
                .getSharedPreferences(AxService.PREFS_NAME, Context.MODE_PRIVATE);
    }

    private void ensureOverlay() {
        RuntimeException accessibilityFailure = null;
        try {
            addOverlay(WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY);
            return;
        } catch (RuntimeException e) {
            accessibilityFailure = e;
            Log.w(TAG, "accessibility hud rejected; trying application overlay", e);
        }
        if (Settings.canDrawOverlays(service)) {
            try {
                addOverlay(WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY);
                return;
            } catch (RuntimeException e) {
                Log.w(TAG, "application hud rejected", e);
            }
        }
        throw new UnsupportedOperationException(
                accessibilityFailure == null
                        ? "no overlay type available (grant Display over other apps)"
                        : "no overlay type available: "
                                + accessibilityFailure.getClass().getSimpleName());
    }

    private void addOverlay(int type) {
        WindowManager windows =
                (WindowManager) service.getSystemService(Context.WINDOW_SERVICE);
        if (windows == null) {
            throw new IllegalStateException("window manager unavailable");
        }
        LinearLayout bar = buildView();
        WindowManager.LayoutParams p = new WindowManager.LayoutParams(
                WindowManager.LayoutParams.WRAP_CONTENT,
                WindowManager.LayoutParams.WRAP_CONTENT,
                type,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                        | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
                PixelFormat.TRANSLUCENT);
        if (runActive) {
            p.gravity = Gravity.TOP | Gravity.CENTER_HORIZONTAL;
            p.x = 0;
            p.y = dp(24);
        } else {
            p.gravity = Gravity.TOP | Gravity.LEFT;
            p.x = badgeX();
            p.y = badgeY();
            clampCompactPosition(p, bar);
        }
        windows.addView(bar, p);
        manager = windows;
        params = p;
        root = bar;
        view = bar;
        updateMode();
    }

    private LinearLayout buildView() {
        LinearLayout bar = new LinearLayout(service);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        GradientDrawable background = new GradientDrawable();
        background.setColor(Color.argb(216, 32, 32, 32));
        background.setCornerRadius(dp(14));
        bar.setBackground(background);
        int padH = dp(10);
        int padV = dp(6);
        bar.setPadding(padH, padV, padH, padV);

        TextView current = new TextView(service);
        current.setText(label());
        current.setTextColor(Color.WHITE);
        current.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        current.setSingleLine(true);
        current.setEllipsize(TextUtils.TruncateAt.END);
        current.setMaxWidth(dp(MAX_WIDTH_DP));
        status = current;
        bar.addView(current, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT));

        TextView dot = new TextView(service);
        dot.setText("\u25CF");
        dot.setTextSize(TypedValue.COMPLEX_UNIT_SP, 10);
        dot.setTextColor(COLOR_UNLOCKED);
        dot.setVisibility(View.GONE);
        LinearLayout.LayoutParams dotParams = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT);
        dotParams.leftMargin = dp(4);
        badgeDot = dot;
        bar.addView(dot, dotParams);

        Button button = new Button(service);
        button.setText("Abort");
        button.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        button.setMinWidth(0);
        button.setMinimumWidth(0);
        button.setMinHeight(0);
        button.setMinimumHeight(0);
        button.setPadding(dp(10), dp(2), dp(10), dp(2));
        button.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View ignored) {
                service.requestAbort();
            }
        });
        LinearLayout.LayoutParams abortParams = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT);
        abortParams.leftMargin = dp(8);
        abort = button;
        bar.addView(button, abortParams);

        bar.setOnTouchListener(new View.OnTouchListener() {
            private float downX;
            private float downY;
            private int startX;
            private int startY;
            private boolean dragging;

            @Override
            public boolean onTouch(View touched, MotionEvent event) {
                if (runActive) {
                    return false;
                }
                WindowManager.LayoutParams current = params;
                if (current == null) {
                    return false;
                }
                switch (event.getActionMasked()) {
                    case MotionEvent.ACTION_DOWN:
                        downX = event.getRawX();
                        downY = event.getRawY();
                        startX = current.x;
                        startY = current.y;
                        dragging = false;
                        return true;
                    case MotionEvent.ACTION_MOVE:
                        float dx = event.getRawX() - downX;
                        float dy = event.getRawY() - downY;
                        if (!dragging && Math.hypot(dx, dy) > touchSlop) {
                            dragging = true;
                        }
                        if (dragging) {
                            moveBadge(startX + Math.round(dx), startY + Math.round(dy));
                        }
                        return true;
                    case MotionEvent.ACTION_UP:
                        if (dragging) {
                            persistBadgePosition();
                        } else {
                            openMainActivity();
                        }
                        dragging = false;
                        return true;
                    case MotionEvent.ACTION_CANCEL:
                        if (dragging) {
                            persistBadgePosition();
                        }
                        dragging = false;
                        return true;
                    default:
                        return false;
                }
            }
        });
        return bar;
    }

    private void moveBadge(int x, int y) {
        WindowManager.LayoutParams current = params;
        if (current == null) {
            return;
        }
        current.x = x;
        current.y = y;
        clampCompactPosition(current, root);
        updateLayout();
    }

    private void persistBadgePosition() {
        WindowManager.LayoutParams current = params;
        if (current == null) {
            return;
        }
        prefs().edit().putInt(PREF_X, current.x).putInt(PREF_Y, current.y).apply();
    }

    private void openMainActivity() {
        try {
            Intent intent = new Intent(service, MainActivity.class);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            service.startActivity(intent);
        } catch (RuntimeException e) {
            Log.w(TAG, "cannot open MainActivity from the badge", e);
        }
    }

    private void removeWindowMain() {
        boolean wasRunActive = runActive;
        runActive = false;
        text = "";
        expiresAt = 0L;
        main.removeCallbacks(expire);
        View current = view;
        WindowManager windows = manager;
        try {
            if (current != null && windows != null) {
                windows.removeViewImmediate(current);
            }
        } catch (RuntimeException e) {
            Log.w(TAG, "cannot remove hud view", e);
        } finally {
            view = null;
            manager = null;
            root = null;
            status = null;
            badgeDot = null;
            abort = null;
            params = null;
        }
        if (wasRunActive) {
            service.onHudChanged(false);
        }
    }

    private int dp(int value) {
        return Math.round(TypedValue.applyDimension(
                TypedValue.COMPLEX_UNIT_DIP, value, service.getResources().getDisplayMetrics()));
    }
}
