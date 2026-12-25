package com.cretli.devicehelper;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.TimeUnit;

/**
 * Runs fixed root commands. The only variable part of any command is an address that
 * passed {@link Protocol#isServerAddress}; nothing else from the network reaches a shell.
 */
final class RootShell implements DeviceOpener.Root {
    private final boolean startWatchdog;

    RootShell() { this(true); }

    RootShell(boolean startWatchdog) { this.startWatchdog = startWatchdog; }

    static final String SCRIPT = "/data/adb/service.d/99-cretli-adb.sh";
    private static final String EARLY = "/data/adb/post-fs-data.d/99-cretli-adb.sh";
    private static final String STATE = "/data/adb/cretli-adb";
    private static final int TIMEOUT_SECONDS = 20;
    private static final int NO_SU = -2;

    @Override
    public DeviceOpener.Access access() {
        DeviceOpener.Result result = run("id", null);
        if (result.exitCode == NO_SU) return DeviceOpener.Access.ABSENT;
        return result.ok() && result.output.contains("uid=0")
                ? DeviceOpener.Access.GRANTED : DeviceOpener.Access.DENIED;
    }

    @Override
    public DeviceOpener.Result install(String script) {
        String staged = STATE + "/staged.sh";
        // The staged copy must protect the device before anything is put into the boot path.
        DeviceOpener.Result prepared = run("mkdir -p " + STATE + " && cat > " + staged
                + " && sh " + staged + " prepare", script);
        if (!prepared.ok()) return prepared;
        DeviceOpener.Result copied = run("mkdir -p /data/adb/service.d /data/adb/post-fs-data.d"
                + " && cp " + staged + " " + EARLY + " && chmod 700 " + EARLY
                + " && cp " + staged + " " + SCRIPT + ".tmp && chmod 700 " + SCRIPT + ".tmp"
                + " && mv " + SCRIPT + ".tmp " + SCRIPT, null);
        // USB setup must receive the result before the watchdog restarts adbd.
        // StatusActivity starts the regular service immediately afterwards.
        if (!copied.ok() || !startWatchdog) return copied;
        // Restarts the watchdog, so an updated script takes over at once.
        return run("nohup sh " + SCRIPT + " </dev/null >/dev/null 2>&1 &", null);
    }

    @Override
    public DeviceOpener.Result open(String address) {
        if (!Protocol.isServerAddress(address)) return new DeviceOpener.Result(2, "error=bad_address");
        return run("sh " + SCRIPT + " open " + address, null);
    }

    DeviceOpener.Result status() {
        return run("sh " + SCRIPT + " status", null);
    }

    /** Runs the bundled copy, so disabling also works when the installed file is gone. */
    @Override
    public DeviceOpener.Result disable(String script) {
        String copy = STATE + "/disable.sh";
        return run("mkdir -p " + STATE + " && cat > " + copy + " && sh " + copy + " disable", script);
    }

    private DeviceOpener.Result run(String command, String input) {
        Process process;
        try {
            process = new ProcessBuilder("su", "-c", command).redirectErrorStream(true).start();
        } catch (IOException e) {
            return new DeviceOpener.Result(NO_SU, "no su");
        }
        try {
            ByteArrayOutputStream output = new ByteArrayOutputStream();
            InputStream stdout = process.getInputStream();
            Thread reader = new Thread(() -> copy(stdout, output));
            reader.start();
            try (OutputStream stdin = process.getOutputStream()) {
                if (input != null) stdin.write(input.getBytes(StandardCharsets.UTF_8));
            }
            if (!process.waitFor(TIMEOUT_SECONDS, TimeUnit.SECONDS)) {
                return new DeviceOpener.Result(-1, "timeout");
            }
            reader.join(1000);
            return new DeviceOpener.Result(process.exitValue(),
                    new String(output.toByteArray(), StandardCharsets.UTF_8));
        } catch (IOException e) {
            return new DeviceOpener.Result(-1, "su failed");
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            return new DeviceOpener.Result(-1, "interrupted");
        } finally {
            process.destroy();
        }
    }

    private static void copy(InputStream in, ByteArrayOutputStream out) {
        byte[] buffer = new byte[1024];
        try {
            for (int n; (n = in.read(buffer)) >= 0; ) out.write(buffer, 0, n);
        } catch (IOException ignored) {
            // The process was destroyed.
        }
    }
}
