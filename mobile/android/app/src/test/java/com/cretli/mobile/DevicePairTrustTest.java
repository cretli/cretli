package com.cretli.mobile;

import static org.junit.Assert.*;

import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import javax.net.ssl.X509TrustManager;
import org.junit.Test;

public class DevicePairTrustTest {
    private static X509Certificate cert(String pem) throws Exception { return DevicePairTrust.parseSinglePem(pem); }

    private static void assertRejected(X509TrustManager manager, X509Certificate... chain) {
        try {
            manager.checkServerTrusted(chain, "ECDHE_ECDSA");
            fail("chain must be rejected");
        } catch (CertificateException expected) { /* ok */ }
    }

    @Test
    public void fixtureFingerprintsMatch() throws Exception {
        assertEquals(DevicePairFixtures.CA_A_FINGERPRINT, DevicePairTrust.fingerprint(cert(DevicePairFixtures.CA_A)));
    }

    @Test
    public void acceptsLeafSignedByPinnedCa() throws Exception {
        X509TrustManager manager = DevicePairTrust.pinnedTrustManager(DevicePairFixtures.CA_A_FINGERPRINT);
        manager.checkServerTrusted(new X509Certificate[] {cert(DevicePairFixtures.LEAF_A), cert(DevicePairFixtures.CA_A)}, "ECDHE_ECDSA");
    }

    @Test
    public void rejectsUnrelatedLeafWithCorrectCaAppended() throws Exception {
        X509TrustManager manager = DevicePairTrust.pinnedTrustManager(DevicePairFixtures.CA_A_FINGERPRINT);
        assertRejected(manager, cert(DevicePairFixtures.LEAF_B), cert(DevicePairFixtures.CA_A));
    }

    @Test
    public void rejectsChainWithoutCaOfPinnedFingerprint() throws Exception {
        X509TrustManager manager = DevicePairTrust.pinnedTrustManager(DevicePairFixtures.CA_A_FINGERPRINT);
        assertRejected(manager, cert(DevicePairFixtures.LEAF_B), cert(DevicePairFixtures.CA_B));
        assertRejected(manager, cert(DevicePairFixtures.LEAF_A));
        assertRejected(manager, cert(DevicePairFixtures.CA_A));
    }

    @Test
    public void rejectsPinnedFingerprintOfNonCaCertificate() throws Exception {
        X509TrustManager manager = DevicePairTrust.pinnedTrustManager(DevicePairFixtures.LEAF_A_FINGERPRINT);
        assertRejected(manager, cert(DevicePairFixtures.LEAF_A), cert(DevicePairFixtures.LEAF_A));
    }

    @Test
    public void rejectsExpiredLeaf() throws Exception {
        X509TrustManager manager = DevicePairTrust.pinnedTrustManager(DevicePairFixtures.CA_A_FINGERPRINT);
        assertRejected(manager, cert(DevicePairFixtures.LEAF_A_EXPIRED), cert(DevicePairFixtures.CA_A));
    }

    @Test
    public void downloadedPemMustMatchFingerprint() throws Exception {
        assertNotNull(DevicePairTrust.verifyDownloadedCa(DevicePairFixtures.CA_A, DevicePairFixtures.CA_A_FINGERPRINT));
        try {
            DevicePairTrust.verifyDownloadedCa(DevicePairFixtures.CA_B, DevicePairFixtures.CA_A_FINGERPRINT);
            fail("other fingerprint must be rejected");
        } catch (CertificateException expected) { /* ok */ }
        try {
            DevicePairTrust.verifyDownloadedCa(DevicePairFixtures.CA_A + DevicePairFixtures.CA_B, DevicePairFixtures.CA_A_FINGERPRINT);
            fail("multiple certificates must be rejected");
        } catch (CertificateException expected) { /* ok */ }
    }

    @Test
    public void downloadedLeafIsNotAccepted() throws Exception {
        try {
            DevicePairTrust.verifyDownloadedCa(DevicePairFixtures.LEAF_A, DevicePairFixtures.LEAF_A_FINGERPRINT);
            fail("non-CA must be rejected");
        } catch (CertificateException expected) { /* ok */ }
    }
}
