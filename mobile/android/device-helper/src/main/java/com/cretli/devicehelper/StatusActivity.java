package com.cretli.devicehelper;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.content.res.ColorStateList;
import android.net.ConnectivityManager;
import android.net.LinkAddress;
import android.net.LinkProperties;
import android.net.Network;
import android.os.Build;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import java.net.Inet4Address;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

public final class StatusActivity extends Activity {
    /** Indexed by the {@link KeepAwake} mode. */
    static final int[] AWAKE_LABELS = {R.string.awake_off, R.string.awake_charging, R.string.awake_always};

    private Config config;
    private LinearLayout body;
    private boolean expanded;
    private boolean disabling;
    private int revision;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        config = new Config(this);
        body = column();
        int width = Math.min(640, getResources().getConfiguration().screenWidthDp);
        ScrollView scroll = new ScrollView(this);
        scroll.setFitsSystemWindows(true);
        scroll.addView(body, new FrameLayout.LayoutParams(dp(width), -2, Gravity.CENTER_HORIZONTAL));
        setContentView(scroll);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            requestPermissions(new String[] {android.Manifest.permission.POST_NOTIFICATIONS}, 1);
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        HelperService.start(this);
        refresh();
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private LinearLayout column() {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setPadding(dp(16), dp(12), dp(16), dp(12));
        return box;
    }

    private GradientDrawable surface(int color, int radius) {
        GradientDrawable shape = new GradientDrawable();
        shape.setColor(getColor(color));
        shape.setCornerRadius(dp(radius));
        return shape;
    }

    private TextView text(LinearLayout parent, String label, int size, int color, boolean bold) {
        TextView view = new TextView(this);
        view.setText(label);
        view.setTextSize(size);
        view.setTextColor(getColor(color));
        if (bold) view.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        parent.addView(view);
        return view;
    }

    private void append(LinearLayout parent, View view) {
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(-1, -2);
        params.topMargin = dp(8);
        parent.addView(view, params);
    }

    private LinearLayout row(LinearLayout parent, int icon, int color, int background) {
        LinearLayout row = new LinearLayout(this);
        row.setGravity(Gravity.CENTER_VERTICAL);
        ImageView image = new ImageView(this);
        image.setImageResource(icon);
        image.setColorFilter(getColor(color));
        image.setBackground(surface(background, 12));
        image.setPadding(dp(9), dp(9), dp(9), dp(9));
        image.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        row.addView(image, dp(40), dp(40));
        LinearLayout labels = column();
        labels.setPadding(dp(12), 0, 0, 0);
        row.addView(labels, new LinearLayout.LayoutParams(0, -2, 1));
        parent.addView(row);
        return labels;
    }

    private LinearLayout card(int icon, int title, String value) {
        LinearLayout box = column();
        box.setBackground(surface(R.color.card, 16));
        LinearLayout labels = row(box, icon, R.color.blue, R.color.tint);
        text(labels, getString(title), 13, R.color.subtle, false);
        text(labels, value, 16, R.color.ink, true);
        box.setScreenReaderFocusable(true);
        box.setContentDescription(getString(title) + ". " + value);
        append(body, box);
        return box;
    }

    private Button button(LinearLayout parent, int label, boolean primary, Runnable action) {
        Button button = new Button(this);
        button.setAllCaps(false);
        button.setStateListAnimator(null);
        button.setText(label);
        button.setTextSize(16);
        button.setMinHeight(dp(48));
        button.setTextColor(getColor(primary ? R.color.page :
                label == R.string.disable ? R.color.danger : R.color.blue));
        button.setBackground(new RippleDrawable(ColorStateList.valueOf(getColor(R.color.tint)),
                surface(primary ? R.color.blue : R.color.card, 14), null));
        if (action != null) button.setOnClickListener(view -> action.run());
        append(parent, button);
        return button;
    }

    private void enable() {
        if (config.load() != null && config.setEnabled(true)) HelperService.start(this);
        refresh();
    }

    private void confirmDisable() {
        new AlertDialog.Builder(this).setTitle(R.string.confirm).setMessage(R.string.effects)
                .setNegativeButton(android.R.string.cancel, null)
                .setPositiveButton(R.string.disable, (dialog, which) -> check(true)).show();
    }

    private void chooseAwake() {
        String[] labels = new String[AWAKE_LABELS.length];
        for (int i = 0; i < labels.length; i++) labels[i] = getString(AWAKE_LABELS[i]);
        // A dialog shows either a message or a list, so the hint stays on the card.
        new AlertDialog.Builder(this).setTitle(R.string.awake)
                .setSingleChoiceItems(labels, config.keepAwake(), (dialog, mode) -> {
                    config.setKeepAwake(mode);
                    dialog.dismiss();
                    HelperService.start(this);
                    refresh();
                })
                .setNegativeButton(android.R.string.cancel, null).show();
    }

    private void refresh() {
        check(false);
    }

    private void check(boolean disable) {
        if (disabling) return;
        disabling = disable;
        int request = ++revision;
        if (disable) stopService(new Intent(this, HelperService.class));
        body.removeAllViews();
        text(body, getString(R.string.app_name), 18, R.color.ink, true);
        TextView progress = text(body, getString(R.string.working), 16, R.color.subtle, false);
        new Thread(() -> {
            String failure = disable ? AndroidWireless.opener(this).disable() : null;
            Status status = describe(failure);
            runOnUiThread(() -> {
                if (request != revision || isDestroyed()) return;
                // Service startup is queued on the main thread. Give it a chance to bind.
                body.postDelayed(() -> {
                    if (request != revision || isDestroyed()) return;
                    disabling = false;
                    body.removeView(progress);
                    render(status);
                }, status.enabled && !HelperService.listening() ? 500 : 0);
            });
        }).start();
    }

    private static final class Status {
        boolean enabled, paired, rooted, retryDisable;
        int problem, firewall, adb;
        String network, event, details;
    }

    private void render(Status s) {
        if (s.problem == 0 && !HelperService.listening()) s.problem = R.string.retry_hint;
        boolean retry = s.retryDisable;
        boolean enable = !retry && s.paired && !s.enabled;
        boolean attention = retry || (s.enabled && s.paired && s.problem != 0);
        boolean ready = !attention && s.enabled && s.paired;
        int title = attention ? R.string.attention : ready ? R.string.ready : enable ? R.string.off : R.string.pair;
        int hint = retry ? R.string.partial : attention ? s.problem : ready ? R.string.ready_hint
                : enable ? R.string.off_hint : R.string.pair_hint;
        int color = attention ? R.color.amber : ready ? R.color.good : R.color.blue;
        LinearLayout hero = column();
        hero.setBackground(surface(attention ? R.color.sand : ready ? R.color.mint : R.color.tint, 20));
        LinearLayout heading = row(hero, attention ? R.drawable.alert : ready ? R.drawable.check
                : enable ? R.drawable.power : R.drawable.phone, color, R.color.card);
        text(heading, getString(title), 24, color, true).setAccessibilityHeading(true);
        text(hero, getString(hint), 16, R.color.ink, false).setPadding(0, dp(8), 0, dp(4));
        button(hero, retry ? R.string.disable : enable ? R.string.enable : R.string.refresh,
                true, retry ? this::confirmDisable : enable ? this::enable : this::refresh);
        append(body, hero);
        if (s.enabled && s.paired) {
            LinearLayout awake = card(R.drawable.sun, R.string.awake, getString(AWAKE_LABELS[config.keepAwake()]));
            text(awake, getString(R.string.awake_hint), 14, R.color.subtle, false).setPadding(0, dp(8), 0, 0);
            button(awake, R.string.awake_change, false, this::chooseAwake);
        }
        card(R.drawable.shield, R.string.firewall, getString(s.firewall));
        card(R.drawable.terminal, s.rooted ? R.string.tcp : R.string.wireless, getString(s.adb));
        card(R.drawable.network, R.string.network, s.network.isEmpty() ? getString(R.string.offline) : s.network);
        card(R.drawable.key, R.string.key, getString(s.paired ? R.string.stored : R.string.missing));
        card(R.drawable.history, R.string.event, s.event);
        TextView raw = new TextView(this);
        raw.setText(s.details);
        raw.setTextIsSelectable(true);
        raw.setTextColor(getColor(R.color.subtle));
        raw.setTypeface(Typeface.MONOSPACE);
        raw.setVisibility(expanded ? View.VISIBLE : View.GONE);
        Button toggle = button(body, expanded ? R.string.hide : R.string.details, false, null);
        append(body, raw);
        Button disable = retry ? null : button(body, R.string.disable, false, this::confirmDisable);
        if (disable != null && !s.enabled) disable.setVisibility(raw.getVisibility());
        toggle.setOnClickListener(view -> {
            expanded = !expanded;
            raw.setVisibility(expanded ? View.VISIBLE : View.GONE);
            if (disable != null && !s.enabled) disable.setVisibility(raw.getVisibility());
            toggle.setText(expanded ? R.string.hide : R.string.details);
        });
    }

    private Status describe(String failure) {
        Status s = new Status();
        RootShell root = new RootShell();
        AndroidWireless wireless = new AndroidWireless(this);
        DeviceOpener.Access access = root.access();
        s.rooted = access == DeviceOpener.Access.GRANTED;
        String firewall = "-";
        String adb;
        if (s.rooted) {
            DeviceOpener.Result result = root.status();
            firewall = result.ok() ? value(result.output, "firewall") : "?";
            String listening = result.ok() ? value(result.output, "listening") : "?";
            adb = result.ok() ? "tcp=" + value(result.output, "tcp") + ", listening=" + listening
                    + ", watchdog=" + value(result.output, "watchdog") : getString(R.string.no_script);
            s.adb = "yes".equals(listening) ? R.string.active : "no".equals(listening) ? R.string.inactive : R.string.unknown;
            s.firewall = "ok".equals(firewall) ? R.string.protected_port : R.string.unknown;
            if (!"ok".equals(firewall) || s.adb == R.string.unknown
                    || !result.ok() || !"running".equals(value(result.output, "watchdog"))) s.problem = R.string.root_hint;
        } else {
            s.firewall = R.string.no_root;
            if (wireless.supported()) {
                boolean on = wireless.isOn();
                boolean permitted = wireless.permitted();
                adb = "wireless=" + on + ", WRITE_SECURE_SETTINGS=" + permitted;
                s.adb = !permitted ? R.string.permission_missing : on ? R.string.active : R.string.inactive;
                if (!permitted) s.problem = R.string.permission;
            } else {
                adb = getString(R.string.unsupported);
                s.adb = s.problem = R.string.legacy;
            }
            if (config.scriptInstalled() || access == DeviceOpener.Access.DENIED) {
                s.firewall = R.string.unknown;
                s.problem = R.string.root_hint;
            }
        }
        OpenRequestHandler.Trust trust = config.load();
        s.paired = trust != null;
        s.enabled = config.enabled();
        s.network = String.join(", ", addresses());
        if (s.problem == 0 && s.network.isEmpty()) s.problem = R.string.join;
        Locale locale = getResources().getConfiguration().getLocales().get(0);
        String event = config.lastEvent(locale);
        s.event = eventLabel(event, s.enabled);
        s.retryDisable = failure != null || (!s.enabled && (config.scriptInstalled()
                || (wireless.supported() && wireless.isOn() && event.contains(" disable incomplete:"))));
        s.details = (failure == null ? "" : getString(R.string.disable_failed, failure) + "\n")
                + getString(R.string.status, s.enabled, s.rooted, firewall, adb,
                s.paired ? trust.serial : "-", s.paired, s.network, Protocol.LISTEN_PORT,
                config.lastStart(locale), event);
        return s;
    }

    private String eventLabel(String event, boolean enabled) {
        if ("-".equals(event)) return getString(R.string.empty);
        String[] markers = {" OK ", " ERR ", " disable incomplete:", " service start refused",
                " listen failed:", " install failed:", " disabled"};
        int[] labels = {R.string.opened, R.string.failed, R.string.partial, R.string.service_error,
                R.string.service_error, R.string.script_error, enabled ? R.string.previous_stop : R.string.stopped};
        for (int i = 0; i < markers.length; i++) {
            int end = event.indexOf(markers[i]);
            if (end < 0) continue;
            if (i < 2) end = event.lastIndexOf(' ', end - 1);
            if (end > 0) return getString(labels[i]) + "\n" + event.substring(0, end);
        }
        return event;
    }

    private static String value(String output, String key) {
        for (String line : output.split("\n")) {
            if (line.startsWith(key + "=")) return line.substring(key.length() + 1);
        }
        return "?";
    }

    private List<String> addresses() {
        List<String> result = new ArrayList<>();
        ConnectivityManager manager = getSystemService(ConnectivityManager.class);
        for (Network network : manager.getAllNetworks()) {
            LinkProperties properties = manager.getLinkProperties(network);
            if (properties == null) continue;
            for (LinkAddress address : properties.getLinkAddresses()) {
                if (address.getAddress() instanceof Inet4Address && !address.getAddress().isLoopbackAddress()) {
                    result.add(address.getAddress().getHostAddress());
                }
            }
        }
        return result;
    }
}
