package com.cretli.devicehelper;

import java.nio.charset.StandardCharsets;
import java.security.AlgorithmParameters;
import java.security.GeneralSecurityException;
import java.security.KeyFactory;
import java.security.PublicKey;
import java.security.SecureRandom;
import java.security.Signature;
import java.security.interfaces.ECPublicKey;
import java.security.spec.ECGenParameterSpec;
import java.security.spec.ECParameterSpec;
import java.security.spec.X509EncodedKeySpec;
import java.util.Base64;
import java.util.regex.Pattern;

/** Wire format of docs/android-device-helper.md. The server must match it byte for byte. */
final class Protocol {
    static final int LISTEN_PORT = 38555;
    static final int ADB_PORT = 5555;
    static final int OPEN_SECONDS = 60;
    static final int NONCE_TTL_SECONDS = 30;
    static final int MAX_LINE_BYTES = 512;
    static final String VERSION = "DH1";
    private static final String SIGNING_DOMAIN = "cretli-device-helper/v1";

    private static final String OCTET = "(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])";
    private static final Pattern IPV4 = Pattern.compile("(" + OCTET + "\\.){3}" + OCTET);
    private static final Pattern SERIAL = Pattern.compile("[A-Za-z0-9._-]{4,64}");

    private Protocol() {}

    /** Canonical dotted quad of a single remote host: no loopback, wildcard or multicast. */
    static boolean isServerAddress(String value) {
        if (value == null || !IPV4.matcher(value).matches()) return false;
        int first = Integer.parseInt(value.substring(0, value.indexOf('.')));
        return first != 0 && first != 127 && first < 224;
    }

    static boolean isSerial(String value) {
        return value != null && SERIAL.matcher(value).matches();
    }

    static String newNonce(SecureRandom random) {
        byte[] bytes = new byte[32];
        random.nextBytes(bytes);
        return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
    }

    static byte[] signedPayload(String nonce, String serial, String address) {
        return (SIGNING_DOMAIN + "\nopen\n" + nonce + "\n" + serial + "\n" + address + "\n")
                .getBytes(StandardCharsets.UTF_8);
    }

    /** Base64 X.509 SubjectPublicKeyInfo of a P-256 key; anything else is rejected. */
    static PublicKey parsePublicKey(String base64) throws GeneralSecurityException {
        byte[] der;
        try {
            der = Base64.getDecoder().decode(base64);
        } catch (IllegalArgumentException | NullPointerException e) {
            throw new GeneralSecurityException("key is not base64");
        }
        PublicKey key = KeyFactory.getInstance("EC").generatePublic(new X509EncodedKeySpec(der));
        requireP256(key);
        return key;
    }

    /** Compares the whole domain: other curves have 256-bit orders too. */
    static void requireP256(PublicKey key) throws GeneralSecurityException {
        if (!(key instanceof ECPublicKey)) throw new GeneralSecurityException("key is not P-256");
        AlgorithmParameters parameters = AlgorithmParameters.getInstance("EC");
        parameters.init(new ECGenParameterSpec("secp256r1"));
        ECParameterSpec expected = parameters.getParameterSpec(ECParameterSpec.class);
        ECParameterSpec actual = ((ECPublicKey) key).getParams();
        if (!expected.getCurve().equals(actual.getCurve())
                || !expected.getGenerator().equals(actual.getGenerator())
                || !expected.getOrder().equals(actual.getOrder())
                || expected.getCofactor() != actual.getCofactor()) {
            throw new GeneralSecurityException("key is not P-256");
        }
    }

    static boolean verify(PublicKey key, byte[] payload, String signatureBase64) {
        try {
            Signature signature = Signature.getInstance("SHA256withECDSA");
            signature.initVerify(key);
            signature.update(payload);
            return signature.verify(Base64.getDecoder().decode(signatureBase64));
        } catch (GeneralSecurityException | IllegalArgumentException e) {
            return false;
        }
    }
}
