package com.cretli.mobile;

import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Locale;

/** Pure policy shared by the Activity and JVM regression tests. */
public final class ServerPolicy {
    private ServerPolicy() {}

    public static String serverOrigin(String input) {
        if (input == null) throw new IllegalArgumentException("invalid");
        String value = input.trim();
        URI uri = parse(value);
        String path = uri.getRawPath();
        if (!"https".equalsIgnoreCase(uri.getScheme()) || uri.getRawUserInfo() != null
                || uri.getRawQuery() != null || uri.getRawFragment() != null
                || (path != null && !path.isEmpty() && !"/".equals(path))) {
            throw new IllegalArgumentException("invalid");
        }
        String origin = origin(uri);
        // Keep Capacitor's bundled bootstrap origin reserved for local assets.
        if ("https://localhost".equals(origin)) throw new IllegalArgumentException("invalid");
        return origin;
    }

    private static URI parse(String value) {
        if (value.isEmpty() || value.matches(".*[\\s\\p{Cntrl}\\\\].*")) throw new IllegalArgumentException("invalid");
        try {
            URI uri = new URI(value);
            if (uri.getHost() == null || uri.getRawUserInfo() != null || uri.getPort() == 0
                    || uri.getPort() > 65535 || uri.getRawAuthority().endsWith(":")) {
                throw new IllegalArgumentException("invalid");
            }
            return uri;
        } catch (java.net.URISyntaxException error) {
            throw new IllegalArgumentException("invalid", error);
        }
    }

    private static String origin(URI uri) {
        String host = uri.getHost().toLowerCase(Locale.ROOT);
        int port = uri.getPort();
        return uri.getScheme().toLowerCase(Locale.ROOT) + "://" + host
            + (port == -1 || port == 443 && "https".equalsIgnoreCase(uri.getScheme())
                || port == 80 && "http".equalsIgnoreCase(uri.getScheme()) ? "" : ":" + port);
    }

    public static boolean trusted(String target, String configured) {
        try {
            URI uri = parse(target);
            return "https".equalsIgnoreCase(uri.getScheme()) && origin(uri).equals(serverOrigin(configured));
        } catch (RuntimeException error) { return false; }
    }

    public static boolean bridgeAllowed(String source, String configured, boolean mainFrame, boolean authenticated) {
        return mainFrame && authenticated && trusted(source, configured);
    }

    public static boolean external(String target) {
        try {
            String scheme = parse(target).getScheme();
            return "https".equalsIgnoreCase(scheme) || "http".equalsIgnoreCase(scheme);
        } catch (RuntimeException error) { return false; }
    }

    public static String profile(String server) {
        try {
            byte[] hash = MessageDigest.getInstance("SHA-256").digest(serverOrigin(server).getBytes(StandardCharsets.UTF_8));
            StringBuilder name = new StringBuilder("cretli-");
            for (byte b : hash) name.append(String.format(Locale.ROOT, "%02x", b & 0xff));
            return name.toString();
        } catch (java.security.NoSuchAlgorithmException error) { throw new IllegalStateException(error); }
    }
}
