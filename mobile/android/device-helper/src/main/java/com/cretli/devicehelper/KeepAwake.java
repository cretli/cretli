package com.cretli.devicehelper;

import android.annotation.SuppressLint;
import android.app.KeyguardManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.os.BatteryManager;
import android.os.PowerManager;

/**
 * Holds an unlocked screen on. A wake lock, not `stay_on_while_plugged_in`: it also works on
 * battery, does not clash with test runs that save and restore that setting, and leaves
 * nothing behind when the helper stops. It never turns a screen on, the power button still
 * turns it off, and a locked screen keeps its normal timeout. Main thread only.
 */
final class KeepAwake {
    static final int OFF = 0;
    static final int CHARGING = 1;
    static final int ALWAYS = 2;

    private final Context context;
    private final Config config;
    private final PowerManager power;
    private final KeyguardManager keyguard;
    private final PowerManager.WakeLock lock;
    private boolean plugged;

    private final BroadcastReceiver receiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context ignored, Intent intent) {
            if (Intent.ACTION_BATTERY_CHANGED.equals(intent.getAction())) plugged = plugged(intent);
            update();
        }
    };

    @SuppressWarnings("deprecation") // The flag that replaces it needs a visible window.
    KeepAwake(Context context, Config config) {
        this.context = context;
        this.config = config;
        power = context.getSystemService(PowerManager.class);
        keyguard = context.getSystemService(KeyguardManager.class);
        lock = power.newWakeLock(PowerManager.SCREEN_BRIGHT_WAKE_LOCK, "cretli:keep-awake");
        lock.setReferenceCounted(false);
        IntentFilter filter = new IntentFilter(Intent.ACTION_BATTERY_CHANGED);
        filter.addAction(Intent.ACTION_SCREEN_ON);
        filter.addAction(Intent.ACTION_SCREEN_OFF);
        filter.addAction(Intent.ACTION_USER_PRESENT);
        // System broadcasts only. Returns the sticky battery state.
        Intent battery = context.registerReceiver(receiver, filter);
        plugged = battery != null && plugged(battery);
    }

    static boolean wanted(int mode, boolean plugged, boolean screenOn, boolean locked) {
        return screenOn && !locked && (mode == ALWAYS || (mode == CHARGING && plugged));
    }

    private static boolean plugged(Intent battery) {
        return battery.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) != 0;
    }

    @SuppressLint("WakelockTimeout") // Held until the screen, lock, charger or choice changes.
    void update() {
        if (wanted(config.keepAwake(), plugged, power.isInteractive(), keyguard.isKeyguardLocked())) {
            lock.acquire();
        } else {
            lock.release();
        }
    }

    void close() {
        context.unregisterReceiver(receiver);
        lock.release();
    }
}
