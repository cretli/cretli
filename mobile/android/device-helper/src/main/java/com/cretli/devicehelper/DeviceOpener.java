package com.cretli.devicehelper;

import java.io.IOException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.locks.ReentrantLock;

/**
 * Every change of the ADB state (open, install, disable) goes through here, under one lock
 * shared by the service and the status screen. Root: firewalled TCP ADB. No root:
 * Wireless Debugging on API 30+, otherwise unsupported.
 */
final class DeviceOpener implements OpenRequestHandler.PortOpener {
    enum Access { GRANTED, DENIED, ABSENT }

    static final class Result {
        final int exitCode;
        final String output;

        Result(int exitCode, String output) {
            this.exitCode = exitCode;
            this.output = output;
        }

        boolean ok() {
            return exitCode == 0;
        }
    }

    interface Root {
        Access access();

        /** Preflights, installs and starts the boot script. */
        Result install(String script);

        Result open(String address);

        Result disable(String script);
    }

    interface Wireless {
        boolean supported();

        boolean permitted();

        boolean isOn();

        boolean set(boolean on);
    }

    interface State {
        boolean enabled();

        /** @return false when the value could not be persisted. */
        boolean setEnabled(boolean value);

        /** True from before the first installation until a confirmed removal. */
        boolean scriptInstalled();

        boolean setScriptInstalled(boolean value);

        void recordEvent(String event);

        String bootScript() throws IOException;
    }

    static final int LOCK_WAIT_SECONDS = 10;
    private static final ReentrantLock LOCK = new ReentrantLock(true);

    private final State state;
    private final Root root;
    private final Wireless wireless;

    DeviceOpener(State state, Root root, Wireless wireless) {
        this.state = state;
        this.root = root;
        this.wireless = wireless;
    }

    @Override
    public String open(String address) {
        boolean locked = false;
        try {
            locked = LOCK.tryLock(LOCK_WAIT_SECONDS, TimeUnit.SECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
        if (!locked) return "ERR busy";
        try {
            String reply = openLocked(address);
            state.recordEvent(address + " " + reply);
            return reply;
        } finally {
            LOCK.unlock();
        }
    }

    private String openLocked(String address) {
        // disable() clears the flag before taking the lock, so this check cannot be stale.
        if (!state.enabled()) return "ERR disabled";
        Access access = root.access();
        if (access == Access.GRANTED) {
            Result result = root.open(address);
            if (result.ok()) return "OK tcpip " + Protocol.ADB_PORT + " " + Protocol.OPEN_SECONDS;
            return result.output.contains("error=firewall") ? "ERR firewall" : "ERR open_failed";
        }
        // A rooted device that lost the grant must not silently switch to another mechanism.
        if (state.scriptInstalled()) return "ERR open_failed";
        if (!wireless.supported()) return "ERR unsupported";
        if (!wireless.permitted()) return "ERR no_permission";
        if (!state.enabled()) return "ERR disabled";
        // The port is random; the server finds it through mDNS.
        return wireless.set(true) && wireless.isOn() ? "OK wireless" : "ERR open_failed";
    }

    /** Installs or updates the boot script on a rooted device. */
    String install() {
        LOCK.lock();
        try {
            if (!state.enabled()) return "disabled";
            Access access = root.access();
            if (access == Access.ABSENT && !state.scriptInstalled()) return "wireless";
            if (access != Access.GRANTED) return "root_denied";
            String script = state.bootScript();
            if (!state.setScriptInstalled(true)) {
                state.recordEvent("install failed: state not saved");
                return "failed";
            }
            Result result = root.install(script);
            if (!result.ok()) state.recordEvent("install failed: " + result.output.trim());
            return result.ok() ? "protected" : "failed";
        } catch (IOException e) {
            state.recordEvent("install failed: script unreadable");
            return "failed";
        } finally {
            LOCK.unlock();
        }
    }

    /** @return null when everything is confirmed off, otherwise what could not be done. */
    String disable() {
        // Outside the lock: queued and later requests see the flag at once.
        boolean saved = state.setEnabled(false);
        LOCK.lock();
        try {
            String failure = disableRoot();
            String wirelessFailure = disableWireless();
            if (failure == null) failure = wirelessFailure;
            if (failure == null && !saved) failure = "state not saved";
            state.recordEvent(failure == null ? "disabled" : "disable incomplete: " + failure);
            return failure;
        } finally {
            LOCK.unlock();
        }
    }

    private String disableRoot() {
        Access access = root.access();
        if (access == Access.DENIED) return "root access denied";
        if (access == Access.ABSENT) {
            return state.scriptInstalled() ? "root unavailable, boot script remains" : null;
        }
        try {
            Result result = root.disable(state.bootScript());
            if (!result.ok()) return "script: " + result.output.trim();
        } catch (IOException e) {
            return "script unreadable";
        }
        return state.setScriptInstalled(false) ? null : "state not saved";
    }

    private String disableWireless() {
        if (!wireless.supported() || !wireless.isOn()) return null;
        if (!wireless.permitted()) return "no permission to turn Wireless Debugging off";
        return wireless.set(false) && !wireless.isOn() ? null : "Wireless Debugging still on";
    }
}
