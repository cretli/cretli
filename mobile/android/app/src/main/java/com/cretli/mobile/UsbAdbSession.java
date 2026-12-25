package com.cretli.mobile;

import dadb.AdbConnection;
import dadb.AdbKeyPair;
import dadb.AdbStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import okio.BufferedSource;

/**
 * Executes the ADB-over-USB sequence against an attached Android device using dadb:
 * 1. Authenticate (triggering the RSA consent prompt on first connection).
 * 2. Read target model, hardware serial, and Wi-Fi IPv4 address while USB ADB is active.
 * 3. Open the `tcpip:5555` service to switch the target adbd into TCP/IP mode.
 */
final class UsbAdbSession {
    static final int DEFAULT_TCPIP_PORT = 5555;

    interface ProgressListener {
        void onStage(String stage);
    }

    static final class Result {
        final String ip;
        final int port;
        final String model;
        final String serialno;
        final String tcpipOutput;

        Result(String ip, int port, String model, String serialno, String tcpipOutput) {
            this.ip = ip;
            this.port = port;
            this.model = model;
            this.serialno = serialno;
            this.tcpipOutput = tcpipOutput;
        }
    }

    static final class SessionException extends IOException {
        final String code;

        SessionException(String code, String message, Throwable cause) {
            super(message, cause);
            this.code = code;
        }

        SessionException(String code, String message) {
            this(code, message, null);
        }
    }

    private UsbAdbSession() {}

    static Result enableTcpip(
            UsbAdbSocket.UsbBulkTransport transport,
            AdbKeyPair keyPair,
            int port,
            ProgressListener listener) throws IOException {
        return enableTcpip(transport, keyPair, port, listener, null);
    }

    static Result enableTcpip(UsbAdbSocket.UsbBulkTransport transport, AdbKeyPair keyPair,
            int port, ProgressListener listener, Installer installer) throws IOException {
        final boolean[] rsaPromptSent = {false};
        notifyStage(listener, "connecting");
        try (UsbAdbSocket socket = new UsbAdbSocket(transport, () -> {
            rsaPromptSent[0] = true;
            notifyStage(listener, "waiting_rsa");
        })) {
            AdbConnection connection;
            try {
                connection = AdbConnection.Companion.connect(socket, keyPair);
            } catch (Exception error) {
                if (rsaPromptSent[0]) {
                    throw new SessionException("rsa-rejected", "RSA authorization was rejected or timed out", error);
                }
                throw new SessionException("connect-failed", "ADB handshake over USB failed", error);
            }
            try (AdbConnection active = connection) {
                notifyStage(listener, "reading_info");
                String model = sanitizeLine(runService(active, "shell:getprop ro.product.model"));
                String serialno = sanitizeLine(runService(active, "shell:getprop ro.serialno"));
                String ip = resolveWifiIp(active);
                if (ip.isEmpty()) {
                    throw new SessionException("no-wifi", "Target device has no private Wi-Fi IPv4 address");
                }
                if (installer != null) {
                    installer.run(serialno, (destination, data) -> runService(active, destination, data), listener);
                }
                // adbd restarts after `tcpip:` and the target re-enumerates on USB; if TCP mode is already
                // active, skip the restart so a re-attach cannot loop.
                String currentPort = sanitizeLine(safeService(active, "shell:getprop service.adb.tcp.port"));
                if (currentPort.equals(String.valueOf(port))) {
                    return new Result(ip, port, model, serialno, "already in TCP mode port: " + port);
                }
                notifyStage(listener, "enabling_tcpip");
                String tcpipOutput;
                try {
                    tcpipOutput = sanitizeLine(runService(active, "tcpip:" + port));
                } catch (IOException | RuntimeException dropped) {
                    // adbd restarting tears down the USB link before the reply arrives: probable success.
                    tcpipOutput = "";
                }
                return new Result(ip, port, model, serialno, tcpipOutput);
            }
        }
    }

    interface Service {
        String run(String destination, byte[] data) throws IOException;
    }

    interface Installer {
        void run(String serial, Service adb, ProgressListener listener) throws IOException;
    }

    private static String resolveWifiIp(AdbConnection connection) {
        String routeOut = safeService(connection, "shell:ip route");
        String ip = UsbAdbIpParser.parseIpRoute(routeOut);
        if (!ip.isEmpty()) return ip;

        String addrOut = safeService(connection, "shell:ip -4 addr show wlan0");
        ip = UsbAdbIpParser.parseIpAddr(addrOut);
        if (!ip.isEmpty()) return ip;

        String propOut = safeService(connection, "shell:getprop dhcp.wlan0.ipaddress");
        return UsbAdbIpParser.parseDhcpProp(propOut);
    }

    private static String safeService(AdbConnection connection, String destination) {
        try {
            return runService(connection, destination);
        } catch (Exception ignored) {
            return "";
        }
    }

    private static String runService(AdbConnection connection, String destination) throws IOException {
        return runService(connection, destination, null);
    }

    private static String runService(AdbConnection connection, String destination, byte[] input) throws IOException {
        AdbStream stream = connection.open(destination);
        try {
            // Older Android USB hosts truncate a single bulk transfer above 16 KiB.
            if (input != null) {
                for (int offset = 0; offset < input.length; offset += 16384) {
                    stream.getSink().write(input, offset, Math.min(16384, input.length - offset)).flush();
                }
            }
            BufferedSource source = stream.getSource();
            byte[] bytes = source.readByteArray();
            return new String(bytes, StandardCharsets.UTF_8);
        } finally {
            try { stream.close(); } catch (Exception ignored) {}
        }
    }

    private static String sanitizeLine(String value) {
        if (value == null) return "";
        return value.replaceAll("[\\r\\n\\t]+", " ").trim();
    }

    static void notifyStage(ProgressListener listener, String stage) {
        if (listener != null) listener.onStage(stage);
    }
}
