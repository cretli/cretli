package com.cretli.mobile;

public final class ShareBindingProbe {
    public static void main(String[] args) {
        ShareBinding binding = new ShareBinding("https://example.com", "session-a");
        if (!binding.check("https://example.com", "session-a")) throw new AssertionError("same session");
        if (binding.check("https://other.example", "session-a")) throw new AssertionError("foreign server");
        if (binding.check("https://example.com", "session-a")) throw new AssertionError("invalid binding revived");
        binding = new ShareBinding("https://example.com", "session-a");
        if (binding.check("https://example.com", "session-b")) throw new AssertionError("replaced session");
        binding = new ShareBinding("https://example.com", "session-a");
        if (binding.check("https://example.com", null)) throw new AssertionError("logout");
        binding = new ShareBinding("https://example.com", null);
        if (!binding.check("https://example.com", "first-login")) throw new AssertionError("initial login");
        if (binding.check("https://example.com", "replacement-login")) throw new AssertionError("second login");
        binding = new ShareBinding("https://example.com", "session-a");
        binding.invalidate();
        if (binding.check("https://example.com", "session-a")) throw new AssertionError("cancelled");
        System.out.println("ShareBinding: session/server/logout/cancel isolation ok");
    }
}
