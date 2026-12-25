package com.cretli.devicehelper;

import java.security.GeneralSecurityException;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.Signature;
import java.security.spec.ECGenParameterSpec;
import java.util.Base64;

final class Fixtures {
    static final String SERIAL = "abc123def";
    static final String SERVER = "192.168.1.10";

    static KeyPair keys() throws GeneralSecurityException {
        KeyPairGenerator generator = KeyPairGenerator.getInstance("EC");
        generator.initialize(new ECGenParameterSpec("secp256r1"));
        return generator.generateKeyPair();
    }

    static String sign(KeyPair keys, String nonce, String serial, String address)
            throws GeneralSecurityException {
        Signature signature = Signature.getInstance("SHA256withECDSA");
        signature.initSign(keys.getPrivate());
        signature.update(Protocol.signedPayload(nonce, serial, address));
        return Base64.getEncoder().encodeToString(signature.sign());
    }

    static String request(String nonce, String address, String signature) {
        return "DH1 OPEN " + nonce + " " + address + " " + signature;
    }
}
