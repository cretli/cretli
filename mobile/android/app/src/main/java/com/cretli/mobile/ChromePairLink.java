package com.cretli.mobile;

/** Only an opaque challenge is accepted. The app keeps its configured server. */
final class ChromePairLink {
    static String parse(String value) {
        if (value == null || !value.matches("(?:cretli://pair-chrome/|CRETLI:PHONE:1:)[0-9a-f]{48}")) return null;
        return value.substring(value.length() - 48);
    }
}
