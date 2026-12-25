package com.cretli.devicehelper;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import android.content.SharedPreferences;

import org.junit.Test;

import java.lang.reflect.Proxy;
import java.security.GeneralSecurityException;
import java.util.Base64;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

public class ConfigTest {
    private final Map<String, Object> values = new HashMap<>();
    private boolean diskWorks = true;

    /** In memory like the real one: edits are visible even when commit() reports a failure. */
    private SharedPreferences prefs() {
        ClassLoader loader = getClass().getClassLoader();
        return (SharedPreferences) Proxy.newProxyInstance(loader, new Class<?>[] {SharedPreferences.class},
                (proxy, method, args) -> method.getName().equals("edit") ? editor()
                        : method.getName().equals("getAll") ? new HashMap<>(values)
                        : values.getOrDefault((String) args[0], args[1]));
    }

    private Object editor() {
        Map<String, Object> changes = new HashMap<>();
        return Proxy.newProxyInstance(getClass().getClassLoader(), new Class<?>[] {SharedPreferences.Editor.class},
                (proxy, method, args) -> {
                    String name = method.getName();
                    if (name.startsWith("put")) changes.put((String) args[0], args[1]);
                    else if (name.equals("remove")) changes.put((String) args[0], null);
                    else {
                        changes.forEach((key, value) -> {
                            if (value == null) values.remove(key);
                            else values.put(key, value);
                        });
                        return name.equals("commit") ? diskWorks : null;
                    }
                    return proxy;
                });
    }

    @Test
    public void historyKeepsLegacyTextAndFormatsNewTimestampsAtReadTime() {
        Config config = new Config(prefs());
        Locale polish = Locale.forLanguageTag("pl-PL");
        String old = "Dec 23, 2026 12:13:57 AM";
        values.put("lastStart", old);
        values.put("lastEvent", old + " disabled");
        assertEquals(old, config.lastStart(polish));
        assertEquals(old + " disabled", config.lastEvent(polish));
        config.recordStart();
        assertTrue(values.get("lastStartMs") instanceof Long);
        assertEquals(old + " disabled", config.lastEvent(polish));
        config.recordEvent("disabled");
        assertTrue(values.get("lastEventMs") instanceof Long);
        assertEquals("disabled", values.get("lastEvent"));
        assertTrue(config.lastEvent(polish).endsWith(" disabled"));
        assertFalse(config.lastEvent(polish).equals(config.lastEvent(Locale.US)));
        assertFalse(config.lastStart(polish).equals(config.lastStart(Locale.US)));
    }

    @Test
    public void theScreenStaysOnWhileChargingUntilChosenOtherwise() {
        Config config = new Config(prefs());
        assertEquals(KeepAwake.CHARGING, config.keepAwake());
        config.setKeepAwake(KeepAwake.OFF);
        assertEquals(KeepAwake.OFF, config.keepAwake());
    }

    @Test
    public void unsavedProvisioningOrRemovalIsNotReportedAsDone() throws Exception {
        String key = Base64.getEncoder().encodeToString(Fixtures.keys().getPublic().getEncoded());
        Config config = new Config(prefs());
        diskWorks = false;
        assertThrows(GeneralSecurityException.class, () -> config.provision(key, Fixtures.SERIAL));
        assertNull(config.load());
        assertFalse(config.enabled());
        assertFalse(config.clear());
        assertFalse(config.setEnabled(false));
        diskWorks = true;
        config.provision(key, Fixtures.SERIAL);
        assertTrue(config.enabled());
        assertTrue(config.clear());
    }
}
