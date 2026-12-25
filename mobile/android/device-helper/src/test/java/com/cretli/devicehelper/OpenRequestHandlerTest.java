package com.cretli.devicehelper;

import static com.cretli.devicehelper.Fixtures.SERIAL;
import static com.cretli.devicehelper.Fixtures.SERVER;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import org.junit.Before;
import org.junit.Test;

import java.math.BigInteger;
import java.security.GeneralSecurityException;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.interfaces.ECPublicKey;
import java.security.spec.ECFieldFp;
import java.security.spec.ECParameterSpec;
import java.security.spec.ECPoint;
import java.security.spec.EllipticCurve;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;

public class OpenRequestHandlerTest {
    private final List<String> opened = new ArrayList<>();
    private long now = 1000;
    private KeyPair keys;
    private OpenRequestHandler.Trust trust;
    private OpenRequestHandler handler;

    @Before
    public void setUp() throws Exception {
        keys = Fixtures.keys();
        trust = new OpenRequestHandler.Trust(keys.getPublic(), SERIAL);
        handler = new OpenRequestHandler(() -> trust, address -> {
            opened.add(address);
            return "OK tcpip 5555 60";
        }, () -> now);
    }

    private String signed(OpenRequestHandler.Challenge c, KeyPair pair, String serial, String address)
            throws Exception {
        return Fixtures.request(c.nonce, address, Fixtures.sign(pair, c.nonce, serial, address));
    }

    private void refused(String code, String reply) {
        assertEquals("DH1 ERR " + code, reply);
        assertTrue("port must stay closed", opened.isEmpty());
    }

    @Test
    public void validRequestOpensForTheSignedAddressOnly() throws Exception {
        OpenRequestHandler.Challenge c = handler.newChallenge();
        String reply = handler.handle(c, signed(c, keys, SERIAL, SERVER), SERVER);
        assertEquals("DH1 OK tcpip 5555 60", reply);
        assertEquals(List.of(SERVER), opened);
    }

    @Test
    public void wrongSignatureDoesNotOpen() throws Exception {
        OpenRequestHandler.Challenge c = handler.newChallenge();
        refused("bad_signature", handler.handle(c, Fixtures.request(c.nonce, SERVER,
                Base64.getEncoder().encodeToString(new byte[70])), SERVER));
        c = handler.newChallenge();
        refused("bad_signature", handler.handle(c, Fixtures.request(c.nonce, SERVER, "!!!"), SERVER));
    }

    @Test
    public void signatureForAnotherSerialOrAddressDoesNotOpen() throws Exception {
        OpenRequestHandler.Challenge c = handler.newChallenge();
        refused("bad_signature", handler.handle(c, signed(c, keys, "otherserial", SERVER), SERVER));
        c = handler.newChallenge();
        String signature = Fixtures.sign(keys, c.nonce, SERIAL, SERVER);
        refused("bad_signature", handler.handle(c,
                Fixtures.request(c.nonce, "192.168.1.66", signature), "192.168.1.66"));
    }

    @Test
    public void foreignKeyDoesNotOpen() throws Exception {
        OpenRequestHandler.Challenge c = handler.newChallenge();
        refused("bad_signature", handler.handle(c, signed(c, Fixtures.keys(), SERIAL, SERVER), SERVER));
    }

    @Test
    public void replayedRequestDoesNotOpenAgain() throws Exception {
        OpenRequestHandler.Challenge c = handler.newChallenge();
        String request = signed(c, keys, SERIAL, SERVER);
        handler.handle(c, request, SERVER);
        opened.clear();
        refused("nonce_invalid", handler.handle(c, request, SERVER));
        refused("nonce_invalid", handler.handle(handler.newChallenge(), request, SERVER));
    }

    @Test
    public void oldSignatureWithFreshNonceDoesNotOpen() throws Exception {
        OpenRequestHandler.Challenge old = handler.newChallenge();
        String signature = Fixtures.sign(keys, old.nonce, SERIAL, SERVER);
        OpenRequestHandler.Challenge fresh = handler.newChallenge();
        refused("bad_signature",
                handler.handle(fresh, Fixtures.request(fresh.nonce, SERVER, signature), SERVER));
    }

    @Test
    public void aFailedAttemptBurnsTheNonce() throws Exception {
        OpenRequestHandler.Challenge c = handler.newChallenge();
        refused("bad_request", handler.handle(c, "junk", SERVER));
        refused("nonce_invalid", handler.handle(c, signed(c, keys, SERIAL, SERVER), SERVER));
    }

    @Test
    public void expiredNonceDoesNotOpen() throws Exception {
        OpenRequestHandler.Challenge c = handler.newChallenge();
        now += Protocol.NONCE_TTL_SECONDS * 1000L;
        refused("nonce_expired", handler.handle(c, signed(c, keys, SERIAL, SERVER), SERVER));
    }

    @Test
    public void mismatchedSourceDoesNotOpen() throws Exception {
        OpenRequestHandler.Challenge c = handler.newChallenge();
        refused("source_mismatch", handler.handle(c, signed(c, keys, SERIAL, SERVER), "192.168.1.11"));
    }

    @Test
    public void unprovisionedDeviceDoesNotOpen() throws Exception {
        trust = null;
        OpenRequestHandler.Challenge c = handler.newChallenge();
        refused("not_provisioned", handler.handle(c, signed(c, keys, SERIAL, SERVER), SERVER));
    }

    @Test
    public void addressMustBeACanonicalRemoteIpv4() throws Exception {
        for (String bad : new String[] {"127.0.0.1", "0.0.0.0", "224.0.0.1", "192.168.1.010",
                "192.168.1.256", "192.168.1.0/24", "server.local", "1.2.3.4;reboot", "::1", ""}) {
            OpenRequestHandler.Challenge c = handler.newChallenge();
            refused("bad_request", handler.handle(c, signed(c, keys, SERIAL, bad), bad));
        }
    }

    @Test
    public void onlyP256PublicKeysAreAccepted() throws Exception {
        Protocol.parsePublicKey(Base64.getEncoder().encodeToString(keys.getPublic().getEncoded()));
        KeyPairGenerator rsa = KeyPairGenerator.getInstance("RSA");
        rsa.initialize(2048);
        String rsaKey = Base64.getEncoder().encodeToString(rsa.generateKeyPair().getPublic().getEncoded());
        for (String bad : new String[] {rsaKey, "not base64 !", "", null}) {
            assertThrows(GeneralSecurityException.class, () -> Protocol.parsePublicKey(bad));
        }
    }

    @Test
    public void anotherCurveWithA256BitOrderIsRejected() throws Exception {
        // secp256k1
        ECParameterSpec k1 = new ECParameterSpec(
                new EllipticCurve(new ECFieldFp(new BigInteger(
                        "fffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2f", 16)),
                        BigInteger.ZERO, BigInteger.valueOf(7)),
                new ECPoint(
                        new BigInteger("79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798", 16),
                        new BigInteger("483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8", 16)),
                new BigInteger("fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141", 16), 1);
        assertEquals(256, k1.getOrder().bitLength());
        ECPublicKey key = new ECPublicKey() {
            @Override public ECPoint getW() { return k1.getGenerator(); }
            @Override public ECParameterSpec getParams() { return k1; }
            @Override public String getAlgorithm() { return "EC"; }
            @Override public String getFormat() { return null; }
            @Override public byte[] getEncoded() { return null; }
        };
        assertThrows(GeneralSecurityException.class, () -> Protocol.requireP256(key));
        Protocol.requireP256(keys.getPublic());
    }
}
