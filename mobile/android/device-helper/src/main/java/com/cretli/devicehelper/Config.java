package com.cretli.devicehelper;

import android.content.Context;
import android.content.SharedPreferences;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.text.DateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.Map;

/** App-private state. The key and serial are written only by {@link ProvisionProvider}. */
final class Config implements OpenRequestHandler.TrustSource, DeviceOpener.State {
    private static final String KEY = "serverKey";
    private static final String SERIAL = "serial";
    private static final String ENABLED = "enabled";
    private static final String INSTALLED = "scriptInstalled";
    private static final String KEEP_AWAKE = "keepAwake";
    private static final String LAST_START = "lastStart";
    private static final String LAST_EVENT = "lastEvent";

    private static final String START_MS = "lastStartMs";
    private static final String EVENT_MS = "lastEventMs";

    private final Context context;
    private final SharedPreferences prefs;

    Config(Context context) {
        this.context = context.getApplicationContext();
        prefs = this.context.getSharedPreferences("helper", Context.MODE_PRIVATE);
    }

    /** For host tests of the persistence errors. */
    Config(SharedPreferences prefs) {
        context = null;
        this.prefs = prefs;
    }

    void provision(String key, String serial) throws GeneralSecurityException {
        Protocol.parsePublicKey(key);
        if (!Protocol.isSerial(serial)) throw new GeneralSecurityException("bad serial");
        if (!prefs.edit().putString(KEY, key).putString(SERIAL, serial).putBoolean(ENABLED, true).commit()) {
            // The disk may still hold the old key; this process must not act on either.
            prefs.edit().remove(KEY).remove(SERIAL).putBoolean(ENABLED, false).apply();
            throw new GeneralSecurityException("not saved");
        }
    }

    /** @return false when the removal could not be persisted. */
    boolean clear() {
        return prefs.edit().remove(KEY).remove(SERIAL).putBoolean(ENABLED, false).commit();
    }

    @Override
    public OpenRequestHandler.Trust load() {
        String key = prefs.getString(KEY, null);
        String serial = prefs.getString(SERIAL, null);
        if (key == null || !Protocol.isSerial(serial)) return null;
        try {
            return new OpenRequestHandler.Trust(Protocol.parsePublicKey(key), serial);
        } catch (GeneralSecurityException e) {
            return null;
        }
    }

    @Override
    public boolean enabled() {
        return prefs.getBoolean(ENABLED, false);
    }

    @Override
    public boolean setEnabled(boolean value) {
        return prefs.edit().putBoolean(ENABLED, value).commit();
    }

    @Override
    public boolean scriptInstalled() {
        return prefs.getBoolean(INSTALLED, false);
    }

    @Override
    public boolean setScriptInstalled(boolean value) {
        return prefs.edit().putBoolean(INSTALLED, value).commit();
    }

    /** One of the {@link KeepAwake} modes. */
    int keepAwake() {
        return prefs.getInt(KEEP_AWAKE, KeepAwake.CHARGING);
    }

    void setKeepAwake(int mode) {
        prefs.edit().putInt(KEEP_AWAKE, mode).apply();
    }

    void recordStart() {
        prefs.edit().putLong(START_MS, System.currentTimeMillis()).remove(LAST_START).apply();
    }

    @Override
    public void recordEvent(String event) {
        prefs.edit().putLong(EVENT_MS, System.currentTimeMillis()).putString(LAST_EVENT, event).apply();
    }

    String lastStart(Locale locale) {
        Map<String, ?> snapshot = prefs.getAll();
        Long time = (Long) snapshot.get(START_MS);
        return time == null ? legacyText(snapshot, LAST_START) : format(time, locale);
    }

    String lastEvent(Locale locale) {
        // Read both fields together, even if a request arrives during refresh.
        Map<String, ?> snapshot = prefs.getAll();
        Long time = (Long) snapshot.get(EVENT_MS);
        String event = legacyText(snapshot, LAST_EVENT);
        return time == null ? event : format(time, locale) + " " + event;
    }

    private static String legacyText(Map<String, ?> snapshot, String key) {
        Object value = snapshot.get(key);
        return value instanceof String ? (String) value : "-";
    }

    private static String format(long time, Locale locale) {
        return DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.MEDIUM, locale)
                .format(new Date(time));
    }

    /** The boot script bundled with this version of the app. */
    @Override
    public String bootScript() throws IOException {
        try (InputStream in = context.getAssets().open("cretli_adb.sh")) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buffer = new byte[4096];
            for (int n; (n = in.read(buffer)) >= 0; ) out.write(buffer, 0, n);
            return new String(out.toByteArray(), StandardCharsets.UTF_8);
        }
    }
}
