package com.cretli.mobile;

import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;

/**
 * Pure Java watchdog and state-transition helper for detecting when the host
 * phone stays in `waiting_device` with no USB devices on the bus (for example,
 * when the USB-C port negotiated device/sink role instead of host/source).
 */
final class UsbAdbNoDeviceWatchdog {
    static final long DEFAULT_TIMEOUT_MS = 8_000L;
    static final String STATUS_WAITING_DEVICE = "waiting_device";
    static final String STATUS_NO_USB_DEVICE = "no_usb_device";
    /** Matches android.os.BatteryManager.BATTERY_PLUGGED_USB. */
    static final int BATTERY_PLUGGED_USB_BIT = 2;

    interface Scheduler {
        Cancelable schedule(Runnable task, long delayMs);
        void shutdown();
    }

    interface Cancelable {
        void cancel();
    }

    private final long timeoutMs;
    private final Scheduler scheduler;
    private long generation = 0L;
    private Cancelable pending = null;
    private boolean disposed = false;

    UsbAdbNoDeviceWatchdog() {
        this(DEFAULT_TIMEOUT_MS, new ExecutorScheduler());
    }

    UsbAdbNoDeviceWatchdog(long timeoutMs, Scheduler scheduler) {
        this.timeoutMs = Math.max(0L, timeoutMs);
        this.scheduler = scheduler;
    }

    /**
     * Returns true when the helper should transition from `waiting_device` to
     * `no_usb_device` after the wait timeout expires.
     */
    static boolean shouldEnterNoUsbDevice(String currentStatus, boolean running, boolean hasAnyUsbDevice) {
        return !running && STATUS_WAITING_DEVICE.equals(currentStatus) && !hasAnyUsbDevice;
    }

    /** Returns true for idle wait states that should switch to `device_attached` when a device appears. */
    static boolean isWaitingStatus(String status) {
        return STATUS_WAITING_DEVICE.equals(status) || STATUS_NO_USB_DEVICE.equals(status);
    }

    /** Returns true when BatteryManager.EXTRA_PLUGGED indicates USB power is connected. */
    static boolean isUsbPowerPlugged(int extraPlugged) {
        return (extraPlugged & BATTERY_PLUGGED_USB_BIT) != 0;
    }

    synchronized void arm(Runnable onTimeout) {
        if (disposed || onTimeout == null) return;
        cancelLocked();
        final long token = ++generation;
        pending = scheduler.schedule(() -> {
            synchronized (UsbAdbNoDeviceWatchdog.this) {
                if (disposed || generation != token) return;
                pending = null;
            }
            onTimeout.run();
        }, timeoutMs);
    }

    synchronized void cancel() {
        cancelLocked();
    }

    synchronized void dispose() {
        disposed = true;
        cancelLocked();
        scheduler.shutdown();
    }

    private void cancelLocked() {
        generation++;
        if (pending != null) {
            pending.cancel();
            pending = null;
        }
    }

    private static final class ExecutorScheduler implements Scheduler {
        private final ScheduledExecutorService executor = Executors.newSingleThreadScheduledExecutor(r -> {
            Thread t = new Thread(r, "cretli-usb-adb-watchdog");
            t.setDaemon(true);
            return t;
        });

        @Override
        public Cancelable schedule(Runnable task, long delayMs) {
            ScheduledFuture<?> future = executor.schedule(task, delayMs, TimeUnit.MILLISECONDS);
            return () -> future.cancel(false);
        }

        @Override
        public void shutdown() {
            executor.shutdownNow();
        }
    }
}
