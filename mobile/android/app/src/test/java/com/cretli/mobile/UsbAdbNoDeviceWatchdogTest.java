package com.cretli.mobile;

import static org.junit.Assert.*;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.Test;

public class UsbAdbNoDeviceWatchdogTest {
    private static final class FakeScheduler implements UsbAdbNoDeviceWatchdog.Scheduler {
        static final class ScheduledTask implements UsbAdbNoDeviceWatchdog.Cancelable {
            final Runnable task;
            final long delayMs;
            boolean cancelled = false;

            ScheduledTask(Runnable task, long delayMs) {
                this.task = task;
                this.delayMs = delayMs;
            }

            @Override
            public void cancel() {
                cancelled = true;
            }
        }

        final List<ScheduledTask> tasks = new ArrayList<>();
        boolean shutdownCalled = false;

        @Override
        public UsbAdbNoDeviceWatchdog.Cancelable schedule(Runnable task, long delayMs) {
            ScheduledTask entry = new ScheduledTask(task, delayMs);
            tasks.add(entry);
            return entry;
        }

        @Override
        public void shutdown() {
            shutdownCalled = true;
        }
    }

    @Test
    public void triggersNoUsbDeviceTransitionAfterConfiguredTimeout() {
        FakeScheduler scheduler = new FakeScheduler();
        UsbAdbNoDeviceWatchdog watchdog = new UsbAdbNoDeviceWatchdog(UsbAdbNoDeviceWatchdog.DEFAULT_TIMEOUT_MS, scheduler);
        AtomicInteger fired = new AtomicInteger(0);

        watchdog.arm(fired::incrementAndGet);
        assertEquals(1, scheduler.tasks.size());
        assertEquals(8_000L, scheduler.tasks.get(0).delayMs);
        assertEquals(0, fired.get());

        scheduler.tasks.get(0).task.run();
        assertEquals(1, fired.get());
    }

    @Test
    public void cancelPreventsPendingAndStaleCallbacksFromFiring() {
        FakeScheduler scheduler = new FakeScheduler();
        UsbAdbNoDeviceWatchdog watchdog = new UsbAdbNoDeviceWatchdog(8_000L, scheduler);
        AtomicInteger fired = new AtomicInteger(0);

        watchdog.arm(fired::incrementAndGet);
        FakeScheduler.ScheduledTask first = scheduler.tasks.get(0);
        watchdog.cancel();

        assertTrue(first.cancelled);
        // Simulate a racy timer thread invoking the runnable after cancel().
        first.task.run();
        assertEquals(0, fired.get());
    }

    @Test
    public void rearmCancelsPreviousTimerAndOnlyLatestGenerationFires() {
        FakeScheduler scheduler = new FakeScheduler();
        UsbAdbNoDeviceWatchdog watchdog = new UsbAdbNoDeviceWatchdog(8_000L, scheduler);
        AtomicInteger firstFired = new AtomicInteger(0);
        AtomicInteger secondFired = new AtomicInteger(0);

        watchdog.arm(firstFired::incrementAndGet);
        watchdog.arm(secondFired::incrementAndGet);

        assertEquals(2, scheduler.tasks.size());
        assertTrue(scheduler.tasks.get(0).cancelled);
        assertFalse(scheduler.tasks.get(1).cancelled);

        scheduler.tasks.get(0).task.run();
        scheduler.tasks.get(1).task.run();
        assertEquals(0, firstFired.get());
        assertEquals(1, secondFired.get());
    }

    @Test
    public void disposeShutsDownSchedulerAndIgnoresFutureArms() {
        FakeScheduler scheduler = new FakeScheduler();
        UsbAdbNoDeviceWatchdog watchdog = new UsbAdbNoDeviceWatchdog(8_000L, scheduler);
        AtomicInteger fired = new AtomicInteger(0);

        watchdog.arm(fired::incrementAndGet);
        watchdog.dispose();

        assertTrue(scheduler.shutdownCalled);
        assertTrue(scheduler.tasks.get(0).cancelled);
        scheduler.tasks.get(0).task.run();

        watchdog.arm(fired::incrementAndGet);
        assertEquals(1, scheduler.tasks.size());
        assertEquals(0, fired.get());
    }

    @Test
    public void shouldEnterNoUsbDeviceRequiresWaitingIdleAndEmptyBus() {
        assertTrue(UsbAdbNoDeviceWatchdog.shouldEnterNoUsbDevice("waiting_device", false, false));
        assertFalse(UsbAdbNoDeviceWatchdog.shouldEnterNoUsbDevice("waiting_device", false, true));
        assertFalse(UsbAdbNoDeviceWatchdog.shouldEnterNoUsbDevice("waiting_device", true, false));
        assertFalse(UsbAdbNoDeviceWatchdog.shouldEnterNoUsbDevice("device_attached", false, false));
        assertFalse(UsbAdbNoDeviceWatchdog.shouldEnterNoUsbDevice("ready", false, false));
        assertFalse(UsbAdbNoDeviceWatchdog.shouldEnterNoUsbDevice("error", false, false));
        assertFalse(UsbAdbNoDeviceWatchdog.shouldEnterNoUsbDevice("no_usb_device", false, false));
    }

    @Test
    public void waitingStatusIncludesNoUsbDeviceAndUsbPowerBitMatchesExtraPlugged() {
        assertTrue(UsbAdbNoDeviceWatchdog.isWaitingStatus("waiting_device"));
        assertTrue(UsbAdbNoDeviceWatchdog.isWaitingStatus("no_usb_device"));
        assertFalse(UsbAdbNoDeviceWatchdog.isWaitingStatus("ready"));
        assertFalse(UsbAdbNoDeviceWatchdog.isWaitingStatus("device_attached"));

        assertFalse(UsbAdbNoDeviceWatchdog.isUsbPowerPlugged(0));
        assertFalse(UsbAdbNoDeviceWatchdog.isUsbPowerPlugged(1)); // BATTERY_PLUGGED_AC
        assertTrue(UsbAdbNoDeviceWatchdog.isUsbPowerPlugged(2));  // BATTERY_PLUGGED_USB
        assertTrue(UsbAdbNoDeviceWatchdog.isUsbPowerPlugged(3));  // AC | USB
        assertFalse(UsbAdbNoDeviceWatchdog.isUsbPowerPlugged(4)); // BATTERY_PLUGGED_WIRELESS
    }
}
