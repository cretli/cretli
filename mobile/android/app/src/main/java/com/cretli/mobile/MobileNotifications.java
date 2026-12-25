package com.cretli.mobile;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;
import org.json.JSONObject;
import java.util.UUID;

/** Local presentation only. No background socket, push registration or service. */
final class MobileNotifications {
    static final String ALERT = "cretli-events-v1";
    static final String QUIET = "cretli-quiet-v1";
    static final String NO_VIBRATION = "cretli-events-no-vibration-v1";
    private final Context context;
    private final SharedPreferences store;
    private final NotificationManager manager;

    MobileNotifications(Context context) {
        this.context = context;
        store = context.getSharedPreferences("cretli-notifications", Context.MODE_PRIVATE);
        manager = context.getSystemService(NotificationManager.class);
        SharedPreferences.Editor prune = store.edit();
        long oldest = System.currentTimeMillis() - 90L * 24 * 60 * 60 * 1000;
        for (String key : store.getAll().keySet()) {
            if (!key.startsWith("seen:") && !key.startsWith("tap:")) continue;
            try {
                if (new JSONObject(store.getString(key, "")).optLong("at") < oldest) prune.remove(key);
            } catch (Exception invalid) { prune.remove(key); }
        }
        prune.apply();
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel alert = new NotificationChannel(ALERT, context.getString(R.string.mobile_notification_channel), NotificationManager.IMPORTANCE_DEFAULT);
            alert.enableVibration(true);
            alert.setVibrationPattern(new long[]{0, 80, 40, 80});
            manager.createNotificationChannel(alert);
            for (String preset : new String[]{"short", "long"}) {
                NotificationChannel variant = new NotificationChannel(ALERT + "-" + preset, context.getString(R.string.mobile_notification_channel), NotificationManager.IMPORTANCE_DEFAULT);
                variant.enableVibration(true);
                variant.setVibrationPattern(pattern(preset));
                manager.createNotificationChannel(variant);
            }
            NotificationChannel quiet = new NotificationChannel(QUIET, context.getString(R.string.mobile_notification_quiet_channel), NotificationManager.IMPORTANCE_LOW);
            quiet.setSound(null, null);
            quiet.enableVibration(false);
            manager.createNotificationChannel(quiet);
            NotificationChannel noVibration = new NotificationChannel(NO_VIBRATION, context.getString(R.string.mobile_notification_channel), NotificationManager.IMPORTANCE_DEFAULT);
            noVibration.enableVibration(false);
            manager.createNotificationChannel(noVibration);
        }
    }

    String permission() {
        if (!manager.areNotificationsEnabled()) {
            return Build.VERSION.SDK_INT >= 33 && !store.getBoolean("asked", false) ? "default" : "denied";
        }
        if (Build.VERSION.SDK_INT >= 33 && context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            return store.getBoolean("asked", false) ? "denied" : "default";
        }
        return "granted";
    }

    void asked() { store.edit().putBoolean("asked", true).apply(); }

    /** Persist before posting: crash recovery cannot ring the same occurrence twice. */
    boolean show(String origin, JSONObject request) throws org.json.JSONException {
        if (!origin.equals(request.optString("origin"))) throw new IllegalArgumentException("origin");
        String id = request.getString("notificationId");
        String chat = request.optString("chatId", "");
        if (!id.matches("[a-zA-Z0-9_-]{1,128}") || (!chat.isEmpty() && !chat.matches("[a-zA-Z0-9_-]{1,128}"))
                || request.getLong("revision") < 0) throw new IllegalArgumentException("notification");
        String key = "seen:" + ServerPolicy.profile(origin) + ":" + id;
        if (store.contains(key)) return false;
        JSONObject record = new JSONObject();
        record.put("origin", origin);
        record.put("chatId", chat);
        boolean admin = id.matches("admin-[a-f0-9-]{36}");
        if (admin) record.put("adminConsent", id.substring(6));
        record.put("revision", request.getLong("revision"));
        record.put("at", System.currentTimeMillis());
        String token = UUID.randomUUID().toString();
        // Records contain no credentials; opaque intent tokens prevent forged extras.
        if (!store.edit().putString(key, record.toString()).putString("tap:" + token, record.toString()).commit()) {
            throw new IllegalStateException("notification persistence");
        }
        if (!permission().equals("granted")) return false;
        boolean silent = request.optBoolean("silent", false);
        String preset = request.optString("vibratePreset", "default");
        boolean vibrate = !preset.equals("off");
        String channel = silent ? QUIET : !vibrate ? NO_VIBRATION
            : preset.equals("short") || preset.equals("long") ? ALERT + "-" + preset : ALERT;
        Intent intent = tapIntent(context, token);
        PendingIntent tap = PendingIntent.getActivity(context, 0, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder builder = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(context, channel) : new Notification.Builder(context);
        builder.setSmallIcon(R.drawable.ic_notification).setContentTitle(limit(request.optString("title"), 160))
            .setContentText(limit(request.optString("body"), 700)).setAutoCancel(true).setContentIntent(tap)
            .setVisibility(Notification.VISIBILITY_PRIVATE).setOnlyAlertOnce(true);
        if (admin && Build.VERSION.SDK_INT >= 26) {
            builder.setTimeoutAfter(Math.max(1L, Math.min(300000L, request.optLong("expiresAt") - System.currentTimeMillis())));
        }
        if (Build.VERSION.SDK_INT < 26) {
            if (!silent) {
                builder.setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION), new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_NOTIFICATION).build());
                if (vibrate) builder.setVibrate(pattern(preset));
            } else builder.setPriority(Notification.PRIORITY_LOW).setSound(null).setVibrate(new long[]{0});
        }
        try { manager.notify(key, 0, builder.build()); }
        catch (SecurityException denied) { return false; }
        return true;
    }

    static Intent tapIntent(Context context, String token) {
        return new Intent(context, MainActivity.class).setAction("com.cretli.mobile.NOTIFICATION")
            .setData(Uri.parse("cretli-notification:" + token)).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
    }

    JSONObject target(Intent intent, SharedPreferences configured) {
        if (intent == null || !"com.cretli.mobile.NOTIFICATION".equals(intent.getAction()) || intent.getData() == null) return null;
        Uri uri = intent.getData();
        if (!"cretli-notification".equals(uri.getScheme())) return null;
        String token = uri.getSchemeSpecificPart();
        if (!token.matches("[a-f0-9-]{36}")) return null;
        try {
            JSONObject record = new JSONObject(store.getString("tap:" + token, ""));
            String origin = ServerPolicy.serverOrigin(record.getString("origin"));
            if (!configured.getBoolean("configured:" + origin, false)) return null;
            if (System.currentTimeMillis() - record.getLong("at") > 90L * 24 * 60 * 60 * 1000) return null;
            return record;
        } catch (Exception invalid) { return null; }
    }

    private static long[] pattern(String preset) {
        if (preset.equals("short")) return new long[]{0, 80};
        if (preset.equals("long")) return new long[]{0, 200, 100, 200};
        return new long[]{0, 80, 40, 80};
    }

    private static String limit(String value, int max) { return value.substring(0, Math.min(value.length(), max)); }
}
