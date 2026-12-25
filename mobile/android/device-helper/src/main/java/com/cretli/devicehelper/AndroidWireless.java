package com.cretli.devicehelper;

import android.content.Context;
import android.content.pm.PackageManager;
import android.os.Build;
import android.provider.Settings;

/** Wireless Debugging through the secure setting (API 30+). */
final class AndroidWireless implements DeviceOpener.Wireless {
    private static final String SETTING = "adb_wifi_enabled";

    private final Context context;

    AndroidWireless(Context context) {
        this.context = context.getApplicationContext();
    }

    static DeviceOpener opener(Context context) {
        return new DeviceOpener(new Config(context), new RootShell(), new AndroidWireless(context));
    }

    @Override
    public boolean supported() {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.R;
    }

    @Override
    public boolean permitted() {
        return context.checkSelfPermission(android.Manifest.permission.WRITE_SECURE_SETTINGS)
                == PackageManager.PERMISSION_GRANTED;
    }

    @Override
    public boolean isOn() {
        return Settings.Global.getInt(context.getContentResolver(), SETTING, 0) == 1;
    }

    @Override
    public boolean set(boolean on) {
        try {
            return Settings.Global.putInt(context.getContentResolver(), SETTING, on ? 1 : 0);
        } catch (SecurityException e) {
            return false;
        }
    }
}
