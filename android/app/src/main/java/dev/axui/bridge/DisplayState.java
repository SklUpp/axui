package dev.axui.bridge;

import android.content.Context;
import android.content.pm.PackageManager;
import android.graphics.Rect;
import android.os.Build;
import android.util.DisplayMetrics;
import android.view.Display;
import android.view.WindowManager;

import org.json.JSONObject;

/** Current display metrics, rotation and (best-effort) fold state. */
final class DisplayState {
    final int width;
    final int height;
    final int rotation;
    final float density;

    private DisplayState(int width, int height, int rotation, float density) {
        this.width = width;
        this.height = height;
        this.rotation = rotation;
        this.density = density;
    }

    /**
     * Window metrics on API 30+ (the current app window), DisplayMetrics before
     * that or when the window manager cannot answer. Both include the full
     * screen for an accessibility service.
     */
    static DisplayState read(Context context) {
        int width = 0;
        int height = 0;
        float density = 0f;
        if (Build.VERSION.SDK_INT >= 30) {
            try {
                WindowManager manager =
                        (WindowManager) context.getSystemService(Context.WINDOW_SERVICE);
                if (manager != null) {
                    WindowMetricsHolder metrics = new WindowMetricsHolder(manager);
                    width = metrics.width;
                    height = metrics.height;
                    density = metrics.density;
                }
            } catch (RuntimeException ignored) {
                // Fall back to DisplayMetrics below.
            }
        }
        if (width <= 0 || height <= 0 || density <= 0f) {
            try {
                DisplayMetrics metrics = context.getResources().getDisplayMetrics();
                if (width <= 0) {
                    width = metrics.widthPixels;
                }
                if (height <= 0) {
                    height = metrics.heightPixels;
                }
                if (density <= 0f) {
                    density = metrics.density;
                }
            } catch (RuntimeException ignored) {
                // Keep the zeroes when metrics are unavailable.
            }
        }
        return new DisplayState(width, height, rotation(context), density);
    }

    static int rotation(Context context) {
        try {
            WindowManager manager =
                    (WindowManager) context.getSystemService(Context.WINDOW_SERVICE);
            if (manager != null) {
                Display display = manager.getDefaultDisplay();
                if (display != null) {
                    return display.getRotation();
                }
            }
        } catch (RuntimeException ignored) {
            // Fall back to 0 below.
        }
        return 0;
    }

    /**
     * The public SDK exposes no hinge posture to an AccessibilityService. A
     * foldable can still be identified by its hinge sensor; posture stays
     * unknown so callers treat the value as advisory.
     */
    static String fold(Context context) {
        if (Build.VERSION.SDK_INT < 30) {
            return "unknown";
        }
        try {
            PackageManager manager = context.getPackageManager();
            if (manager != null && manager.hasSystemFeature("android.hardware.sensor.hinge_angle")) {
                return "foldable";
            }
        } catch (RuntimeException ignored) {
            // Best effort only.
        }
        return "unknown";
    }

    /** Configuration event payload. */
    JSONObject configuration(Context context) {
        JSONObject out = Json.obj();
        Json.put(out, "width", width);
        Json.put(out, "height", height);
        Json.put(out, "rotation", rotation);
        Json.put(out, "density", density);
        Json.put(out, "fold", fold(context));
        return out;
    }

    /** Stable key folded into the tree hash so `since` cannot survive a rotation. */
    String key() {
        return width + "x" + height + "@" + rotation + ":" + density;
    }

    /**
     * Isolates the API 30 WindowMetrics call so the class still loads on API 26
     * (the verifier would reject an unconditional reference).
     */
    private static final class WindowMetricsHolder {
        final int width;
        final int height;
        final float density;

        WindowMetricsHolder(WindowManager manager) {
            android.view.WindowMetrics metrics = manager.getCurrentWindowMetrics();
            Rect bounds = metrics.getBounds();
            width = bounds.width();
            height = bounds.height();
            density = metrics.getDensity();
        }
    }
}
