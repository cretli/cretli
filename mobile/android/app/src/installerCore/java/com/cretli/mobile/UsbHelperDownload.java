package com.cretli.mobile;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONObject;

/** Only the paired server may supply the helper, never a URL from the page. */
final class UsbHelperDownload extends UsbAdbHelper.Download {
    private final String base;
    private final String cookie;

    UsbHelperDownload(String origin, String cookie, String workspace) {
        super(workspace);
        this.base = origin + "/api/devices/android/helper/";
        this.cookie = cookie;
    }

    private byte[] get(String resource, int limit) throws IOException {
        URL url = new URL(base + resource + "?workspaceFolder=" + URLEncoder.encode(workspace, "UTF-8"));
        HttpsURLConnection http = (HttpsURLConnection) url.openConnection();
        try {
            http.setInstanceFollowRedirects(false);
            http.setUseCaches(false);
            http.setConnectTimeout(10000);
            http.setReadTimeout(20000);
            http.setRequestProperty("Cookie", cookie);
            checkResponse(resource, http.getResponseCode());
            try (InputStream input = http.getInputStream()) {
                ByteArrayOutputStream bytes = new ByteArrayOutputStream();
                byte[] buffer = new byte[8192];
                int n;
                while ((n = input.read(buffer)) != -1) {
                    if (bytes.size() + n > limit) throw new IOException("Invalid size");
                    bytes.write(buffer, 0, n);
                }
                return bytes.toByteArray();
            }
        } finally {
            http.disconnect();
        }
    }

    static void checkResponse(String resource, int status) throws IOException {
        if (status == 404 && ("apk".equals(resource) || "apk-info".equals(resource)))
            throw new UsbAdbSession.SessionException("helper-apk-missing", "Missing helper APK");
        if (status != 200) throw new IOException("Helper unavailable");
    }

    private JSONObject metadata(String name) throws Exception {
        return new JSONObject(new String(get(name, 8192), StandardCharsets.UTF_8));
    }

    UsbAdbSession.Installer download() throws Exception {
        JSONObject info = metadata("apk-info");
        int size = info.getInt("size");
        if (!UsbInstaller.PACKAGE.equals(info.getString("packageName")) || size <= 0 || size > 20 * 1024 * 1024)
            throw new IOException("Invalid helper metadata");
        String key = metadata("public-key").getString("publicKey");
        return new UsbInstaller(get("apk", size), size, info.getString("sha256"), key);
    }
}
