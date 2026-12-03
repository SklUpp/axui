package dev.axui.bridge;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.Dialog;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.DialogInterface;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Typeface;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.HorizontalScrollView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

/** Plain programmatic UI: service status, token, endpoint, and setup steps. */
public final class MainActivity extends Activity {
    private ScrollView nestedScroll;
    private HorizontalScrollView nestedHorizontal;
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
    private Button badgeButton;
    private TextView tokenView;
    private LinearLayout fixtures;
    private TextView nestedResult;
    private TextView trapResult;
    private TextView zeroResult;
    private TextView overlayResult;
    private TextView guardResult;
    private Dialog sheet;
    private AlertDialog guard;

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
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions,
                                           int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode != REQUEST_NOTIFICATIONS
                || grantResults.length == 0
                || grantResults[0] != PackageManager.PERMISSION_GRANTED
                || AxService.get() == null) {
            return;
        }
        try {
            startService(new Intent(this, AxService.class)
                    .setAction(AxService.ACTION_REPOST));
        } catch (RuntimeException e) {
            // Best effort: the ongoing notification returns on the next start.
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        resetFixtures();
        updateStatus();
        handler.removeCallbacks(refresh);
        handler.postDelayed(refresh, 1000L);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        resetFixtures();
    }

    @Override
    protected void onPause() {
        handler.removeCallbacks(refresh);
        if (sheet != null) {
            sheet.dismiss();
            sheet = null;
        }
        if (guard != null) {
            guard.dismiss();
            guard = null;
        }
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        handler.removeCallbacks(refresh);
        if (sheet != null) {
            sheet.dismiss();
            sheet = null;
        }
        if (guard != null) {
            guard.dismiss();
            guard = null;
        }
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

        badgeButton = new Button(this);
        badgeButton.setAllCaps(false);
        badgeButton.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View view) {
                boolean next = !badgeEnabled();
                prefs().edit().putBoolean(AxService.PREF_FLOATING_BADGE, next).apply();
                setBadgeLabel();
                AxService service = AxService.get();
                if (service == null) {
                    return;
                }
                Intent intent = new Intent(AxService.ACTION_SET_BADGE);
                intent.putExtra(AxService.EXTRA_BADGE_ENABLED, next);
                intent.setPackage(getPackageName());
                sendBroadcast(intent, AxService.CONTROL_PERMISSION);
            }
        });
        add(badgeButton, 6);
        setBadgeLabel();

        Button settings = new Button(this);
        settings.setAllCaps(false);
        settings.setText(R.string.open_settings);
        settings.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View view) {
                openAccessibilitySettings();
            }
        });
        add(settings, 14);

        Button overlay = new Button(this);
        overlay.setAllCaps(false);
        overlay.setText("Allow launching apps");
        overlay.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View view) {
                openOverlaySettings();
            }
        });
        add(overlay, 6);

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

        addTestFixtures();

        setContentView(scroll);
    }

    /**
     * Deterministic, dependency-free targets for the device benchmark. The
     * "Test fixtures" header and toggle are always visible at the bottom of the
     * page; only the controls start collapsed, so normal use is unchanged.
     * Results reset in onResume/onNewIntent so bench launches are repeatable.
     */
    private void addTestFixtures() {
        TextView section = new TextView(this);
        section.setText("Test fixtures");
        section.setTextSize(15f);
        section.setTextColor(MUTED);
        add(section, 28);

        final Button toggle = new Button(this);
        toggle.setAllCaps(false);
        toggle.setText("Show test fixtures");
        add(toggle, 4);

        fixtures = new LinearLayout(this);
        fixtures.setOrientation(LinearLayout.VERTICAL);
        fixtures.setVisibility(View.GONE);
        root.addView(fixtures, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        toggle.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View view) {
                boolean show = fixtures.getVisibility() != View.VISIBLE;
                fixtures.setVisibility(show ? View.VISIBLE : View.GONE);
                toggle.setText(show ? "Hide test fixtures" : "Show test fixtures");
            }
        });

        addFixtureLabel("Fixture nested area");
        ScrollView nested = new ScrollView(this);
        nestedScroll = nested;
        nested.setBackgroundColor(Color.rgb(238, 238, 238));
        nested.setPadding(dp(8), dp(8), dp(8), dp(8));
        LinearLayout nestedContent = new LinearLayout(this);
        nestedContent.setOrientation(LinearLayout.VERTICAL);
        for (int row = 1; row <= 6; row++) {
            TextView label = new TextView(this);
            label.setText("Nested row " + row);
            label.setTextSize(14f);
            label.setPadding(dp(4), dp(14), dp(4), dp(14));
            nestedContent.addView(label);
        }
        HorizontalScrollView horizontal = new HorizontalScrollView(this);
        nestedHorizontal = horizontal;
        LinearLayout items = new LinearLayout(this);
        items.setOrientation(LinearLayout.HORIZONTAL);
        for (int item = 1; item <= 10; item++) {
            Button button = new Button(this);
            button.setAllCaps(false);
            button.setText("Nested item " + item);
            items.addView(button);
        }
        Button nestedTarget = new Button(this);
        nestedTarget.setAllCaps(false);
        nestedTarget.setText("Nested target");
        nestedTarget.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View view) {
                nestedResult.setText("Nested result: clicked");
            }
        });
        items.addView(nestedTarget);
        horizontal.addView(items, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        nestedContent.addView(horizontal, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        nested.addView(nestedContent, new ScrollView.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        LinearLayout.LayoutParams nestedParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(240));
        nestedParams.topMargin = dp(6);
        fixtures.addView(nested, nestedParams);
        nestedResult = addFixtureLabel("Nested result: idle");

        addFixtureLabel("Zero-size hit area");
        LinearLayout zeroRow = new LinearLayout(this);
        zeroRow.setOrientation(LinearLayout.HORIZONTAL);
        zeroRow.setGravity(Gravity.CENTER_VERTICAL);
        View trap = new View(this);
        trap.setContentDescription("fixture-trap-zero");
        trap.setClickable(true);
        trap.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View view) {
                trapResult.setText("Zero trap: fired");
            }
        });
        zeroRow.addView(trap, new LinearLayout.LayoutParams(1, 1));
        Button zeroTarget = new Button(this);
        zeroTarget.setAllCaps(false);
        zeroTarget.setText("Zero-size real target");
        zeroTarget.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View view) {
                zeroResult.setText("Zero result: real clicked");
            }
        });
        zeroRow.addView(zeroTarget);
        addFixtureView(zeroRow, 6);
        trapResult = addFixtureLabel("Zero trap: idle");
        zeroResult = addFixtureLabel("Zero result: idle");

        addFixtureLabel("Dialog guard area");
        Button guardTrigger = new Button(this);
        guardTrigger.setAllCaps(false);
        guardTrigger.setText("Guard trigger");
        guardTrigger.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View view) {
                showGuardDialog();
            }
        });
        addFixtureView(guardTrigger, 6);
        guardResult = addFixtureLabel("Guard result: idle");
        Button guardContinue = new Button(this);
        guardContinue.setAllCaps(false);
        guardContinue.setText("Guard continue");
        guardContinue.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View view) {
                guardResult.setText("Guard result: done");
            }
        });
        addFixtureView(guardContinue, 6);

        // Keep the overlay fixture last: the bottom-anchored sheet covers the
        // bottom of the page, demonstrating window layering (not geometry).
        addFixtureLabel("Covering sheet area");
        Button openSheet = new Button(this);
        openSheet.setAllCaps(false);
        openSheet.setText("Open covering sheet");
        openSheet.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View view) {
                showCoveringSheet();
            }
        });
        addFixtureView(openSheet, 6);
        overlayResult = addFixtureLabel("Overlay result: idle");
        Button covered = new Button(this);
        covered.setAllCaps(false);
        covered.setText("Covered action");
        covered.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View view) {
                overlayResult.setText("Overlay result: covered clicked");
            }
        });
        addFixtureView(covered, 6);
    }

    private TextView addFixtureLabel(String text) {
        TextView label = new TextView(this);
        label.setText(text);
        label.setTextSize(15f);
        label.setTextColor(Color.BLACK);
        addFixtureView(label, 10);
        return label;
    }

    private void addFixtureView(View view, int topMarginDp) {
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        params.topMargin = dp(topMarginDp);
        fixtures.addView(view, params);
    }

    /**
     * Bench launches reuse this singleTop activity, so result labels must return
     * to a known state; onResume/onNewIntent call this before any fixture task.
     */
    private void resetFixtures() {
        if (nestedResult != null) {
            nestedResult.setText("Nested result: idle");
        }
        if (trapResult != null) {
            trapResult.setText("Zero trap: idle");
        }
        if (zeroResult != null) {
            zeroResult.setText("Zero result: idle");
        }
        if (overlayResult != null) {
            overlayResult.setText("Overlay result: idle");
        }
        if (guardResult != null) {
            guardResult.setText("Guard result: idle");
        }
        if (sheet != null) {
            sheet.dismiss();
            sheet = null;
        }
        if (guard != null) {
            guard.dismiss();
            guard = null;
        }
        if (nestedScroll != null) {
            nestedScroll.scrollTo(0, 0);
        }
        if (nestedHorizontal != null) {
            nestedHorizontal.scrollTo(0, 0);
        }
    }

    /** Bottom-anchored sheet; it proves window layering, not exact geometry. */
    private void showCoveringSheet() {
        if (sheet != null) {
            return;
        }
        final Dialog dialog = new Dialog(this);
        dialog.setTitle("Fixture sheet");
        LinearLayout content = new LinearLayout(this);
        content.setOrientation(LinearLayout.VERTICAL);
        content.setPadding(dp(24), dp(16), dp(24), dp(24));
        content.setBackgroundColor(Color.WHITE);
        TextView note = new TextView(this);
        note.setText("Covering fixture sheet");
        note.setTextSize(16f);
        note.setTextColor(Color.BLACK);
        content.addView(note);
        Button control = new Button(this);
        control.setAllCaps(false);
        control.setText("Sheet control");
        control.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View view) {
                overlayResult.setText("Overlay result: sheet handled");
                dialog.dismiss();
            }
        });
        content.addView(control);
        dialog.setContentView(content);
        Window window = dialog.getWindow();
        if (window != null) {
            window.setGravity(Gravity.BOTTOM);
            window.setTitle("Fixture sheet");
            window.clearFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND);
        }
        sheet = dialog;
        dialog.setOnDismissListener(new DialogInterface.OnDismissListener() {
            @Override
            public void onDismiss(DialogInterface ignored) {
                sheet = null;
            }
        });
        dialog.show();
        if (window != null) {
            window.setLayout(WindowManager.LayoutParams.MATCH_PARENT,
                    WindowManager.LayoutParams.WRAP_CONTENT);
        }
    }

    /** Guard dialog that must be dismissed before the scenario can finish. */
    private void showGuardDialog() {
        AlertDialog dialog = new AlertDialog.Builder(this)
                .setTitle("Fixture guard")
                .setMessage("Dismiss this guard dialog to continue.")
                .setCancelable(false)
                .setPositiveButton("Got it", new DialogInterface.OnClickListener() {
                    @Override
                    public void onClick(DialogInterface ignored, int which) {
                        guardResult.setText("Guard result: cleared");
                    }
                })
                .create();
        dialog.setOnDismissListener(new DialogInterface.OnDismissListener() {
            @Override
            public void onDismiss(DialogInterface ignored) {
                guard = null;
            }
        });
        guard = dialog;
        dialog.show();
    }

    private void updateStatus() {
        AxService service = AxService.get();
        boolean connected = service != null;
        setStatusText(statusView,
                getString(connected ? R.string.status_on : R.string.status_off),
                connected ? CONNECTED : DISCONNECTED);
        String token = tokens.get();
        if (!TextUtils.equals(tokenView.getText(), token)) {
            tokenView.setText(token);
        }
        boolean overlays = Settings.canDrawOverlays(this);
        setStatusText(overlayView,
                overlays ? "Overlay: granted" : "Overlay: not granted",
                overlays ? CONNECTED : DISCONNECTED);
        boolean locked = connected && service.lockActive();
        setStatusText(lockView,
                locked ? "Input: locked" : "Input: not locked",
                locked ? LOCKED : MUTED);
        setBadgeLabel();
    }

    private void setBadgeLabel() {
        if (badgeButton == null) {
            return;
        }
        String label = badgeEnabled() ? "Floating badge: On" : "Floating badge: Off";
        if (!TextUtils.equals(badgeButton.getText(), label)) {
            badgeButton.setText(label);
        }
    }

    private boolean badgeEnabled() {
        return prefs().getBoolean(AxService.PREF_FLOATING_BADGE, false);
    }

    private SharedPreferences prefs() {
        return getSharedPreferences(AxService.PREFS_NAME, Context.MODE_PRIVATE);
    }

    private static void setStatusText(TextView view, CharSequence text, int color) {
        if (!TextUtils.equals(view.getText(), text)) {
            view.setText(text);
        }
        if (view.getCurrentTextColor() != color) {
            view.setTextColor(color);
        }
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
            // Separate task: returning from Settings must not strand MainActivity under it,
            // and later `launch` calls bring the bridge task forward normally.
            startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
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
