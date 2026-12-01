package dev.axui.bridge;

import android.content.Context;
import android.graphics.Color;
import android.graphics.PixelFormat;
import android.graphics.drawable.GradientDrawable;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.text.TextUtils;
import android.util.Log;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

import org.json.JSONObject;

import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * Small, non-blocking status window with an Abort button. It is separate from
 * {@link OverlayLock}: the HUD only occupies its own wrapped bounds, so taps
 * outside it reach the app normally.
 *
 * All WindowManager work runs on the main thread; device ops may call from the
 * executor and block briefly for the result.
 */
final class Hud {
    private static final String TAG = "axbridge";
    static final long DEFAULT_TIMEOUT_MS = 600000L;
    static final long MAX_TIMEOUT_MS = 600000L;
    private static final int MAX_WIDTH_DP = 260;

    private final AxService service;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Runnable expire = new Runnable() {
        @Override
        public void run() {
            removeShown();
        }
    };

    private volatile View view;
    private volatile TextView status;
    private WindowManager manager;
    private volatile boolean shown;
    private volatile String text = "";
    private volatile long expiresAt;

    Hud(AxService service) {
        this.service = service;
    }

    boolean isShown() {
        return shown;
    }

    /**
     * Shows, refreshes or removes the HUD. Every mutation is serialized on the
     * main thread; a non-main caller posts and waits so a successful response
     * means the window is actually installed (or gone).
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

    /** Removes the HUD from any thread; safe to call repeatedly. */
    void remove() {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            removeShown();
        } else {
            main.post(new Runnable() {
                @Override
                public void run() {
                    removeShown();
                }
            });
        }
    }

    /** Replaces the status line with the abort notice; the window stays visible. */
    void aborting() {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            showAbortingMain();
        } else {
            main.post(new Runnable() {
                @Override
                public void run() {
                    showAbortingMain();
                }
            });
        }
    }

    private void showAbortingMain() {
        if (!shown) {
            return;
        }
        text = "aborting\u2026";
        updateText();
    }

    private JSONObject applyMain(Boolean on, String next, long timeoutMs) {
        if (on.booleanValue()) {
            if (!service.accepting()) {
                throw new IllegalStateException("accessibility service is stopping");
            }
            boolean wasShown = shown;
            if (next != null) {
                text = next;
            }
            if (view == null) {
                ensureOverlay();
            } else {
                updateText();
            }
            long timeout = normalizeTimeout(timeoutMs);
            expiresAt = System.currentTimeMillis() + timeout;
            shown = true;
            main.removeCallbacks(expire);
            main.postDelayed(expire, timeout);
            if (!wasShown) {
                service.onHudChanged(true);
            }
        } else {
            removeShown();
        }
        return state();
    }

    private static long normalizeTimeout(long timeoutMs) {
        return timeoutMs < 1L ? DEFAULT_TIMEOUT_MS : Math.min(timeoutMs, MAX_TIMEOUT_MS);
    }

    private JSONObject state() {
        boolean nowShown = shown;
        long expiry = expiresAt;
        JSONObject out = Json.obj();
        Json.put(out, "shown", nowShown);
        if (nowShown) {
            Json.put(out, "expiresAt", expiry);
        }
        return out;
    }

    private void updateText() {
        TextView current = status;
        if (current != null) {
            current.setText(label());
        }
    }

    private String label() {
        return text.isEmpty() ? "ax:" : "ax: " + text;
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
        LinearLayout root = buildView();
        WindowManager.LayoutParams params = new WindowManager.LayoutParams(
                WindowManager.LayoutParams.WRAP_CONTENT,
                WindowManager.LayoutParams.WRAP_CONTENT,
                type,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                        | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
                PixelFormat.TRANSLUCENT);
        params.gravity = Gravity.TOP | Gravity.CENTER_HORIZONTAL;
        params.y = dp(24);
        windows.addView(root, params);
        manager = windows;
        view = root;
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

        Button abort = new Button(service);
        abort.setText("Abort");
        abort.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        abort.setMinWidth(0);
        abort.setMinimumWidth(0);
        abort.setMinHeight(0);
        abort.setMinimumHeight(0);
        abort.setPadding(dp(10), dp(2), dp(10), dp(2));
        abort.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View ignored) {
                service.requestAbort();
            }
        });
        LinearLayout.LayoutParams abortParams = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT);
        abortParams.leftMargin = dp(8);
        bar.addView(abort, abortParams);
        return bar;
    }

    private void removeShown() {
        boolean wasShown = shown;
        shown = false;
        text = "";
        main.removeCallbacks(expire);
        View current = view;
        view = null;
        status = null;
        expiresAt = 0L;
        if (current != null && manager != null) {
            try {
                manager.removeViewImmediate(current);
            } catch (RuntimeException e) {
                Log.w(TAG, "cannot remove hud view", e);
            }
        }
        manager = null;
        if (wasShown) {
            service.onHudChanged(false);
        }
    }

    private int dp(int value) {
        return Math.round(TypedValue.applyDimension(
                TypedValue.COMPLEX_UNIT_DIP, value, service.getResources().getDisplayMetrics()));
    }
}
