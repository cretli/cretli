package com.cretli.mobile;

import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Extracts a private IPv4 address from Android shell outputs (`ip route`, `ip -4 addr show wlan0`,
 * `getprop dhcp.wlan0.ipaddress`). Rejects loopback, link-local, and public addresses.
 */
final class UsbAdbIpParser {
    private static final Pattern ROUTE_SRC = Pattern.compile("\\bsrc\\s+(\\d{1,3}(?:\\.\\d{1,3}){3})\\b");
    private static final Pattern INET_ADDR = Pattern.compile("\\binet\\s+(\\d{1,3}(?:\\.\\d{1,3}){3})(?:/\\d{1,2})?\\b");
    private static final Pattern BARE_IPV4 = Pattern.compile("^\\s*(\\d{1,3}(?:\\.\\d{1,3}){3})\\s*$");

    private UsbAdbIpParser() {}

    static String parseIpRoute(String output) {
        if (output == null || output.isEmpty()) return "";
        String fallback = "";
        for (String line : output.split("\\r?\\n")) {
            Matcher matcher = ROUTE_SRC.matcher(line);
            if (!matcher.find()) continue;
            String candidate = matcher.group(1);
            if (!isPrivateIpv4(candidate)) continue;
            if (line.contains("dev wlan") || line.contains("dev wl")) {
                return candidate;
            }
            if (fallback.isEmpty()) {
                fallback = candidate;
            }
        }
        return fallback;
    }

    static String parseIpAddr(String output) {
        if (output == null || output.isEmpty()) return "";
        for (String line : output.split("\\r?\\n")) {
            Matcher matcher = INET_ADDR.matcher(line);
            if (!matcher.find()) continue;
            String candidate = matcher.group(1);
            if (isPrivateIpv4(candidate)) return candidate;
        }
        return "";
    }

    static String parseDhcpProp(String output) {
        if (output == null) return "";
        Matcher matcher = BARE_IPV4.matcher(output.trim());
        if (!matcher.matches()) return "";
        String candidate = matcher.group(1);
        return isPrivateIpv4(candidate) ? candidate : "";
    }

    /** Accepts RFC1918 private LAN IPv4 addresses only (CGNAT 100.64/10 is rejected, matching the server's `via: lan` guard). */
    static boolean isPrivateIpv4(String ip) {
        if (ip == null) return false;
        String[] parts = ip.split("\\.");
        if (parts.length != 4) return false;
        int[] octets = new int[4];
        for (int i = 0; i < 4; i++) {
            try {
                int value = Integer.parseInt(parts[i]);
                if (value < 0 || value > 255) return false;
                octets[i] = value;
            } catch (NumberFormatException ignored) {
                return false;
            }
        }
        int a = octets[0];
        int b = octets[1];
        if (a == 10) return true;
        if (a == 172 && b >= 16 && b <= 31) return true;
        return a == 192 && b == 168;
    }
}
