package com.cretli.mobile;

import static org.junit.Assert.*;

import dadb.AdbKeyPair;
import java.io.File;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import org.junit.Test;

public class UsbAdbSessionTest {
    private static final int A_CNXN = 0x4e584e43;
    private static final int A_AUTH = 0x48545541;
    private static final int A_OPEN = 0x4e45504f;
    private static final int A_OKAY = 0x59414b4f;
    private static final int A_CLSE = 0x45534c43;
    private static final int A_WRTE = 0x45545257;
    private static final int AUTH_TOKEN = 1;
    private static final int AUTH_SIGNATURE = 2;
    private static final int AUTH_RSAPUBLICKEY = 3;

    @Test public void missingApkIsDifferentFromAuthenticationOrKeyFailure() throws Exception {
        for (String resource : new String[]{"apk-info", "apk"}) {
            assertEquals("helper-apk-missing", assertThrows(UsbAdbSession.SessionException.class,
                    () -> UsbHelperDownload.checkResponse(resource, 404)).code);
        }
        assertFalse(assertThrows(IOException.class, () -> UsbHelperDownload.checkResponse("public-key", 404))
                instanceof UsbAdbSession.SessionException);
    }

    @Test public void reenumerationPreservesInstalledResultWithoutOpeningAnotherSession() {
        String first = UsbAdbHelper.stableKey(1, 2, "Phone");
        String again = UsbAdbHelper.stableKey(1, 2, "Phone");
        assertTrue(UsbAdbHelper.keepResult("ready", "", first, again, 9999));
        assertFalse(UsbAdbHelper.keepResult("ready", "", first, again, 10000));
        assertFalse(UsbAdbHelper.keepResult("ready", "", first, again, 120000));
        assertTrue(UsbAdbHelper.keepResult("ready", "/project", first, "changed descriptor", 120000));
        assertFalse(UsbAdbHelper.keepResult("ready", "", first, "other", 100));
        assertFalse(UsbAdbHelper.keepResult("waiting_device", "", first, again, 100));
    }

    private static final String HASH = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    private static final String KEY = new String(new char[122]).replace((char) 0, 'A') + "==";

    private UsbAdbSession.Installer installer(String hash, String key) throws IOException {
        return new UsbInstaller(new byte[]{97, 98, 99}, 3, hash, key);
    }

    @Test public void rejectsChecksumAndShellInjectionBeforeInstall() throws Exception {
        assertEquals("checksum", assertThrows(UsbAdbSession.SessionException.class,
                () -> installer("bad", KEY)).code);
        assertEquals("provision", assertThrows(UsbAdbSession.SessionException.class,
                () -> installer(HASH, KEY + ";id")).code);
        assertEquals("checking_target", assertThrows(UsbAdbSession.SessionException.class,
                () -> installer(HASH, KEY).run("SERIAL$(id)", (cmd, input) -> {
                    assertEquals("shell:getprop ro.build.version.sdk", cmd);
                    return "33";
                }, null)).code);
    }

    private UsbAdbSession.Service fakeInstaller(String provision, String mode) {
        return (cmd, bytes) -> {
            if (cmd.contains("getprop")) return "33";
            if (cmd.equals("exec:cmd package install -r -S 3")) {
                assertArrayEquals(new byte[]{97,98,99}, bytes);
                return "Success";
            }
            if (cmd.contains("--method provision")) {
                assertTrue(cmd.contains("serial:s:TEST123 "));
                return "Result: Bundle[{result=" + provision + "}]";
            }
            if (cmd.contains("whitelist")) return "user,com.cretli.devicehelper,10123";
            if (cmd.contains("--method usbSetup")) return "Result: Bundle[{result=" + mode + "}]";
            if (cmd.contains("pm grant")) return "granted";
            if (cmd.contains("StatusActivity")) return "Status: ok";
            throw new AssertionError(cmd);
        };
    }

    @Test public void installsInOrderAndGrantsOnlyWithoutRoot() throws Exception {
        for (String mode : new String[]{"wireless", "protected"}) {
            List<String> stages = new ArrayList<>();
            installer(HASH, KEY).run("TEST123", fakeInstaller("provisioned", mode), stages::add);
            assertEquals("checking_target installing provision whitelist firewall "
                    + (mode.equals("wireless") ? "grant " : "") + "launch", String.join(" ", stages));
        }
    }

    @Test public void refusesContentErrorsEvenWhenShellSucceeded() throws Exception {
        for (String failure : new String[]{"rejected: bad serial", "failed: not saved", "unprovisioned"}) {
            assertEquals("provision", assertThrows(UsbAdbSession.SessionException.class, () ->
                    installer(HASH, KEY).run("TEST123", fakeInstaller(failure, "wireless"), null)).code);
        }
        assertEquals("firewall", assertThrows(UsbAdbSession.SessionException.class, () ->
                installer(HASH, KEY).run("TEST123", fakeInstaller("provisioned", "root_denied"), null)).code);
    }

    @Test public void rawApkTransferPrecedesTcpipAndFailureStopsIt() throws Exception {
        File dir = Files.createTempDirectory("cretli-usb-install-").toFile();
        try {
            AdbKeyPair key = new UsbAdbKeyStore(dir).loadOrCreate();
            for (boolean success : new boolean[]{true, false}) {
                FakeUsbAdbd adbd = new FakeUsbAdbd(false, "192.168.1.0/24 dev wlan0 src 192.168.1.42\n", false);
                adbd.installSuccess = success;
                List<String> stages = new ArrayList<>();
                if (success) {
                    UsbAdbSession.enableTcpip(adbd, key, 5555, stages::add, installer(HASH, KEY));
                    assertEquals(1, adbd.tcpipOpens);
                    assertEquals("launch", stages.get(stages.size() - 2));
                    assertEquals("enabling_tcpip", stages.get(stages.size() - 1));
                } else {
                    assertEquals("installing", assertThrows(UsbAdbSession.SessionException.class, () ->
                        UsbAdbSession.enableTcpip(adbd, key, 5555, stages::add, installer(HASH, KEY))).code);
                    assertEquals(0, adbd.tcpipOpens);
                }
                assertArrayEquals(new byte[]{97, 98, 99}, adbd.received);
            }
        } finally {
            for (File f : dir.listFiles() != null ? dir.listFiles() : new File[0]) f.delete();
            dir.delete();
        }
    }

    @Test
    public void fullUsbAdbFlowWithRsaPromptReadsInfoAndEnablesTcpip() throws Exception {
        File dir = Files.createTempDirectory("cretli-usb-adb-session-").toFile();
        try {
            AdbKeyPair keyPair = new UsbAdbKeyStore(dir).loadOrCreate();
            FakeUsbAdbd adbd = new FakeUsbAdbd(true, "192.168.1.0/24 dev wlan0 src 192.168.1.42\n", false);
            List<String> stages = new ArrayList<>();

            UsbAdbSession.Result result = UsbAdbSession.enableTcpip(adbd, keyPair, 5555, stages::add);

            assertEquals("192.168.1.42", result.ip);
            assertEquals(5555, result.port);
            assertEquals("MI PAD 4", result.model);
            assertEquals("MIPAD4SERIAL", result.serialno);
            assertTrue(result.tcpipOutput.contains("5555"));
            assertTrue("Expected waiting_rsa stage", stages.contains("waiting_rsa"));
            assertTrue("Expected reading_info stage", stages.contains("reading_info"));
            assertTrue("Expected enabling_tcpip stage", stages.contains("enabling_tcpip"));
            assertTrue("Header and payload must be separate USB transfers", adbd.sawSeparateHeaderAndPayload);
        } finally {
            for (File f : dir.listFiles() != null ? dir.listFiles() : new File[0]) f.delete();
            dir.delete();
        }
    }

    @Test
    public void failsWithNoWifiWhenTargetHasNoPrivateIp() throws Exception {
        File dir = Files.createTempDirectory("cretli-usb-adb-nowifi-").toFile();
        try {
            AdbKeyPair keyPair = new UsbAdbKeyStore(dir).loadOrCreate();
            FakeUsbAdbd adbd = new FakeUsbAdbd(false, "", false);

            try {
                UsbAdbSession.enableTcpip(adbd, keyPair, 5555, null);
                fail("Expected SessionException(no-wifi)");
            } catch (UsbAdbSession.SessionException expected) {
                assertEquals("no-wifi", expected.code);
            }
        } finally {
            for (File f : dir.listFiles() != null ? dir.listFiles() : new File[0]) f.delete();
            dir.delete();
        }
    }

    @Test
    public void failsWithRsaRejectedWhenUserDeniesConsent() throws Exception {
        File dir = Files.createTempDirectory("cretli-usb-adb-reject-").toFile();
        try {
            AdbKeyPair keyPair = new UsbAdbKeyStore(dir).loadOrCreate();
            FakeUsbAdbd adbd = new FakeUsbAdbd(true, "192.168.1.0/24 dev wlan0 src 192.168.1.42\n", true);

            try {
                UsbAdbSession.enableTcpip(adbd, keyPair, 5555, null);
                fail("Expected SessionException(rsa-rejected)");
            } catch (UsbAdbSession.SessionException expected) {
                assertEquals("rsa-rejected", expected.code);
            }
        } finally {
            for (File f : dir.listFiles() != null ? dir.listFiles() : new File[0]) f.delete();
            dir.delete();
        }
    }

    @Test
    public void skipsTcpipWhenAdbdAlreadyListensOnPort() throws Exception {
        File dir = Files.createTempDirectory("cretli-usb-adb-already-").toFile();
        try {
            AdbKeyPair keyPair = new UsbAdbKeyStore(dir).loadOrCreate();
            FakeUsbAdbd adbd = new FakeUsbAdbd(false, "192.168.1.0/24 dev wlan0 src 192.168.1.42\n", false);
            adbd.tcpPortProp = "5555";

            UsbAdbSession.Result result = UsbAdbSession.enableTcpip(adbd, keyPair, 5555, null);

            assertEquals("192.168.1.42", result.ip);
            assertEquals(0, adbd.tcpipOpens);
        } finally {
            for (File f : dir.listFiles() != null ? dir.listFiles() : new File[0]) f.delete();
            dir.delete();
        }
    }

    @Test
    public void treatsTransportDropAfterTcpipOpenAsSuccess() throws Exception {
        File dir = Files.createTempDirectory("cretli-usb-adb-drop-").toFile();
        try {
            AdbKeyPair keyPair = new UsbAdbKeyStore(dir).loadOrCreate();
            FakeUsbAdbd adbd = new FakeUsbAdbd(false, "192.168.1.0/24 dev wlan0 src 192.168.1.42\n", false);
            adbd.dropOnTcpip = true;

            UsbAdbSession.Result result = UsbAdbSession.enableTcpip(adbd, keyPair, 5555, null);

            assertEquals("192.168.1.42", result.ip);
            assertEquals(5555, result.port);
            assertEquals(1, adbd.tcpipOpens);
        } finally {
            for (File f : dir.listFiles() != null ? dir.listFiles() : new File[0]) f.delete();
            dir.delete();
        }
    }

    /**
     * Minimal in-memory mock of Android's USB adbd daemon for exercising real dadb protocol
     * frames over UsbAdbSocket without hardware.
     */
    private static final class FakeUsbAdbd implements UsbAdbSocket.UsbBulkTransport {
        private final boolean requireRsaPrompt;
        private final String ipRouteOutput;
        private final boolean rejectRsa;
        private final BlockingQueue<byte[]> toHost = new LinkedBlockingQueue<>();
        private int pendingCmd = 0;
        private int pendingArg0 = 0;
        private int pendingPayloadLen = -1;
        boolean installSuccess;
        byte[] received;
        private int nextRemoteId = 10;
        volatile boolean sawSeparateHeaderAndPayload = false;
        volatile String tcpPortProp = "";
        volatile boolean dropOnTcpip = false;
        volatile int tcpipOpens = 0;
        private volatile boolean closed = false;

        FakeUsbAdbd(boolean requireRsaPrompt, String ipRouteOutput, boolean rejectRsa) {
            this.requireRsaPrompt = requireRsaPrompt;
            this.ipRouteOutput = ipRouteOutput;
            this.rejectRsa = rejectRsa;
        }

        @Override
        public int read(byte[] buffer, int timeoutMs) throws IOException {
            try {
                byte[] next = toHost.poll(2, TimeUnit.SECONDS);
                if (next == null || closed) return -1;
                if (next.length == 0) return -1; // EOF signal
                System.arraycopy(next, 0, buffer, 0, next.length);
                return next.length;
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                return -1;
            }
        }

        @Override
        public int write(byte[] data, int length, int timeoutMs) {
            if (length == 0) return 0; // ZLP
            if (pendingPayloadLen < 0) {
                assertEquals("USB ADB header must be sent as exact 24-byte transfer", 24, length);
                ByteBuffer buf = ByteBuffer.wrap(data, 0, 24).order(ByteOrder.LITTLE_ENDIAN);
                pendingCmd = buf.getInt(0);
                pendingArg0 = buf.getInt(4);
                pendingPayloadLen = buf.getInt(12);
                if (pendingPayloadLen == 0) {
                    handlePacket(pendingCmd, pendingArg0, new byte[0]);
                    pendingPayloadLen = -1;
                }
            } else {
                sawSeparateHeaderAndPayload = true;
                assertEquals(pendingPayloadLen, length);
                byte[] payload = new byte[length];
                System.arraycopy(data, 0, payload, 0, length);
                handlePacket(pendingCmd, pendingArg0, payload);
                pendingPayloadLen = -1;
            }
            return length;
        }

        private void handlePacket(int cmd, int arg0, byte[] payload) {
            if (cmd == A_CNXN) {
                if (requireRsaPrompt) {
                    enqueue(A_AUTH, AUTH_TOKEN, 0, new byte[20]);
                } else {
                    enqueue(A_CNXN, 0x01000000, 4096, "device::ro.product.model=MI PAD 4;features=shell_v2,cmd\0".getBytes(StandardCharsets.UTF_8));
                }
            } else if (cmd == A_AUTH) {
                if (arg0 == AUTH_SIGNATURE) {
                    // Reject unknown signature so dadb sends AUTH_RSAPUBLICKEY.
                    enqueue(A_AUTH, AUTH_TOKEN, 0, new byte[20]);
                } else if (arg0 == AUTH_RSAPUBLICKEY) {
                    if (rejectRsa) {
                        toHost.offer(new byte[0]); // simulate disconnect/rejection
                    } else {
                        enqueue(A_CNXN, 0x01000000, 4096, "device::ro.product.model=MI PAD 4;features=shell_v2,cmd\0".getBytes(StandardCharsets.UTF_8));
                    }
                }
            } else if (cmd == A_WRTE) {
                received = payload;
                int remoteId = nextRemoteId - 1;
                enqueue(A_OKAY, remoteId, arg0, new byte[0]);
                enqueue(A_WRTE, remoteId, arg0, (installSuccess ? "Success" : "Failure").getBytes(StandardCharsets.UTF_8));
                enqueue(A_CLSE, remoteId, arg0, new byte[0]);
            } else if (cmd == A_OPEN) {
                String dest = new String(payload, StandardCharsets.UTF_8).replace("\0", "");
                int localId = arg0;
                int remoteId = nextRemoteId++;
                if (dest.startsWith("tcpip:")) {
                    tcpipOpens++;
                    if (dropOnTcpip) {
                        toHost.offer(new byte[0]); // link dies right after OPEN, before any reply
                        return;
                    }
                }
                enqueue(A_OKAY, remoteId, localId, new byte[0]);
                if (dest.equals("exec:cmd package install -r -S 3")) return;
                String reply;
                if (dest.equals("shell:getprop ro.product.model")) reply = "MI PAD 4\n";
                else if (dest.equals("shell:getprop ro.serialno")) reply = "MIPAD4SERIAL\n";
                else if (dest.equals("shell:getprop service.adb.tcp.port")) reply = tcpPortProp.isEmpty() ? "" : tcpPortProp + "\n";
                else if (dest.contains("version.sdk")) reply = "33";
                else if (dest.contains("--method provision")) reply = "Result: Bundle[{result=provisioned}]";
                else if (dest.contains("whitelist")) reply = "user,com.cretli.devicehelper,10123";
                else if (dest.contains("--method usbSetup")) reply = "Result: Bundle[{result=protected}]";
                else if (dest.contains("StatusActivity")) reply = "Status: ok";
                else if (dest.equals("shell:ip route")) reply = ipRouteOutput;
                else if (dest.startsWith("tcpip:")) reply = "restarting in TCP mode port: 5555\n";
                else reply = "";
                if (!reply.isEmpty()) {
                    enqueue(A_WRTE, remoteId, localId, reply.getBytes(StandardCharsets.UTF_8));
                }
                enqueue(A_CLSE, remoteId, localId, new byte[0]);
            }
        }

        private void enqueue(int cmd, int arg0, int arg1, byte[] payload) {
            int checksum = 0;
            for (byte b : payload) checksum += (b & 0xFF);
            ByteBuffer header = ByteBuffer.allocate(24).order(ByteOrder.LITTLE_ENDIAN);
            header.putInt(cmd);
            header.putInt(arg0);
            header.putInt(arg1);
            header.putInt(payload.length);
            header.putInt(checksum);
            header.putInt(cmd ^ 0xFFFFFFFF);
            toHost.offer(header.array());
            if (payload.length > 0) {
                toHost.offer(payload);
            }
        }

        @Override
        public int maxPacketSize() {
            return 512;
        }

        @Override
        public void close() {
            closed = true;
            toHost.offer(new byte[0]);
        }
    }
}
