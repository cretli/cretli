package com.cretli.mobile;

/** A share can acquire one authenticated session; it can never acquire a replacement. */
final class ShareBinding {
    private final String origin;
    private String cookie;
    private boolean pinned, valid = true;
    ShareBinding(String origin, String cookie) {
        this.origin = ServerPolicy.serverOrigin(origin);
        this.cookie = cookie == null ? "" : cookie;
        pinned = cookie != null;
    }
    boolean check(String selected, String currentCookie) {
        String current = currentCookie == null ? "" : currentCookie;
        if (!valid || !origin.equals(selected) || pinned && !cookie.equals(current)) { valid = false; return false; }
        if (!pinned) { cookie = current; pinned = true; }
        return true;
    }
    void invalidate() { valid = false; }
}
