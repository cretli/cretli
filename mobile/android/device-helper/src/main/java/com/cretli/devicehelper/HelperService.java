package com.cretli.devicehelper;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.os.IBinder;
import android.os.SystemClock;

import java.io.IOException;

/** Keeps the listener alive. The port stays closed by the boot script even if this dies. */
public final class HelperService extends Service {
    private static final String CHANNEL = "helper";
    private Listener listener;
    private KeepAwake awake;
    private static volatile boolean listening;

    static boolean listening() { return listening; }
    private static volatile long watchdogAfter;

    // Leave the verified firewall in place while am start -W returns and USB requests
    // tcpip. Only defer the watchdog, never the foreground service or signed listener.
    static void deferUsbWatchdog() {
        watchdogAfter = SystemClock.elapsedRealtime() + 30_000L;
    }

    static long watchdogDelay(long deadline, long now) {
        return Math.max(0, deadline - now);
    }

    static void start(Context context) {
        if (!new Config(context).enabled()) return;
        try {
            context.startForegroundService(new Intent(context, HelperService.class));
        } catch (RuntimeException e) {
            // Background start refused (API 31+); opening the status screen starts it.
            new Config(context).recordEvent("service start refused");
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        NotificationManager manager = getSystemService(NotificationManager.class);
        manager.createNotificationChannel(new NotificationChannel(
                CHANNEL, getString(R.string.channel), NotificationManager.IMPORTANCE_LOW));
        startForeground(1, new Notification.Builder(this, CHANNEL)
                .setSmallIcon(R.drawable.notification)
                .setContentTitle(getString(R.string.app_name))
                .setContentText(getString(R.string.notification_text))
                .build());
        Config config = new Config(this);
        if (!config.enabled()) {
            stopSelf();
            return START_NOT_STICKY;
        }
        if (awake == null) awake = new KeepAwake(this, config);
        awake.update();
        if (listener == null || !listener.isOpen()) {
            listening = false;
            try {
                listener = new Listener(new OpenRequestHandler(config,
                        AndroidWireless.opener(this),
                        SystemClock::elapsedRealtime), Protocol.LISTEN_PORT);
                listening = true;
                config.recordStart();
            } catch (IOException e) {
                config.recordEvent("listen failed: " + e.getMessage());
            }
        }
        DeviceOpener opener = AndroidWireless.opener(this);
        new Thread(() -> {
            long delay = watchdogDelay(watchdogAfter, SystemClock.elapsedRealtime());
            if (delay > 0) SystemClock.sleep(delay);
            opener.install();
        }).start();
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        listening = false;
        if (listener != null) listener.close();
        if (awake != null) awake.close();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
