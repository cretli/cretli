package com.cretli.mobile;

import java.io.ByteArrayInputStream;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.cert.CertificateException;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collection;
import java.util.List;
import java.util.Locale;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLSocketFactory;
import javax.net.ssl.TrustManager;
import javax.net.ssl.TrustManagerFactory;
import javax.net.ssl.X509TrustManager;

/**
 * Trust material for the single {@code /api/tls/ca.pem} request of the QR pairing flow.
 * The trust store never contains anything but the CA whose SHA-256 fingerprint came from the QR.
 */
final class DevicePairTrust {
    private DevicePairTrust() {}

    static String sha256Hex(byte[] der) throws GeneralSecurityException {
        byte[] digest = MessageDigest.getInstance("SHA-256").digest(der);
        StringBuilder out = new StringBuilder(64);
        for (byte b : digest) out.append(String.format(Locale.ROOT, "%02x", b));
        return out.toString();
    }

    static String fingerprint(X509Certificate certificate) throws GeneralSecurityException {
        return sha256Hex(certificate.getEncoded());
    }

    /** Parses a PEM body holding exactly one certificate. */
    static X509Certificate parseSinglePem(String pem) throws GeneralSecurityException {
        if (pem == null) throw new CertificateException("empty PEM");
        CertificateFactory factory = CertificateFactory.getInstance("X.509");
        Collection<?> parsed = factory.generateCertificates(new ByteArrayInputStream(pem.getBytes(StandardCharsets.US_ASCII)));
        if (parsed.size() != 1) throw new CertificateException("expected exactly one certificate");
        Object only = parsed.iterator().next();
        if (!(only instanceof X509Certificate)) throw new CertificateException("not an X.509 certificate");
        return (X509Certificate) only;
    }

    /**
     * Accepts the downloaded PEM only when it is one in-date CA certificate whose fingerprint equals
     * the fingerprint from the QR.
     */
    static X509Certificate verifyDownloadedCa(String pem, String expectedFingerprint) throws GeneralSecurityException {
        X509Certificate certificate = parseSinglePem(pem);
        if (!fingerprint(certificate).equals(expectedFingerprint)) throw new CertificateException("CA fingerprint mismatch");
        if (certificate.getBasicConstraints() < 0) throw new CertificateException("not a CA certificate");
        certificate.checkValidity();
        return certificate;
    }

    static X509TrustManager pinnedTrustManager(String caFingerprint) {
        return new PinnedCaTrustManager(caFingerprint);
    }

    static SSLSocketFactory socketFactory(String caFingerprint) throws GeneralSecurityException {
        SSLContext context = SSLContext.getInstance("TLS");
        context.init(null, new TrustManager[] {pinnedTrustManager(caFingerprint)}, null);
        return context.getSocketFactory();
    }

    /**
     * Finds the CA with the pinned fingerprint in the presented chain, builds a KeyStore containing only
     * that CA and runs full PKIX validation (signatures, validity) of the certificates below it.
     */
    static final class PinnedCaTrustManager implements X509TrustManager {
        private final String fingerprint;

        PinnedCaTrustManager(String fingerprint) { this.fingerprint = fingerprint; }

        @Override public void checkServerTrusted(X509Certificate[] chain, String authType) throws CertificateException {
            if (chain == null || chain.length < 2) throw new CertificateException("chain does not include the pinned CA");
            try {
                int caIndex = -1;
                for (int i = 0; i < chain.length; i++) {
                    if (fingerprint(chain[i]).equals(fingerprint)) { caIndex = i; break; }
                }
                if (caIndex < 1) throw new CertificateException("no certificate matches the pinned CA fingerprint");
                X509Certificate ca = chain[caIndex];
                if (ca.getBasicConstraints() < 0) throw new CertificateException("pinned certificate is not a CA");
                // PKIX does not check the validity of a trust anchor itself.
                ca.checkValidity();
                KeyStore store = KeyStore.getInstance(KeyStore.getDefaultType());
                store.load(null, null);
                store.setCertificateEntry("pinned-ca", ca);
                TrustManagerFactory factory = TrustManagerFactory.getInstance("PKIX");
                factory.init(store);
                X509TrustManager delegate = null;
                for (TrustManager manager : factory.getTrustManagers()) {
                    if (manager instanceof X509TrustManager) delegate = (X509TrustManager) manager;
                }
                if (delegate == null) throw new CertificateException("no PKIX trust manager");
                List<X509Certificate> below = new ArrayList<>(Arrays.asList(chain).subList(0, caIndex));
                delegate.checkServerTrusted(below.toArray(new X509Certificate[0]), authType);
            } catch (CertificateException failure) {
                throw failure;
            } catch (GeneralSecurityException | java.io.IOException failure) {
                throw new CertificateException(failure);
            }
        }

        @Override public void checkClientTrusted(X509Certificate[] chain, String authType) throws CertificateException {
            throw new CertificateException("client authentication is not supported");
        }

        @Override public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
    }
}
