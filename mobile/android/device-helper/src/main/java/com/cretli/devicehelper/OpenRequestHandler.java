package com.cretli.devicehelper;

import java.security.PublicKey;
import java.security.SecureRandom;
import java.util.function.LongSupplier;

/** Decides whether a request may open ADB. Free of Android APIs so every refusal is unit tested. */
final class OpenRequestHandler {
    /** Trust anchor written by the adb shell; null fields mean "not provisioned". */
    static final class Trust {
        final PublicKey key;
        final String serial;

        Trust(PublicKey key, String serial) {
            this.key = key;
            this.serial = serial;
        }
    }

    interface TrustSource {
        /** @return the provisioned trust anchor, or null. */
        Trust load();
    }

    /** Only called after the request passed every check. Returns the reply without the version. */
    interface PortOpener {
        String open(String address);
    }

    /** One per connection; usable for exactly one request. */
    static final class Challenge {
        final String nonce;
        private final long expiresAt;
        private boolean used;

        private Challenge(String nonce, long expiresAt) {
            this.nonce = nonce;
            this.expiresAt = expiresAt;
        }
    }

    private final TrustSource trust;
    private final PortOpener opener;
    private final LongSupplier monotonicMillis;
    private final SecureRandom random = new SecureRandom();

    OpenRequestHandler(TrustSource trust, PortOpener opener, LongSupplier monotonicMillis) {
        this.trust = trust;
        this.opener = opener;
        this.monotonicMillis = monotonicMillis;
    }

    Challenge newChallenge() {
        return new Challenge(Protocol.newNonce(random),
                monotonicMillis.getAsLong() + Protocol.NONCE_TTL_SECONDS * 1000L);
    }

    static String greeting(Challenge challenge) {
        return Protocol.VERSION + " CHALLENGE " + challenge.nonce + " " + Protocol.NONCE_TTL_SECONDS;
    }

    static String error(String code) {
        return Protocol.VERSION + " ERR " + code;
    }

    /** @param source textual address of the connection peer, as seen by this device. */
    String handle(Challenge challenge, String line, String source) {
        boolean used;
        synchronized (challenge) {
            used = challenge.used;
            challenge.used = true;
        }
        String[] parts = line.split(" ", -1);
        if (parts.length != 5 || !Protocol.VERSION.equals(parts[0]) || !"OPEN".equals(parts[1])) {
            return error("bad_request");
        }
        String nonce = parts[2];
        String address = parts[3];
        String signature = parts[4];
        if (used || !challenge.nonce.equals(nonce)) return error("nonce_invalid");
        if (monotonicMillis.getAsLong() >= challenge.expiresAt) return error("nonce_expired");
        Trust anchor = trust.load();
        if (anchor == null) return error("not_provisioned");
        if (!Protocol.isServerAddress(address)) return error("bad_request");
        byte[] payload = Protocol.signedPayload(nonce, anchor.serial, address);
        if (!Protocol.verify(anchor.key, payload, signature)) return error("bad_signature");
        if (!address.equals(source)) return error("source_mismatch");
        return Protocol.VERSION + " " + opener.open(address);
    }
}
