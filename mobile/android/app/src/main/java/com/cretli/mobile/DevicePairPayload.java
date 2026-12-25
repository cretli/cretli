package com.cretli.mobile;

import java.util.Arrays;
import java.util.regex.Pattern;

/**
 * Strict parser for the pairing QR payload {@code CRETLI:PAIR:1:<origin>|<caSha256Hex>|<code>}.
 * Any deviation yields {@code null}. The one-time code is held in a char array so it can be wiped.
 */
final class DevicePairPayload {
    static final String PREFIX = "CRETLI:PAIR:1:";
    private static final Pattern ORIGIN = Pattern.compile(
            "^https://(\\[[0-9a-f:.]+\\]|[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)(?::([1-9][0-9]{0,4}))?$");
    private static final Pattern FINGERPRINT = Pattern.compile("^[0-9a-f]{64}$");
    private static final Pattern CODE = Pattern.compile("^[A-Za-z0-9_-]{43}$");

    final String origin;
    final String caFingerprint;
    private char[] code;

    private DevicePairPayload(String origin, String caFingerprint, char[] code) {
        this.origin = origin;
        this.caFingerprint = caFingerprint;
        this.code = code;
    }

    /** @return the parsed payload or {@code null} when the input is not a valid pairing payload. */
    static DevicePairPayload parse(String raw) {
        if (raw == null || !raw.startsWith(PREFIX)) return null;
        for (int i = 0; i < raw.length(); i++) {
            char c = raw.charAt(i);
            if (c <= 0x20 || c == 0x7f || Character.isWhitespace(c)) return null;
        }
        String[] parts = raw.substring(PREFIX.length()).split("\\|", -1);
        if (parts.length != 3) return null;
        java.util.regex.Matcher origin = ORIGIN.matcher(parts[0]);
        if (!origin.matches()) return null;
        // Mirror the server's canonical origin: the default port is never spelled out.
        String port = origin.group(2);
        if (port != null && (Integer.parseInt(port) > 65535 || port.equals("443"))) return null;
        if (!FINGERPRINT.matcher(parts[1]).matches() || !CODE.matcher(parts[2]).matches()) return null;
        return new DevicePairPayload(parts[0], parts[1], parts[2].toCharArray());
    }

    /** @return a copy of the code, or {@code null} after {@link #wipe()}. */
    synchronized String code() {
        return code == null ? null : new String(code);
    }

    synchronized boolean wiped() { return code == null; }

    synchronized void wipe() {
        if (code != null) Arrays.fill(code, '\0');
        code = null;
    }
}
