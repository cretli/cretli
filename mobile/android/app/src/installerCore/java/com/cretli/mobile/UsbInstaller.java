package com.cretli.mobile;

import static com.cretli.mobile.UsbAdbSession.notifyStage;

import com.cretli.mobile.UsbAdbSession.ProgressListener;
import com.cretli.mobile.UsbAdbSession.Service;
import com.cretli.mobile.UsbAdbSession.SessionException;
import java.io.IOException;

final class UsbInstaller implements UsbAdbSession.Installer {
    static final String PACKAGE = "com.cretli.devicehelper";
    private static final String CALL = "shell:content call --uri content://" + PACKAGE + ".provision --method ";

    private final byte[] apk;
    private final String key;

    UsbInstaller(byte[] apk, int size, String sha256, String key) throws IOException {
        StringBuilder digest = new StringBuilder();
        try {
            for (byte b : java.security.MessageDigest.getInstance("SHA-256").digest(apk))
                digest.append(String.format(java.util.Locale.ROOT, "%02x", b & 255));
        } catch (java.security.NoSuchAlgorithmException e) {
            throw new IOException(e);
        }
        if (size <= 0 || apk.length != size || !sha256.equalsIgnoreCase(digest.toString()))
            throw new SessionException("checksum", "APK checksum mismatch");
        if (!key.matches("[A-Za-z0-9+/]{122}=="))
            throw new SessionException("provision", "Invalid public key");
        this.apk = apk;
        this.key = key;
    }

    @Override public void run(String serial, Service adb, ProgressListener listener) throws IOException {
        String step = "checking_target";
        try {
            notifyStage(listener, step);
            String sdk = adb.run("shell:getprop ro.build.version.sdk", null).trim();
            if (!serial.matches("[A-Za-z0-9._-]{4,64}") || !sdk.matches("[0-9]{2,3}") || Integer.parseInt(sdk) < 28)
                throw new IOException();
            step = "installing";
            notifyStage(listener, step);
            // Raw exec, without a PTY. PackageManager consumes exactly -S bytes.
            if (!adb.run("exec:cmd package install -r -S " + apk.length, apk).trim().equals("Success"))
                throw new IOException();
            step = "provision";
            notifyStage(listener, step);
            String reply = adb.run(CALL + "provision --extra key:s:" + key + " --extra serial:s:" + serial
                    + " --extra usb:b:true", null).trim();
            if (!reply.equals("Result: Bundle[{result=provisioned}]")) throw new IOException();
            step = "whitelist";
            notifyStage(listener, step);
            adb.run("shell:dumpsys deviceidle whitelist +" + PACKAGE, null);
            if (!adb.run("shell:dumpsys deviceidle whitelist", null).contains("," + PACKAGE + ","))
                throw new IOException();
            step = "firewall";
            notifyStage(listener, step);
            String setup = adb.run(CALL + "usbSetup", null).trim();
            if (setup.equals("Result: Bundle[{result=wireless}]")) {
                if (Integer.parseInt(sdk) < 30) throw new SessionException("unsupported-target", "Root required");
                step = "grant";
                notifyStage(listener, step);
                String grant = adb.run("shell:pm grant " + PACKAGE
                        + " android.permission.WRITE_SECURE_SETTINGS && echo granted", null);
                if (!grant.trim().equals("granted")) throw new IOException();
            } else if (!setup.equals("Result: Bundle[{result=protected}]")) {
                throw new IOException();
            }
            step = "launch";
            notifyStage(listener, step);
            String started = adb.run("shell:am start -W -n " + PACKAGE + "/.StatusActivity", null);
            if (!started.contains("Status: ok")) throw new IOException();
        } catch (SessionException e) {
            throw e;
        } catch (Exception e) {
            throw new SessionException(step, "USB setup failed");
        }
    }
}
