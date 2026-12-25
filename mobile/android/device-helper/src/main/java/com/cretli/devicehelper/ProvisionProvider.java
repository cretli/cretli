package com.cretli.devicehelper;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Binder;
import android.os.Bundle;
import android.os.Process;

import java.security.GeneralSecurityException;

/**
 * Sets or removes the server key ({@code adb shell content call}). A provider, because it
 * learns the caller's UID on every API level; `call` ignores manifest permissions, so the
 * UID check below is the gate.
 */
public final class ProvisionProvider extends ContentProvider {
    static final String PROVISION = "provision";
    static final String CLEAR = "clear";

    /** The adb shell, or root which can rewrite the app's files anyway. No app UID. */
    static boolean allowed(int uid) {
        return uid == Process.SHELL_UID || uid == Process.ROOT_UID;
    }

    @Override
    public Bundle call(String method, String arg, Bundle extras) {
        if (!allowed(Binder.getCallingUid())) throw new SecurityException("adb shell only");
        Bundle reply = new Bundle();
        reply.putString("result", perform(method, extras));
        return reply;
    }

    private String perform(String method, Bundle extras) {
        Context context = getContext();
        Config config = new Config(context);
        if ("usbSetup".equals(method)) {
            long token = Binder.clearCallingIdentity();
            try {
                String result = new DeviceOpener(config, new RootShell(false), new AndroidWireless(context)).install();
                if ("protected".equals(result)) HelperService.deferUsbWatchdog();
                return result;
            } finally {
                Binder.restoreCallingIdentity(token);
            }
        }
        if (CLEAR.equals(method)) {
            boolean saved = config.clear();
            context.stopService(new Intent(context, HelperService.class));
            return saved ? "cleared" : "failed: not saved";
        }
        if (!PROVISION.equals(method) || extras == null) return "rejected: unknown request";
        try {
            config.provision(extras.getString("key"), extras.getString("serial"));
        } catch (GeneralSecurityException e) {
            return "rejected: " + e.getMessage();
        }
        if (extras.getBoolean("usb")) return "provisioned";
        long identity = Binder.clearCallingIdentity();
        try {
            HelperService.start(context);
        } finally {
            Binder.restoreCallingIdentity(identity);
        }
        return "provisioned";
    }

    @Override
    public boolean onCreate() {
        return true;
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String selection, String[] args, String sort) {
        return null;
    }

    @Override
    public String getType(Uri uri) {
        return null;
    }

    @Override
    public Uri insert(Uri uri, ContentValues values) {
        return null;
    }

    @Override
    public int delete(Uri uri, String selection, String[] args) {
        return 0;
    }

    @Override
    public int update(Uri uri, ContentValues values, String selection, String[] args) {
        return 0;
    }
}
