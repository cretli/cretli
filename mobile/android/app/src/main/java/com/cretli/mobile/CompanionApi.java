package com.cretli.mobile;

import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URL;
import javax.net.ssl.HttpsURLConnection;

/** Small HTTPS-only client for the narrowly scoped companion API. */
final class CompanionApi {
    static JSONObject request(String origin, String path, String method, JSONObject body, String token) throws Exception {
        HttpsURLConnection connection = (HttpsURLConnection) new URL(origin + path).openConnection();
        try {
            connection.setRequestMethod(method); connection.setConnectTimeout(10000); connection.setReadTimeout(15000);
            connection.setRequestProperty("Accept", "application/json"); connection.setUseCaches(false);
            if (token != null) connection.setRequestProperty("Authorization", "Bearer " + token);
            if (body != null) { connection.setDoOutput(true); connection.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                try (OutputStream output = connection.getOutputStream()) { output.write(body.toString().getBytes(java.nio.charset.StandardCharsets.UTF_8)); } }
            int status = connection.getResponseCode(); InputStream stream = status < 400 ? connection.getInputStream() : connection.getErrorStream();
            ByteArrayOutputStream bytes = new ByteArrayOutputStream(); byte[] buffer = new byte[4096]; int count;
            while (stream != null && (count = stream.read(buffer)) != -1) { if (bytes.size() + count > 8 * 1024 * 1024) throw new IllegalStateException("response-too-large"); bytes.write(buffer, 0, count); }
            JSONObject result = new JSONObject(bytes.toString("UTF-8"));
            if (status < 200 || status >= 300 || !result.optBoolean("ok", true)) throw new IllegalStateException(result.optString("code", "http-" + status));
            return result;
        } finally { connection.disconnect(); }
    }
}
