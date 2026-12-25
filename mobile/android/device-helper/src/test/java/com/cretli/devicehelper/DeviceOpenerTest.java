package com.cretli.devicehelper;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

public class DeviceOpenerTest {
    @Test public void usbWatchdogWaitsAcrossRepeatedServiceStartsButNotNormalBoot() {
        assertEquals(0, HelperService.watchdogDelay(0, 100));
        assertEquals(29900, HelperService.watchdogDelay(30100, 200));
        assertEquals(100, HelperService.watchdogDelay(30100, 30000));
        assertEquals(0, HelperService.watchdogDelay(30100, 30101));
    }

    private static final class Fakes implements DeviceOpener.State, DeviceOpener.Root, DeviceOpener.Wireless {
        volatile boolean enabled = true;
        boolean installed;
        boolean saves = true;
        DeviceOpener.Access access = DeviceOpener.Access.GRANTED;
        boolean api30 = true;
        boolean permitted = true;
        boolean wirelessOn;
        boolean wirelessStuck;
        DeviceOpener.Result disableResult = new DeviceOpener.Result(0, "");
        CountDownLatch inOpen;
        CountDownLatch release;
        final List<String> calls = new ArrayList<>();

        @Override public boolean enabled() { return enabled; }
        @Override public boolean setEnabled(boolean value) { enabled = value; return saves; }
        @Override public boolean scriptInstalled() { return installed; }
        @Override public boolean setScriptInstalled(boolean value) { installed = value; return saves; }
        @Override public void recordEvent(String event) { }
        @Override public String bootScript() { return "script"; }
        @Override public DeviceOpener.Access access() { return access; }

        @Override public DeviceOpener.Result install(String script) {
            calls.add("install");
            return new DeviceOpener.Result(0, "");
        }

        @Override public DeviceOpener.Result open(String address) {
            if (inOpen != null) {
                inOpen.countDown();
                try {
                    release.await(5, TimeUnit.SECONDS);
                } catch (InterruptedException e) {
                    throw new AssertionError(e);
                }
            }
            calls.add("open");
            return new DeviceOpener.Result(0, "");
        }

        @Override public DeviceOpener.Result disable(String script) {
            calls.add("disable");
            return disableResult;
        }

        @Override public boolean supported() { return api30; }
        @Override public boolean permitted() { return permitted; }
        @Override public boolean isOn() { return wirelessOn; }

        @Override public boolean set(boolean on) {
            calls.add("wireless " + on);
            if (!wirelessStuck) wirelessOn = on;
            return !wirelessStuck;
        }
    }

    private final Fakes fakes = new Fakes();
    private final DeviceOpener opener = new DeviceOpener(fakes, fakes, fakes);

    @Test
    public void usbSetupDistinguishesMissingSuFromDeniedOrLostRoot() {
        fakes.access = DeviceOpener.Access.ABSENT;
        assertEquals("wireless", opener.install());
        fakes.access = DeviceOpener.Access.DENIED;
        assertEquals("root_denied", opener.install());
        fakes.access = DeviceOpener.Access.GRANTED;
        assertEquals("protected", opener.install());
        fakes.access = DeviceOpener.Access.ABSENT;
        assertEquals("root_denied", opener.install());
    }

    @Test
    public void disableWaitsForAnInFlightOpenAndNothingOpensAfterIt() throws Exception {
        fakes.inOpen = new CountDownLatch(1);
        fakes.release = new CountDownLatch(1);
        Thread open = new Thread(() -> opener.open("192.168.1.10"));
        open.start();
        assertTrue(fakes.inOpen.await(5, TimeUnit.SECONDS));
        // A second instance, as used by the status screen.
        Thread disable = new Thread(() -> new DeviceOpener(fakes, fakes, fakes).disable());
        disable.start();
        disable.join(300);
        assertTrue("disable must wait for the open", disable.isAlive());
        fakes.release.countDown();
        open.join(5000);
        disable.join(5000);
        assertEquals(List.of("open", "disable"), fakes.calls);
        assertEquals("ERR disabled", opener.open("192.168.1.10"));
        opener.install();
        assertEquals(List.of("open", "disable"), fakes.calls);
    }

    @Test
    public void disabledDeviceNeverTouchesWirelessDebugging() {
        fakes.access = DeviceOpener.Access.ABSENT;
        fakes.enabled = false;
        assertEquals("ERR disabled", opener.open("192.168.1.10"));
        assertTrue(fakes.calls.isEmpty());
    }

    @Test
    public void lostRootGrantOrRootIsNotReportedAsDisabled() {
        fakes.installed = true;
        fakes.access = DeviceOpener.Access.DENIED;
        assertNotNull(opener.disable());
        fakes.access = DeviceOpener.Access.ABSENT;
        assertNotNull(opener.disable());
        assertTrue(fakes.installed);
        assertEquals("ERR disabled", opener.open("192.168.1.10"));
    }

    @Test
    public void failedOrTimedOutScriptIsNotReportedAsDisabled() {
        fakes.installed = true;
        fakes.disableResult = new DeviceOpener.Result(-1, "timeout");
        assertNotNull(opener.disable());
        assertTrue(fakes.installed);
        fakes.disableResult = new DeviceOpener.Result(0, "ok=disabled");
        assertNull(opener.disable());
        assertFalse(fakes.installed);
    }

    @Test
    public void wirelessMustReadBackAsOff() {
        fakes.access = DeviceOpener.Access.ABSENT;
        fakes.wirelessOn = true;
        fakes.wirelessStuck = true;
        assertNotNull(opener.disable());
        fakes.wirelessStuck = false;
        fakes.permitted = false;
        assertNotNull(opener.disable());
        fakes.permitted = true;
        assertNull(opener.disable());
    }

    @Test
    public void unsavedDisableIsIncomplete() {
        fakes.saves = false;
        assertNotNull(opener.disable());
    }

    @Test
    public void aDeniedGrantDoesNotFallBackToWirelessOnARootedDevice() {
        fakes.installed = true;
        fakes.access = DeviceOpener.Access.DENIED;
        assertEquals("ERR open_failed", opener.open("192.168.1.10"));
        assertTrue(fakes.calls.isEmpty());
    }
}
