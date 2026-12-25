package com.cretli.mobile;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.cert.X509Certificate;
import java.util.ArrayList;
import java.util.List;
import javax.net.ssl.HttpsURLConnection;

/** Network steps of the QR pairing flow. Blocking: call from a background thread only. */
final class DevicePairClient {
    private static final int LIMIT = 16 * 1024;
    private static final int TIMEOUT_MS = 10_000;

    private DevicePairClient() {}

    /** Result of the consume request. */
    static final class Consumed {
        final int status;
        final List<String> setCookies;
        Consumed(int status, List<String> setCookies) { this.status = status; this.setCookies = setCookies; }
    }

    /**
     * Downloads the CA over a connection trusting only the CA with the QR fingerprint, then re-checks
     * the fingerprint of the downloaded PEM. Pinning applies to this request only.
     *
     * @return the DER encoding of the verified CA certificate
     */
    static byte[] downloadCa(String origin, String caFingerprint) throws IOException, GeneralSecurityException {
        HttpsURLConnection connection = (HttpsURLConnection) new URL(origin + "/api/tls/ca.pem").openConnection();
        try {
            connection.setSSLSocketFactory(DevicePairTrust.socketFactory(caFingerprint));
            // Hostname verification stays on the platform default.
            connection.setHostnameVerifier(HttpsURLConnection.getDefaultHostnameVerifier());
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(TIMEOUT_MS);
            connection.setReadTimeout(TIMEOUT_MS);
            connection.setRequestMethod("GET");
            if (connection.getResponseCode() != 200) throw new IOException("ca.pem status " + connection.getResponseCode());
            String pem = new String(read(connection.getInputStream()), StandardCharsets.US_ASCII);
            return DevicePairTrust.verifyDownloadedCa(pem, caFingerprint).getEncoded();
        } finally {
            connection.disconnect();
        }
    }

    /**
     * Posts the one-time code with full platform TLS validation (system and user CAs).
     * A TLS failure surfaces as an {@link javax.net.ssl.SSLException} before any request is sent,
     * so the code is not consumed in that case.
     */
    static Consumed consume(String origin, String code) throws IOException {
        HttpsURLConnection connection = (HttpsURLConnection) new URL(origin + "/api/auth/device-pair/consume").openConnection();
        try {
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(TIMEOUT_MS);
            connection.setReadTimeout(TIMEOUT_MS);
            connection.setRequestMethod("POST");
            connection.setDoOutput(true);
            connection.setRequestProperty("Content-Type", "application/json");
            byte[] body = ("{\"code\":\"" + code + "\"}").getBytes(StandardCharsets.UTF_8);
            try (OutputStream out = connection.getOutputStream()) { out.write(body); }
            int status = connection.getResponseCode();
            List<String> cookies = new ArrayList<>();
            List<String> headers = connection.getHeaderFields().get("Set-Cookie");
            if (headers != null) cookies.addAll(headers);
            InputStream stream = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
            if (stream != null) read(stream);
            return new Consumed(status, cookies);
        } finally {
            connection.disconnect();
        }
    }

    private static byte[] read(InputStream input) throws IOException {
        try (InputStream in = input) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buffer = new byte[2048];
            int n;
            while ((n = in.read(buffer)) > 0) {
                out.write(buffer, 0, n);
                if (out.size() > LIMIT) throw new IOException("response too large");
            }
            return out.toByteArray();
        }
    }
}
