package com.cretli.mobile;

/** Executes production policy without an Android runtime. */
public final class ServerPolicyProbe {
    public static void main(String[] args) {
        try {
            switch (args[0]) {
                case "parse": System.out.println(ServerPolicy.serverOrigin(args[1])); break;
                case "trusted": System.out.println(ServerPolicy.trusted(args[1], args[2])); break;
                case "bridge": System.out.println(ServerPolicy.bridgeAllowed(args[1], args[2], Boolean.parseBoolean(args[3]), Boolean.parseBoolean(args[4]))); break;
                case "external": System.out.println(ServerPolicy.external(args[1])); break;
                case "profile": System.out.println(ServerPolicy.profile(args[1])); break;
                default: throw new IllegalArgumentException("Unknown test command");
            }
        } catch (IllegalArgumentException error) { System.out.println("REJECTED"); }
    }
}
