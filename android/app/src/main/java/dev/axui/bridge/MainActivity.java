package dev.axui.bridge;

import android.Manifest;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Typeface;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

/** Plain programmatic UI: service status, token, endpoint, and setup steps. */
public final class MainActivity extends Activity {
    private static final int CONNECTED = Color.rgb(27, 94, 32);
    private static final int DISCONNECTED = Color.rgb(183, 28, 28);
    private static final int LOCKED = Color.rgb(230, 81, 0);
    private static final int MUTED = Color.rgb(97, 97, 97);
    private static final int REQUEST_NOTIFICATIONS = 1001;

    private final Handler handler = new Handler(Looper.getMainLooper());
    private final Runnable refresh = new Runnable() {
        @Override
        public void run() {
            updateStatus();
            handler.postDelayed(this, 1000L);
        }
    };

    private TokenStore tokens;
    private LinearLayout root;
    private TextView statusView;
    private TextView overlayView;
    private TextView lockView;
    private TextView tokenView;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        tokens = new TokenStore(this);
        buildUi();
        ensureNotificationPermission();
    }

    /** API 33+: the foreground notification is optional; a denial must not break anything. */
    private void ensureNotificationPermission() {
        if (Build.VERSION.SDK_INT < 33
                || checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                        == PackageManager.PERMISSION_GRANTED) {
            return;
        }
        try {
            requestPermissions(new String[] {Manifest.permission.POST_NOTIFICATIONS},
                    REQUEST_NOTIFICATIONS);
        } catch (RuntimeException e) {
            // No activity result handler: a failure here only hides the notification.
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        updateStatus();
        handler.removeCallbacks(refresh);
        handler.postDelayed(refresh, 1000L);
    }

    @Override
    protected void onPause() {
        handler.removeCallbacks(refresh);
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        handler.removeCallbacks(refresh);
        super.onDestroy();
    }

    private void buildUi() {
        ScrollView scroll = new ScrollView(this);
        root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(dp(24), dp(28), dp(24), dp(28));
        root.setBackgroundColor(Color.WHITE);
        scroll.addView(root, new ScrollView.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        TextView title = new TextView(this);
        title.setText(R.string.app_name);
        title.setTextSize(28f);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        title.setTextColor(Color.BLACK);
        add(title, 0);

        statusView = new TextView(this);
        statusView.setTextSize(17f);
        add(statusView, 20);

        TextView hint = new TextView(this);
        hint.setText(R.string.status_hint);
        hint.setTextSize(14f);
        hint.setTextColor(MUTED);
        add(hint, 6);

        overlayView = new TextView(this);
        overlayView.setTextSize(15f);
        add(overlayView, 8);

        lockView = new TextView(this);
        lockView.setTextSize(15f);
        add(lockView, 8);

        Button lockButton = new Button(this);
        lockButton.setAllCaps(false);
        lockButton.setText("Block input (1 min)");
        lockButton.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View view) {
                sendLockIntent(AxService.ACTION_LOCK_INPUT);
            }
        });
        add(lockButton, 10);

        Button unlockButton = new Button(this);
        unlockButton.setAllCaps(false);
        unlockButton.setText("Unlock input");
        unlockButton.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View view) {
                sendLockIntent(AxService.ACTION_UNLOCK_INPUT);
            }
        });
        add(unlockButton, 6);

        TextView testLabel = new TextView(this);
        testLabel.setText("Test input");
        testLabel.setTextSize(15f);
        testLabel.setTextColor(MUTED);
        add(testLabel, 18);

        EditText testInput = new EditText(this);
        testInput.setContentDescription("selftest-input");
        testInput.setHint("type here");
        testInput.setTextSize(16f);
        add(testInput, 4);

        TextView tokenLabel = new TextView(this);
        tokenLabel.setText(R.string.token_label);
        tokenLabel.setTextSize(15f);
        tokenLabel.setTextColor(MUTED);
        add(tokenLabel, 26);

        tokenView = new TextView(this);
        tokenView.setTextSize(22f);
        tokenView.setTypeface(Typeface.MONOSPACE);
        tokenView.setTextColor(Color.BLACK);
        tokenView.setTextIsSelectable(true);
        tokenView.setText(tokens.get());
        add(tokenView, 4);

        Button copy = new Button(this);
        copy.setAllCaps(false);
        copy.setText(R.string.copy);
        copy.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View view) {
                copyToken();
            }
        });
        add(copy, 10);

        TextView endpointLabel = new TextView(this);
        endpointLabel.setText(R.string.endpoint_label);
        endpointLabel.setTextSize(15f);
        endpointLabel.setTextColor(MUTED);
        add(endpointLabel, 26);

        TextView endpoint = new TextView(this);
        endpoint.setText("http://127.0.0.1:9318");
        endpoint.setTextSize(16f);
        endpoint.setTypeface(Typeface.MONOSPACE);
        endpoint.setTextColor(Color.BLACK);
        add(endpoint, 4);

        Button settings = new Button(this);
        settings.setAllCaps(false);
        settings.setText(R.string.open_settings);
        settings.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View view) {
                openAccessibilitySettings();
            }
        });
        add(settings, 26);

        Button overlay = new Button(this);
        overlay.setAllCaps(false);
        overlay.setText("Allow launching apps");
        overlay.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View view) {
                openOverlaySettings();
            }
        });
        add(overlay, 10);

        TextView stopNote = new TextView(this);
        stopNote.setText("Stop automation: tap Stop on the axbridge notification, or turn axbridge off in Accessibility settings.");
        stopNote.setTextSize(15f);
        stopNote.setTextColor(MUTED);
        stopNote.setLineSpacing(dp(4), 1f);
        add(stopNote, 24);

        TextView setup = new TextView(this);
        setup.setText(R.string.setup_text);
        setup.setTextSize(15f);
        setup.setTextColor(MUTED);
        setup.setLineSpacing(dp(4), 1f);
        add(setup, 24);

        setContentView(scroll);
    }

    private void updateStatus() {
        AxService service = AxService.get();
        boolean connected = service != null;
        statusView.setText(connected ? R.string.status_on : R.string.status_off);
        statusView.setTextColor(connected ? CONNECTED : DISCONNECTED);
        String token = tokens.get();
        if (!token.contentEquals(tokenView.getText())) {
            tokenView.setText(token);
        }
        boolean overlays = Settings.canDrawOverlays(this);
        overlayView.setText(overlays ? "Overlay: granted" : "Overlay: not granted");
        overlayView.setTextColor(overlays ? CONNECTED : DISCONNECTED);
        boolean locked = connected && service.lockActive();
        lockView.setText(locked ? "Input: locked" : "Input: not locked");
        lockView.setTextColor(locked ? LOCKED : MUTED);
    }

    /**
     * Sends an app-scoped, permission-guarded control broadcast to the running
     * service. With the service off the button only shows a toast. A lock that
     * the service refuses (for example no usable overlay) is only logged; the
     * status line simply refreshes back to "Input: not locked".
     */
    private void sendLockIntent(String action) {
        if (AxService.get() == null) {
            Toast.makeText(this, "service not running", Toast.LENGTH_SHORT).show();
            return;
        }
        Intent intent = new Intent(action);
        intent.setPackage(getPackageName());
        sendBroadcast(intent, AxService.CONTROL_PERMISSION);
        handler.postDelayed(new Runnable() {
            @Override
            public void run() {
                updateStatus();
            }
        }, 200L);
    }

    private void copyToken() {
        ClipboardManager clipboard =
                (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
        if (clipboard == null) {
            return;
        }
        clipboard.setPrimaryClip(ClipData.newPlainText("axbridge token", tokens.get()));
        Toast.makeText(this, R.string.copied, Toast.LENGTH_SHORT).show();
    }

    private void openAccessibilitySettings() {
        try {
            startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS));
        } catch (ActivityNotFoundException e) {
            Toast.makeText(this, R.string.status_hint, Toast.LENGTH_LONG).show();
        }
    }

    private void openOverlaySettings() {
        try {
            Intent intent = new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                    Uri.parse("package:" + getPackageName()));
            startActivity(intent);
        } catch (ActivityNotFoundException | SecurityException e) {
            Toast.makeText(this, "Cannot open overlay settings", Toast.LENGTH_LONG).show();
        }
    }

    private void add(View view, int topMarginDp) {
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        params.topMargin = dp(topMarginDp);
        root.addView(view, params);
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }
}
