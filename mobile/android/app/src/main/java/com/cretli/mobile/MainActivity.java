package com.cretli.mobile;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.Message;
import android.graphics.Color;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.SslErrorHandler;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import androidx.activity.OnBackPressedCallback;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;
import com.getcapacitor.JSObject;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONObject;

public class MainActivity extends BridgeActivity {
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService probes = Executors.newSingleThreadExecutor();
    private FrameLayout pages;
    private WebView bootstrap;
    private WebView remote;
    private CookieManager cookies;
    private SharedPreferences preferences;
    private String server = "";
    private String status = "";
    private long generation = 0;
    private long load = 0;
    private int pending = 0;
    private boolean paused;
    private MobileNotifications notifications;
    private MobileShare shares;
    private MobileMedia media;
    private UsbAdbHelper usbAdb;
    private JSONObject notificationTarget;
    private ActivityResultLauncher<String> notificationPermissionLauncher;
    private Runnable permissionReply;
    private ConnectivityManager connectivity;
    private ConnectivityManager.NetworkCallback networkCallback;

    @Override public void onCreate(Bundle savedInstanceState) {
        registerPlugin(CretliBootstrapPlugin.class);
        registerPlugin(UsbAdbHelperPlugin.class);
        super.onCreate(savedInstanceState);
        if (bridge == null) return;
        preferences = getSharedPreferences("cretli-mobile", MODE_PRIVATE);
        notifications = new MobileNotifications(this);
        shares = new MobileShare(this);
        media = new MobileMedia(this);
        usbAdb = new UsbAdbHelper(this, this::notifyUsbAdbState);
        notificationPermissionLauncher = registerForActivityResult(new ActivityResultContracts.RequestPermission(), granted -> {
            Runnable callback = permissionReply;
            permissionReply = null;
            if (callback != null) callback.run();
        });
        notificationTarget = notifications.target(getIntent(), preferences);
        bootstrap = bridge.getWebView();
        // Remote pages never enter the Capacitor WebView, including via redirects.
        bridge.setWebViewClient(new BridgeWebViewClient(bridge) {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return !"https://localhost".equals(request.getUrl().getScheme() + "://" + request.getUrl().getAuthority());
            }
            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                if (!"https://localhost".equals(request.getUrl().getScheme() + "://" + request.getUrl().getAuthority())) {
                    return new WebResourceResponse("text/plain", "UTF-8", new java.io.ByteArrayInputStream(new byte[0]));
                }
                return super.shouldInterceptRequest(view, request);
            }
        });
        ((ViewGroup) bootstrap.getParent()).removeView(bootstrap);
        LinearLayout layout = new LinearLayout(this);
        layout.setOrientation(LinearLayout.VERTICAL);
        layout.setBackgroundColor(Color.parseColor("#141414"));
        ViewCompat.setOnApplyWindowInsetsListener(layout, (view, windowInsets) -> {
            // The WebView already shrinks itself for the keyboard; padding for the IME here would apply it twice.
            Insets insets = windowInsets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
            view.setPadding(insets.left, insets.top, insets.right, insets.bottom);
            return WindowInsetsCompat.CONSUMED;
        });
        pages = new FrameLayout(this);
        pages.addView(bootstrap, new FrameLayout.LayoutParams(-1, -1));
        layout.addView(pages, new LinearLayout.LayoutParams(-1, 0, 1));
        setContentView(layout);
        ViewCompat.requestApplyInsets(layout);
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override public void handleOnBackPressed() {
                if (remote != null && remote.getVisibility() == View.VISIBLE && remote.canGoBack()) remote.goBack();
                else showConfiguration("");
            }
        });
        connectivity = (ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
        networkCallback = new ConnectivityManager.NetworkCallback() {
            @Override public void onAvailable(Network network) { main.post(() -> { recover(); CompanionQueue.flush(MainActivity.this); }); }
        };
        connectivity.registerDefaultNetworkCallback(networkCallback);
        String saved = preferences.getString("server", "");
        if (notificationTarget != null) saved = notificationTarget.optString("origin", saved);
        if (!saved.isEmpty()) connect(saved);
        CompanionQueue.flush(this);
        if (savedInstanceState == null) {
            shares.receive(getIntent());
            usbAdb.handleIntent(getIntent());
        }
    }

    JSObject state() {
        JSObject value = new JSObject();
        value.put("server", server);
        value.put("status", status);
        value.put("canReturn", remote != null && status.isEmpty());
        return value;
    }

    private void notifyState() {
        if (bridge != null) {
            JSObject event = new JSObject();
            event.put("detail", state());
            bridge.triggerWindowJSEvent("cretli-mobile-state", event.toString());
        }
    }

    JSObject usbAdbAction(String action) {
        if (usbAdb == null) return new JSObject();
        switch (action) {
            case "start": return usbAdb.start();
            case "retry": return usbAdb.retry();
            case "reset": return usbAdb.reset();
            case "openusbsettings":
            case "openUsbSettings": return usbAdb.openUsbSettings();
            default: return usbAdb.state();
        }
    }

    private void notifyUsbAdbState(JSObject usbState) {
        main.post(() -> {
            if (bridge != null) {
                JSObject event = new JSObject();
                event.put("detail", usbState);
                bridge.triggerWindowJSEvent("cretli-usb-adb-state", event.toString());
            }
            if (remote != null && ServerPolicy.trusted(remote.getUrl(), server)) {
                String json = usbState.toString();
                remote.evaluateJavascript(
                        "window.dispatchEvent(new CustomEvent('cretli-usb-adb-state',{detail:" + json + "}))",
                        null);
            }
        });
    }

    void showConfiguration(String reason) {
        if (!reason.isEmpty() || remote == null) status = reason;
        if (remote != null) remote.setVisibility(View.GONE);
        bootstrap.setVisibility(View.VISIBLE);
        notifyState();
    }

    void returnToServer() {
        if (remote != null && status.isEmpty()) {
            bootstrap.setVisibility(View.GONE);
            remote.setVisibility(View.VISIBLE);
            recover();
        }
    }

    void connect(String input) {
        final String next;
        try { next = ServerPolicy.serverOrigin(input); }
        catch (RuntimeException error) { showConfiguration("invalid"); return; }
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)
                || !WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            showConfiguration("unsupported");
            return;
        }
        destroyRemote();
        server = next;
        // Native preferences survive WebView eviction and do not store credentials.
        if (!preferences.edit().putString("server", server).commit()) {
            showConfiguration("nativeError");
            return;
        }
        preferences.edit().putBoolean("configured:" + server, true).apply();
        remote = new WebView(this);
        // Assign before any other WebView operation. No fallback to a shared profile.
        WebViewCompat.setProfile(remote, ServerPolicy.profile(server));
        cookies = WebViewCompat.getProfile(remote).getCookieManager();
        cookies.setAcceptThirdPartyCookies(remote, false);
        WebSettings settings = remote.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setUseWideViewPort(true);
        settings.setLoadWithOverviewMode(true);
        settings.setTextZoom(100);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setSupportMultipleWindows(true);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setMediaPlaybackRequiresUserGesture(true);
        remote.setWebViewClient(new RemoteClient());
        remote.setWebChromeClient(new WebChromeClient() {
            @Override public void onPermissionRequest(android.webkit.PermissionRequest request) { media.onPermissionRequest(request); }
            @Override public void onPermissionRequestCanceled(android.webkit.PermissionRequest request) { media.onPermissionRequestCanceled(request); }
            @Override public boolean onShowFileChooser(WebView view, android.webkit.ValueCallback<Uri[]> callback, FileChooserParams params) {
                return media.onShowFileChooser(view, callback, params);
            }
            @Override public boolean onCreateWindow(WebView view, boolean dialog, boolean userGesture, Message result) {
                if (!userGesture) return false;
                WebView popup = new WebView(MainActivity.this);
                popup.setWebViewClient(new WebViewClient() {
                    @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                        openExternal(request.getUrl().toString());
                        popup.destroy();
                        return true;
                    }
                });
                ((WebView.WebViewTransport) result.obj).setWebView(popup);
                result.sendToTarget();
                main.postDelayed(() -> { if (popup.getParent() == null) popup.destroy(); }, 5000);
                return true;
            }
        });
        WebViewCompat.addWebMessageListener(remote, "cretliMobileTransport", Collections.singleton(server),
            (view, message, sourceOrigin, mainFrame, reply) -> {
                if (view != remote || !mainFrame || !ServerPolicy.trusted(sourceOrigin.toString(), server)
                        || !ServerPolicy.trusted(view.getUrl(), server)) return;
                handleMessage(message.getData(), sourceOrigin.toString(), reply);
            });
        pages.addView(remote, new FrameLayout.LayoutParams(-1, -1));
        showConfiguration("connecting");
        remote.loadUrl(server + "/");
    }

    void retry() {
        if (server.isEmpty()) return;
        if (remote == null) { connect(server); return; }
        showConfiguration("connecting");
        remote.reload();
    }

    private void destroyRemote() {
        if (shares != null) shares.clear();
        if (media != null) media.invalidate();
        generation++;
        load++;
        pending = 0;
        permissionReply = null;
        if (remote == null) return;
        cookies.flush();
        remote.stopLoading();
        WebViewCompat.removeWebMessageListener(remote, "cretliMobileTransport");
        pages.removeView(remote);
        remote.destroy();
        remote = null;
        cookies = null;
    }

    private void openExternal(String target) {
        if (!ServerPolicy.external(target)) return;
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(target));
            intent.addCategory(Intent.CATEGORY_BROWSABLE);
            startActivity(intent);
        } catch (ActivityNotFoundException error) { showConfiguration("nativeError"); }
    }

    private void handleMessage(String raw, String source, JavaScriptReplyProxy reply) {
        if (raw == null || raw.length() > 4096 || pending >= 4) return;
        try {
            JSONObject request = new JSONObject(raw);
            String id = request.getString("id");
            String command = request.getString("command");
            if (!id.matches("[a-zA-Z0-9-]{1,64}")) return;
            if (request.optInt("protocol") != 1) { respond(reply, id, false, "incompatible"); return; }
            if (!command.equals("activate") && !command.equals("configure")
                    && !command.equals("openExternal") && !command.equals("reconnect")
                    && !command.equals("notificationPermission") && !command.equals("requestNotificationPermission")
                    && !command.equals("showNotification") && !command.equals("notificationTarget")
                    && !command.matches("companion(Pair|Status|Forget|Bubble)")
                    && !command.matches("usbAdb(Status|Start|Retry|Reset|OpenUsbSettings)")
                    && !command.equals("mediaPrepare") && !command.equals("clipboardImage") && !command.matches("share(Pending|Confirm|Read|Validate|Complete|Cancel)")) {
                respond(reply, id, false, "unsupported"); return;
            }
            String target = request.optString("url", "");
            if (command.equals("openExternal") && !ServerPolicy.external(target)) {
                respond(reply, id, false, "invalid"); return;
            }
            long captured = generation;
            long document = load;
            String origin = server;
            String cookie = cookies.getCookie(origin + "/api/auth-status");
            pending++;
            probes.execute(() -> {
                boolean authenticated = authenticated(origin, cookie);
                main.post(() -> {
                    if (generation != captured) return;
                    pending--;
                    if (load != document || remote == null || !ServerPolicy.trusted(remote.getUrl(), origin)) return;
                    if (!ServerPolicy.bridgeAllowed(source, origin, true, authenticated)) {
                        shares.clear();
                        respond(reply, id, false, "unauthenticated"); return;
                    }
                    if (!java.util.Objects.equals(cookie, cookies.getCookie(origin + "/api/auth-status"))) {
                        shares.clear(); respond(reply, id, false, "unauthenticated"); return;
                    }
                    shares.session(origin, cookie);
                    if (command.matches("companion(Pair|Status|Forget|Bubble)")) {
                        if (command.equals("companionBubble")) {
                            try { respond(reply, id, true, "", companionCommand(command, request, origin)); }
                            catch (Exception failure) { respond(reply, id, false, failure.getMessage() == null ? "companion-failed" : failure.getMessage()); }
                        } else probes.execute(() -> {
                            try {
                                JSObject result = companionCommand(command, request, origin);
                                main.post(() -> { if (generation == captured && load == document) respond(reply, id, true, "", result); });
                            } catch (Exception failure) {
                                String code = failure.getMessage() == null ? "companion-failed" : failure.getMessage();
                                main.post(() -> { if (generation == captured && load == document) respond(reply, id, false, code); });
                            }
                        });
                        return;
                    }
                    if (command.matches("usbAdb(Status|Start|Retry|Reset|OpenUsbSettings)")) {
                        String action = command.substring(6).toLowerCase(java.util.Locale.ROOT);
                        respond(reply, id, true, "", usbAdbAction(action));
                        return;
                    }
                    if (command.startsWith("share")) {
                        try { respond(reply, id, true, "", shares.command(command, request, origin, cookie)); }
                        catch (Exception invalid) { shares.clear(); respond(reply, id, false, "invalid"); }
                        return;
                    }
                    if (command.equals("clipboardImage")) { readClipboardImages(reply, id, captured, document); return; }
                    if (command.equals("mediaPrepare")) {
                        media.prepare(request.optString("kind")); respond(reply, id, true, ""); return;
                    }
                    if (command.equals("requestNotificationPermission") && android.os.Build.VERSION.SDK_INT >= 33
                            && !notifications.permission().equals("granted")) {
                        if (permissionReply != null) { respond(reply, id, false, "busy"); return; }
                        permissionReply = () -> {
                            if (generation == captured && load == document && remote != null) respondNotification(reply, id, command, request);
                        };
                        notifications.asked();
                        notificationPermissionLauncher.launch(android.Manifest.permission.POST_NOTIFICATIONS);
                        return;
                    }
                    if (command.equals("notificationPermission") || command.equals("requestNotificationPermission")
                            || command.equals("showNotification") || command.equals("notificationTarget")) {
                        respondNotification(reply, id, command, request);
                        return;
                    }
                    respond(reply, id, true, "");
                    switch (command) {
                        case "configure": showConfiguration(""); break;
                        case "openExternal": openExternal(target); break;
                        case "reconnect": recover(); break;
                        default: break;
                    }
                });
            });
        } catch (org.json.JSONException error) { /* Malformed messages have no native effects. */ }
    }

    /** WebView cannot read the system clipboard silently, so images are read natively while the app is in front. */
    private void readClipboardImages(JavaScriptReplyProxy reply, String id, long captured, long document) {
        final java.util.ArrayList<Uri> uris = new java.util.ArrayList<>();
        try {
            android.content.ClipboardManager manager = (android.content.ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
            android.content.ClipData clip = manager == null ? null : manager.getPrimaryClip();
            for (int i = 0; clip != null && i < clip.getItemCount() && uris.size() < 8; i++) {
                Uri uri = clip.getItemAt(i).getUri();
                String type = uri == null ? null : getContentResolver().getType(uri);
                if (type != null && type.startsWith("image/")) uris.add(uri);
            }
        } catch (RuntimeException unavailable) { uris.clear(); }
        probes.execute(() -> {
            org.json.JSONArray images = new org.json.JSONArray();
            long total = 0;
            for (Uri uri : uris) {
                try (InputStream input = getContentResolver().openInputStream(uri)) {
                    if (input == null) continue;
                    java.io.ByteArrayOutputStream output = new java.io.ByteArrayOutputStream();
                    byte[] buffer = new byte[16384];
                    int count;
                    boolean tooBig = false;
                    while ((count = input.read(buffer)) != -1) {
                        output.write(buffer, 0, count);
                        if (total + output.size() > 6 * 1024 * 1024) { tooBig = true; break; }
                    }
                    if (tooBig) break;
                    total += output.size();
                    JSONObject image = new JSONObject();
                    image.put("type", getContentResolver().getType(uri));
                    image.put("data", android.util.Base64.encodeToString(output.toByteArray(), android.util.Base64.NO_WRAP));
                    images.put(image);
                } catch (Exception unreadable) { /* A vanished or protected URI is simply not offered. */ }
            }
            main.post(() -> {
                if (generation != captured || load != document || remote == null) return;
                JSObject extra = new JSObject();
                extra.put("images", images);
                respond(reply, id, true, "", extra);
            });
        });
    }

    private JSObject companionCommand(String command, JSONObject request, String origin) throws Exception {
        CompanionStore store = new CompanionStore(this);
        JSObject result = new JSObject();
        if (command.equals("companionPair")) {
            JSONObject body = new JSONObject(); body.put("code", request.getString("code")); body.put("name", android.os.Build.MODEL);
            JSONObject paired = CompanionApi.request(origin, "/api/companion/pair", "POST", body, null);
            store.save(origin, paired.getString("token")); result.put("device", paired.optJSONObject("device"));
        } else if (command.equals("companionStatus")) {
            String token = store.token(origin); if (token == null) { result.put("paired", false); return result; }
            JSONObject status = CompanionApi.request(origin, "/api/companion/status", "GET", null, token);
            result.put("paired", true); result.put("reports", status.optJSONArray("reports"));
        } else if (command.equals("companionForget")) {
            store.forget(origin); stopService(new Intent(this, CompanionBubbleService.class)); result.put("paired", false);
        } else {
            if (store.token(origin) == null) throw new IllegalStateException("companion-unpaired");
            if (android.os.Build.VERSION.SDK_INT >= 23 && !android.provider.Settings.canDrawOverlays(this)) {
                startActivity(new Intent(android.provider.Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:" + getPackageName())));
                throw new IllegalStateException("overlay-permission-required");
            }
            Intent service = new Intent(this, CompanionBubbleService.class);
            if (android.os.Build.VERSION.SDK_INT >= 26) startForegroundService(service); else startService(service);
            result.put("running", true);
        }
        return result;
    }

    String serverOrigin() { return server; }
    String sessionCookie() { return cookies == null ? null : cookies.getCookie(server + "/api/auth-status"); }
    void background(Runnable work) { probes.execute(work); }
    void onMain(Runnable work) { main.post(work); }
    void signalShare() {
        if (remote != null) remote.evaluateJavascript("window.dispatchEvent(new Event('cretli-mobile-share'))", null);
    }
    void authorizeMedia(String source, Runnable allowed, Runnable denied) {
        if (remote == null || !ServerPolicy.trusted(source, server) || !ServerPolicy.trusted(remote.getUrl(), server)) { denied.run(); return; }
        long captured = generation, document = load;
        String origin = server, cookie = cookies.getCookie(server + "/api/auth-status");
        probes.execute(() -> {
            boolean auth = authenticated(origin, cookie);
            main.post(() -> {
                if (captured != generation || document != load || remote == null || !auth
                        || !ServerPolicy.trusted(remote.getUrl(), origin)
                        || !java.util.Objects.equals(cookie, cookies.getCookie(origin + "/api/auth-status"))) { denied.run(); return; }
                allowed.run();
            });
        });
    }

    private void respondNotification(JavaScriptReplyProxy reply, String id, String command, JSONObject request) {
        JSObject extra = new JSObject();
        extra.put("permission", notifications.permission());
        try {
            if (command.equals("showNotification")) extra.put("posted", notifications.show(server, request));
            if (command.equals("notificationTarget") && notificationTarget != null
                    && server.equals(notificationTarget.optString("origin"))) {
                extra.put("chatId", notificationTarget.optString("chatId"));
                notificationTarget = null;
                setIntent(new Intent(this, MainActivity.class));
            }
            respond(reply, id, true, "", extra);
        } catch (Exception invalid) { respond(reply, id, false, "invalid"); }
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (notifications == null || preferences == null) { setIntent(intent); return; }
        if (usbAdb != null) usbAdb.handleIntent(intent);
        if (shares.receive(intent)) return;
        JSONObject target = notifications.target(intent, preferences);
        if (target == null) return;
        setIntent(intent);
        notificationTarget = target;
        String origin = target.optString("origin");
        if (!origin.equals(server)) connect(origin);
        else { returnToServer(); recover(); }
    }

    private void respond(JavaScriptReplyProxy reply, String id, boolean ok, String error) {
        respond(reply, id, ok, error, new JSObject());
    }

    private void respond(JavaScriptReplyProxy reply, String id, boolean ok, String error, JSObject extra) {
        JSObject value = extra;
        value.put("id", id);
        value.put("ok", ok);
        value.put("error", error);
        value.put("protocol", 1);
        value.put("platform", "android");
        value.put("origin", server);
        reply.postMessage(value.toString());
    }

    private boolean authenticated(String origin, String cookie) {
        HttpsURLConnection connection = null;
        try {
            connection = (HttpsURLConnection) new java.net.URL(origin + "/api/auth-status").openConnection();
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(5000);
            connection.setReadTimeout(5000);
            connection.setUseCaches(false);
            connection.setRequestProperty("Accept", "application/json");
            if (cookie != null) connection.setRequestProperty("Cookie", cookie);
            if (connection.getResponseCode() != 200) return false;
            try (InputStream input = connection.getInputStream()) {
                java.io.ByteArrayOutputStream output = new java.io.ByteArrayOutputStream();
                byte[] buffer = new byte[4096];
                int count;
                while ((count = input.read(buffer)) != -1) {
                    if (output.size() + count > 32768) return false;
                    output.write(buffer, 0, count);
                }
                byte[] bytes = output.toByteArray();
                JSONObject auth = new JSONObject(new String(bytes, StandardCharsets.UTF_8));
                return auth.optBoolean("ok") && auth.optBoolean("configured")
                    && auth.has("authRequired") && !auth.getBoolean("authRequired");
            }
        } catch (Exception error) { return false; }
        finally { if (connection != null) connection.disconnect(); }
    }

    private void recover() {
        if (remote == null || paused) return;
        if (status.equals("offline")) { retry(); return; }
        if (!status.isEmpty() || !ServerPolicy.trusted(remote.getUrl(), server)) return;
        remote.evaluateJavascript("window.dispatchEvent(new Event('cretli-mobile-resume'))", null);
    }

    private class RemoteClient extends WebViewClient {
        @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            String target = request.getUrl().toString();
            if (ServerPolicy.trusted(target, server)) return false;
            if (request.isForMainFrame() && request.hasGesture()) openExternal(target);
            return true;
        }
        @Override public void onPageStarted(WebView view, String url, Bitmap favicon) {
            if (view != remote) return;
            if (!ServerPolicy.trusted(url, server)) { view.stopLoading(); showConfiguration("invalid"); return; }
            shares.navigation();
            media.invalidate();
            status = "connecting";
            long sequence = ++load;
            long captured = generation;
            main.postDelayed(() -> {
                if (generation == captured && load == sequence && status.equals("connecting")) {
                    view.stopLoading(); showConfiguration("offline");
                }
            }, 20000);
        }
        @Override public void onPageFinished(WebView view, String url) {
            if (view != remote || !status.equals("connecting") || !ServerPolicy.trusted(url, server)) return;
            status = "";
            cookies.flush();
            bootstrap.setVisibility(View.GONE);
            remote.setVisibility(View.VISIBLE);
            notifyState();
        }
        @Override public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            if (view == remote && request.isForMainFrame()) showConfiguration("offline");
        }
        @Override public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse response) {
            if (view == remote && request.isForMainFrame() && response.getStatusCode() >= 400) showConfiguration("offline");
        }
        @Override public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
            handler.cancel();
            if (view == remote) showConfiguration("tls");
        }
    }

    @Override public void onPause() {
        paused = true;
        if (remote != null) { cookies.flush(); remote.onPause(); }
        super.onPause();
    }
    @Override public void onResume() {
        super.onResume();
        paused = false;
        if (remote != null) { remote.onResume(); recover(); }
    }
    @Override public void onDestroy() {
        if (usbAdb != null) usbAdb.destroy();
        if (connectivity != null && networkCallback != null) connectivity.unregisterNetworkCallback(networkCallback);
        destroyRemote();
        probes.shutdownNow();
        main.removeCallbacksAndMessages(null);
        super.onDestroy();
    }
}
