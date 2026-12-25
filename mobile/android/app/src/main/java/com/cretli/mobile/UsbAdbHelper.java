package com.cretli.mobile;

import android.app.PendingIntent;
import android.content.ActivityNotFoundException;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.hardware.usb.UsbConstants;
import android.hardware.usb.UsbDevice;
import android.hardware.usb.UsbDeviceConnection;
import android.hardware.usb.UsbEndpoint;
import android.hardware.usb.UsbInterface;
import android.hardware.usb.UsbManager;
import android.os.BatteryManager;
import android.os.Build;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSObject;
import dadb.AdbKeyPair;
import java.io.File;
import java.io.IOException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Consumer;

/**
 * Native Android USB Host controller that enables `adb tcpip 5555` on an attached
 * target device (ADB interface class 0xFF, subclass 0x42, protocol 0x01) and reads
 * its private Wi-Fi IPv4 address for registration in the Cretli Android panel.
 */
final class UsbAdbHelper {
    static final int ADB_CLASS = 0xFF;
    static final int ADB_SUBCLASS = 0x42;
    static final int ADB_PROTOCOL = 0x01;
    private static final String ACTION_USB_PERMISSION = "com.cretli.mobile.USB_ADB_PERMISSION";
    private static final String PREFS_NAME = "cretli-usb-adb";

    private final Context context;
    private final UsbManager usbManager;
    private final UsbAdbKeyStore keyStore;
    private final SharedPreferences prefs;
    private final Consumer<JSObject> onStateChanged;
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final AtomicBoolean running = new AtomicBoolean(false);
    /** Set while a USB permission dialog is outstanding, so broadcast + onNewIntent cannot request twice. */
    private final AtomicBoolean permissionPending = new AtomicBoolean(false);
    private static final long REENUMERATION_MS = 10_000L;
    private volatile String lastReadyDeviceName = "";
    private volatile long lastReadyAt = 0;
    private final boolean usbHostSupported;

    private final Object stateLock = new Object();
    private final UsbAdbNoDeviceWatchdog noDeviceWatchdog = new UsbAdbNoDeviceWatchdog();
    private volatile boolean destroyed = false;
    private volatile String status = "waiting_device";
    private volatile String error = "";
    private volatile String ip = "";
    private volatile int port = UsbAdbSession.DEFAULT_TCPIP_PORT;
    private volatile String model = "";
    private volatile String serialno = "";
    private volatile String usbDeviceName = "";
    private volatile long updatedAt = 0;
    abstract static class Download {
        final String workspace;
        Download(String workspace) { this.workspace = workspace; }
        abstract UsbAdbSession.Installer download() throws Exception;
    }

    private Download pendingInstall;
    private String pendingDevice;
    private volatile boolean installingHelper;
    private volatile boolean portMayHaveOpened;
    private volatile String installedWorkspace = "";
    private boolean registeredReceiver = false;

    private final BroadcastReceiver receiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context ctx, Intent intent) {
            if (intent == null || intent.getAction() == null) return;
            String action = intent.getAction();
            UsbDevice device = extractUsbDevice(intent);
            if (ACTION_USB_PERMISSION.equals(action)) {
                Download install = pendingInstall;
                pendingInstall = null;
                permissionPending.set(false);
                boolean granted = intent.getBooleanExtra(UsbManager.EXTRA_PERMISSION_GRANTED, false);
                if (install != null && (device == null || !device.getDeviceName().equals(pendingDevice)
                        || findAdbInterface(device) == null)) {
                    updateState("error", "usb-device-missing");
                    return;
                }
                if (!granted) {
                    updateState("error", "usb-permission-denied");
                    return;
                }
                if (device != null && findAdbInterface(device) != null) {
                    runSession(device, install);
                } else {
                    start();
                }
            } else if (UsbManager.ACTION_USB_DEVICE_ATTACHED.equals(action)) {
                if (device != null && findAdbInterface(device) != null) {
                    usbDeviceName = describeUsbDevice(device);
                    onAttached(device);
                } else {
                    emit();
                }
            } else if (UsbManager.ACTION_USB_DEVICE_DETACHED.equals(action)) {
                if (device != null && findAdbInterface(device) != null && !running.get()) {
                    usbDeviceName = "";
                    if (!"ready".equals(status)) {
                        updateState("waiting_device", "");
                    } else {
                        emit();
                    }
                } else if (!running.get()) {
                    emit();
                }
            } else if (Intent.ACTION_POWER_CONNECTED.equals(action)
                    || Intent.ACTION_POWER_DISCONNECTED.equals(action)) {
                if (!running.get()) {
                    emit();
                }
            }
        }
    };

    UsbAdbHelper(Context context, Consumer<JSObject> onStateChanged) {
        this.context = context.getApplicationContext();
        this.usbManager = (UsbManager) this.context.getSystemService(Context.USB_SERVICE);
        this.keyStore = new UsbAdbKeyStore(new File(this.context.getFilesDir(), "usb-adb"));
        this.prefs = this.context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        this.onStateChanged = onStateChanged;
        this.usbHostSupported = this.context.getPackageManager().hasSystemFeature(PackageManager.FEATURE_USB_HOST);
        restoreLastResult();
        registerReceivers();
        refreshAttachedDevice();
        if (usbHostSupported && usbManager != null
                && UsbAdbNoDeviceWatchdog.STATUS_WAITING_DEVICE.equals(status)) {
            armNoUsbDeviceWatchdog();
        }
    }

    private void restoreLastResult() {
        ip = prefs.getString("ip", "");
        port = prefs.getInt("port", UsbAdbSession.DEFAULT_TCPIP_PORT);
        model = prefs.getString("model", "");
        serialno = prefs.getString("serialno", "");
        updatedAt = prefs.getLong("updatedAt", 0);
        if (!ip.isEmpty()) {
            status = "ready";
        }
    }

    private void saveLastResult(UsbAdbSession.Result result) {
        ip = result.ip;
        port = result.port;
        model = result.model;
        serialno = result.serialno;
        updatedAt = System.currentTimeMillis();
        prefs.edit()
                .putString("ip", ip)
                .putInt("port", port)
                .putString("model", model)
                .putString("serialno", serialno)
                .putLong("updatedAt", updatedAt)
                .apply();
    }

    private void registerReceivers() {
        if (registeredReceiver) return;
        IntentFilter permissionFilter = new IntentFilter(ACTION_USB_PERMISSION);
        ContextCompat.registerReceiver(context, receiver, permissionFilter, ContextCompat.RECEIVER_NOT_EXPORTED);
        IntentFilter usbFilter = new IntentFilter();
        usbFilter.addAction(UsbManager.ACTION_USB_DEVICE_ATTACHED);
        usbFilter.addAction(UsbManager.ACTION_USB_DEVICE_DETACHED);
        usbFilter.addAction(Intent.ACTION_POWER_CONNECTED);
        usbFilter.addAction(Intent.ACTION_POWER_DISCONNECTED);
        ContextCompat.registerReceiver(context, receiver, usbFilter, ContextCompat.RECEIVER_EXPORTED);
        registeredReceiver = true;
    }

    void handleIntent(Intent intent) {
        if (intent == null || !UsbManager.ACTION_USB_DEVICE_ATTACHED.equals(intent.getAction())) return;
        UsbDevice device = extractUsbDevice(intent);
        if (device != null && findAdbInterface(device) != null) {
            usbDeviceName = describeUsbDevice(device);
            onAttached(device);
        }
    }

    JSObject state() {
        refreshAttachedDevice();
        JSObject value = new JSObject();
        value.put("supported", usbHostSupported && usbManager != null);
        value.put("status", status);
        // A saved endpoint is a reconnect option, not evidence of a fresh USB handshake.
        value.put("restored", "ready".equals(status) && lastReadyAt == 0);
        if (UsbAdbNoDeviceWatchdog.isWaitingStatus(status)) {
            value.put("hasUsbDevice", usbManager != null && !usbManager.getDeviceList().isEmpty());
        }
        value.put("canInstall", UsbInstallPlugin.ENABLED && !usbDeviceName.isEmpty());
        value.put("installingHelper", installingHelper);
        value.put("portMayHaveOpened", portMayHaveOpened);
        value.put("installedWorkspace", installedWorkspace);
        value.put("error", error);
        value.put("ip", ip);
        value.put("port", port);
        value.put("model", model);
        value.put("serialno", serialno);
        value.put("usbDevice", usbDeviceName);
        value.put("updatedAt", updatedAt);
        value.put("usbPowerPlugged", isUsbPowerPlugged());
        value.put("canOpenUsbSettings", resolveUsbSettingsIntent() != null);
        return value;
    }

    JSObject openUsbSettings() {
        JSObject result = new JSObject();
        Intent intent = resolveUsbSettingsIntent();
        if (intent == null) {
            result.put("opened", false);
            return result;
        }
        try {
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(intent);
            result.put("opened", true);
        } catch (ActivityNotFoundException | SecurityException ignored) {
            result.put("opened", false);
        }
        return result;
    }

    // Only an explicit install action for a specific attached device may install.
    JSObject install(Download request) {
        if (running.get() || permissionPending.get()) return state();
        installingHelper = true;
        portMayHaveOpened = false;
        UsbDevice device = findAttachedAdbDevice();
        if (device == null) {
            updateState("error", "usb-device-missing");
        } else {
            beginForDeviceForced(device, request);
        }
        return state();
    }

    JSObject start() {
        if (!usbHostSupported || usbManager == null) {
            updateState("error", "usb-host-unsupported");
            return state();
        }
        if (running.get()) {
            return state();
        }
        UsbDevice device = findAttachedAdbDevice();
        if (device == null) {
            usbDeviceName = "";
            updateState("waiting_device", "");
            return state();
        }
        usbDeviceName = describeUsbDevice(device);
        beginForDeviceForced(device);
        return state();
    }

    JSObject retry() {
        error = "";
        return start();
    }

    JSObject reset() {
        if (running.get()) return state();
        installingHelper = false;
        installedWorkspace = "";
        ip = "";
        port = UsbAdbSession.DEFAULT_TCPIP_PORT;
        model = "";
        serialno = "";
        updatedAt = 0;
        error = "";
        lastReadyDeviceName = "";
        lastReadyAt = 0;
        prefs.edit().clear().apply();
        synchronized (stateLock) {
            refreshAttachedDeviceLocked();
            status = usbDeviceName.isEmpty() ? "waiting_device" : "device_attached";
            if (usbHostSupported && usbManager != null
                    && UsbAdbNoDeviceWatchdog.STATUS_WAITING_DEVICE.equals(status)) {
                armNoUsbDeviceWatchdog();
            } else {
                noDeviceWatchdog.cancel();
            }
        }
        emit();
        return state();
    }

    void destroy() {
        destroyed = true;
        noDeviceWatchdog.dispose();
        if (registeredReceiver) {
            try { context.unregisterReceiver(receiver); } catch (Exception ignored) {}
            registeredReceiver = false;
        }
        worker.shutdownNow();
    }

    private void refreshAttachedDevice() {
        synchronized (stateLock) {
            refreshAttachedDeviceLocked();
        }
    }

    private void refreshAttachedDeviceLocked() {
        if (usbManager == null) return;
        UsbDevice attached = findAttachedAdbDevice();
        usbDeviceName = attached == null ? "" : describeUsbDevice(attached);
        if (!running.get() && UsbAdbNoDeviceWatchdog.isWaitingStatus(status) && attached != null) {
            status = "device_attached";
            noDeviceWatchdog.cancel();
        }
    }

    // Attachment is discovery only. In particular, never open TCP before the user
    // has chosen between a plain session and a firewall-protected installation.
    private void onAttached(UsbDevice device) {
        if (running.get() || permissionPending.get()) return;
        long ageMs = android.os.SystemClock.elapsedRealtime() - lastReadyAt;
        if (keepResult(status, installedWorkspace, lastReadyDeviceName, deviceKey(device), ageMs)) emit();
        else updateState("device_attached", "");
    }

    static boolean keepResult(String status, String workspace, String previous, String current, long ageMs) {
        // USB descriptors can match after reboot or on another tablet of the same model.
        // Only a pending helper registration must survive a longer detach.
        return "ready".equals(status) && (!workspace.isEmpty()
                || (ageMs >= 0 && ageMs < REENUMERATION_MS && previous.equals(current)));
    }

    static String stableKey(int vendor, int product, String description) {
        return vendor + ":" + product + ":" + description;
    }

    private static String deviceKey(UsbDevice device) {
        return stableKey(device.getVendorId(), device.getProductId(), describeUsbDevice(device));
    }

    private void beginForDeviceForced(UsbDevice device) {
        beginForDeviceForced(device, null);
    }

    private void beginForDeviceForced(UsbDevice device, Download request) {
        if (usbManager == null || running.get() || permissionPending.get()) return;
        if (usbManager.hasPermission(device)) {
            runSession(device, request);
            return;
        }
        if (!permissionPending.compareAndSet(false, true)) return;
        pendingInstall = request;
        pendingDevice = device.getDeviceName();
        updateState("requesting_permission", "");
        Intent permissionIntent = new Intent(ACTION_USB_PERMISSION);
        permissionIntent.setPackage(context.getPackageName());
        int flags = PendingIntent.FLAG_UPDATE_CURRENT
                | (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S ? PendingIntent.FLAG_MUTABLE : 0);
        PendingIntent pending = PendingIntent.getBroadcast(context, 0, permissionIntent, flags);
        usbManager.requestPermission(device, pending);
    }

    private void runSession(UsbDevice device, Download request) {
        if (!running.compareAndSet(false, true)) return;
        noDeviceWatchdog.cancel();
        installingHelper = request != null;
        updateState(request == null ? "connecting" : "downloading", "");
        worker.execute(() -> {
            try {
                UsbAdbSession.Installer installer = request == null ? null : request.download();
                if (destroyed) return;
                AdbKeyPair keyPair = keyStore.loadOrCreate();
                AndroidUsbBulkTransport transport = openTransport(device);
                UsbAdbSession.Result result = UsbAdbSession.enableTcpip(
                        transport,
                        keyPair,
                        UsbAdbSession.DEFAULT_TCPIP_PORT,
                        stage -> {
                            if ("launch".equals(stage) || "enabling_tcpip".equals(stage)) portMayHaveOpened = true;
                            updateState(stage, "");
                        }, installer);
                installedWorkspace = request == null ? "" : request.workspace;
                installingHelper = false;
                saveLastResult(result);
                lastReadyDeviceName = deviceKey(device);
                lastReadyAt = android.os.SystemClock.elapsedRealtime();
                updateState("ready", "");
            } catch (UsbAdbSession.SessionException sessionError) {
                updateState("error", sessionError.code);
            } catch (Exception failure) {
                updateState("error", "downloading".equals(status) ? "downloading" : "usb-adb-failed");
            } finally {
                running.set(false);
            }
        });
    }

    private AndroidUsbBulkTransport openTransport(UsbDevice device) throws IOException {
        UsbInterface adbInterface = findAdbInterface(device);
        if (adbInterface == null) {
            throw new UsbAdbSession.SessionException("no-adb-interface", "USB device does not expose an ADB interface");
        }
        UsbEndpoint in = null;
        UsbEndpoint out = null;
        for (int i = 0; i < adbInterface.getEndpointCount(); i++) {
            UsbEndpoint ep = adbInterface.getEndpoint(i);
            if (ep.getType() != UsbConstants.USB_ENDPOINT_XFER_BULK) continue;
            if (ep.getDirection() == UsbConstants.USB_DIR_IN) in = ep;
            else if (ep.getDirection() == UsbConstants.USB_DIR_OUT) out = ep;
        }
        if (in == null || out == null) {
            throw new UsbAdbSession.SessionException("no-adb-interface", "ADB USB endpoints missing");
        }
        UsbDeviceConnection connection = usbManager.openDevice(device);
        if (connection == null) {
            throw new UsbAdbSession.SessionException("usb-open-failed", "Could not open USB device connection");
        }
        if (!connection.claimInterface(adbInterface, true)) {
            connection.close();
            throw new UsbAdbSession.SessionException("usb-claim-failed", "Could not claim ADB USB interface");
        }
        return new AndroidUsbBulkTransport(connection, adbInterface, in, out);
    }

    private UsbDevice findAttachedAdbDevice() {
        if (usbManager == null) return null;
        for (UsbDevice device : usbManager.getDeviceList().values()) {
            if (findAdbInterface(device) != null) return device;
        }
        return null;
    }

    static UsbInterface findAdbInterface(UsbDevice device) {
        if (device == null) return null;
        for (int i = 0; i < device.getInterfaceCount(); i++) {
            UsbInterface iface = device.getInterface(i);
            if (iface.getInterfaceClass() == ADB_CLASS
                    && iface.getInterfaceSubclass() == ADB_SUBCLASS
                    && iface.getInterfaceProtocol() == ADB_PROTOCOL) {
                return iface;
            }
        }
        return null;
    }

    private static String describeUsbDevice(UsbDevice device) {
        String product = device.getProductName();
        String manufacturer = device.getManufacturerName();
        if (product != null && !product.trim().isEmpty()) {
            if (manufacturer != null && !manufacturer.trim().isEmpty()
                    && !product.toLowerCase().startsWith(manufacturer.trim().toLowerCase())) {
                return manufacturer.trim() + " " + product.trim();
            }
            return product.trim();
        }
        return String.format("%04x:%04x", device.getVendorId(), device.getProductId());
    }

    @SuppressWarnings("deprecation")
    private static UsbDevice extractUsbDevice(Intent intent) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            return intent.getParcelableExtra(UsbManager.EXTRA_DEVICE, UsbDevice.class);
        }
        return intent.getParcelableExtra(UsbManager.EXTRA_DEVICE);
    }

    private void updateState(String nextStatus, String nextError) {
        synchronized (stateLock) {
            status = nextStatus;
            error = nextError == null ? "" : nextError;
            if (!destroyed && usbHostSupported && usbManager != null
                    && UsbAdbNoDeviceWatchdog.STATUS_WAITING_DEVICE.equals(nextStatus)) {
                armNoUsbDeviceWatchdog();
            } else {
                noDeviceWatchdog.cancel();
            }
        }
        emit();
    }

    private void armNoUsbDeviceWatchdog() {
        noDeviceWatchdog.arm(this::onNoUsbDeviceTimeout);
    }

    private void onNoUsbDeviceTimeout() {
        boolean transitioned = false;
        synchronized (stateLock) {
            if (destroyed) return;
            boolean hasAnyUsbDevice = usbManager != null && !usbManager.getDeviceList().isEmpty();
            if (UsbAdbNoDeviceWatchdog.shouldEnterNoUsbDevice(status, running.get(), hasAnyUsbDevice)) {
                status = UsbAdbNoDeviceWatchdog.STATUS_NO_USB_DEVICE;
                transitioned = true;
            }
        }
        if (transitioned) {
            emit();
        }
    }

    private boolean isUsbPowerPlugged() {
        try {
            Intent battery = context.registerReceiver(null, new IntentFilter(Intent.ACTION_BATTERY_CHANGED));
            if (battery == null) return false;
            int plugged = battery.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0);
            return UsbAdbNoDeviceWatchdog.isUsbPowerPlugged(plugged);
        } catch (Exception ignored) {
            return false;
        }
    }

    private Intent resolveUsbSettingsIntent() {
        PackageManager pm = context.getPackageManager();
        if (pm == null) return null;
        Intent[] candidates = new Intent[] {
                new Intent("android.settings.USB_SETTINGS"),
                new Intent().setClassName("com.android.settings", "com.android.settings.Settings$UsbDetailsActivity"),
        };
        for (Intent candidate : candidates) {
            ResolveInfo info = pm.resolveActivity(candidate, PackageManager.MATCH_DEFAULT_ONLY);
            if (info != null && info.activityInfo != null && info.activityInfo.exported) {
                return candidate;
            }
        }
        return null;
    }

    private void emit() {
        if (onStateChanged != null) {
            onStateChanged.accept(state());
        }
    }

    private static final class AndroidUsbBulkTransport implements UsbAdbSocket.UsbBulkTransport {
        private final UsbDeviceConnection connection;
        private final UsbInterface adbInterface;
        private final UsbEndpoint inEndpoint;
        private final UsbEndpoint outEndpoint;

        AndroidUsbBulkTransport(
                UsbDeviceConnection connection,
                UsbInterface adbInterface,
                UsbEndpoint inEndpoint,
                UsbEndpoint outEndpoint) {
            this.connection = connection;
            this.adbInterface = adbInterface;
            this.inEndpoint = inEndpoint;
            this.outEndpoint = outEndpoint;
        }

        @Override
        public int read(byte[] buffer, int timeoutMs) {
            return connection.bulkTransfer(inEndpoint, buffer, buffer.length, timeoutMs);
        }

        @Override
        public int write(byte[] data, int length, int timeoutMs) {
            return connection.bulkTransfer(outEndpoint, data, length, timeoutMs);
        }

        @Override
        public int maxPacketSize() {
            return outEndpoint.getMaxPacketSize();
        }

        @Override
        public void close() {
            try { connection.releaseInterface(adbInterface); } catch (Exception ignored) {}
            try { connection.close(); } catch (Exception ignored) {}
        }
    }
}
