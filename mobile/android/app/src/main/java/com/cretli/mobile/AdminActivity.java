package com.cretli.mobile;

import android.app.Activity;
import android.content.res.ColorStateList;
import android.content.res.Configuration;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.view.Gravity;
import android.view.View;
import android.view.Window;
import android.hardware.biometrics.BiometricManager;
import android.hardware.biometrics.BiometricPrompt;
import android.os.Bundle;
import android.os.CancellationSignal;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import android.view.WindowManager;
import android.widget.*;
import org.json.JSONObject;
import java.io.*;
import java.net.URL;
import java.security.*;
import java.security.spec.ECGenParameterSpec;
import javax.net.ssl.HttpsURLConnection;
import static java.nio.charset.StandardCharsets.UTF_8;

/** Only the dedicated Admin origin supplies signing material. Never sign WebView input. */
@android.annotation.TargetApi(30)
public final class AdminActivity extends Activity {
    private static final String SITE = "https://cretli-admin.local:9443/";
    private static final String ALIAS = "cretli-admin-v1";
    private static final int FLAGS = Base64.NO_WRAP | Base64.NO_PADDING | Base64.URL_SAFE;
    private final CancellationSignal cancellation = new CancellationSignal();
    private LinearLayout body;
    private String token;
    private boolean dark;
    private int textColor, border, surface, inset, primary;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        if (android.os.Build.VERSION.SDK_INT >= 31) getWindow().setHideOverlayWindows(true);
        requestWindowFeature(Window.FEATURE_NO_TITLE);
        String theme = getIntent().getStringExtra("theme");
        dark = "dark".equals(theme) || (!"light".equals(theme) &&
                (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES);
        // Native counterparts of the Cretli surface, text, border and primary tokens.
        textColor = dark ? 0xffd4d4d4 : 0xff333333;
        border = dark ? 0xff444444 : 0xffbbbbbb;
        surface = dark ? 0xff252526 : 0xffffffff;
        inset = dark ? 0xff181818 : 0xfff8f8f8;
        primary = dark ? 0xff094771 : 0xff006ab1;
        getWindow().setBackgroundDrawable(panel(surface, 12));
        getWindow().setDimAmount(0.55f);
        ScrollView scroll = new ScrollView(this);
        body = new LinearLayout(this);
        body.setOrientation(LinearLayout.VERTICAL);
        int pad = Math.round(20 * getResources().getDisplayMetrics().density);
        body.setPadding(pad, pad, pad, pad);
        scroll.addView(body);
        setContentView(scroll);
        int width = getWindowManager().getCurrentWindowMetrics().getBounds().width();
        getWindow().setLayout(Math.min(dp(448), width - dp(32)), WindowManager.LayoutParams.WRAP_CONTENT);
        token = getIntent().getStringExtra("token");
        if (state != null || getSystemService(BiometricManager.class).canAuthenticate(
                BiometricManager.Authenticators.BIOMETRIC_STRONG) != BiometricManager.BIOMETRIC_SUCCESS) {
            message(R.string.admin_unavailable);
            return;
        }
        message(R.string.admin_loading);
        new Thread(() -> {
            try { prepare(); }
            catch (Exception e) { message(R.string.admin_unavailable); }
        }).start();
    }

    private void prepare() throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        if (!store.containsAlias(ALIAS) && token == null) {
            KeyPairGenerator generator = KeyPairGenerator.getInstance("EC", "AndroidKeyStore");
            generator.initialize(new KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_SIGN)
                    .setAlgorithmParameterSpec(new ECGenParameterSpec("secp256r1"))
                    .setDigests(KeyProperties.DIGEST_SHA256)
                    .setUserAuthenticationRequired(true)
                    .setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG)
                    .setInvalidatedByBiometricEnrollment(true).build());
            generator.generateKeyPair();
        }
        byte[] raw = store.getCertificate(ALIAS).getPublicKey().getEncoded();
        StringBuilder hash = new StringBuilder();
        for (byte b : MessageDigest.getInstance("SHA-256").digest(raw))
            hash.append(String.format(java.util.Locale.ROOT, "%02x", b & 255));
        String kid = hash.toString();
        if (token == null) {
            pairPhone(raw, kid);
            return;
        }
        String payload = post(new JSONObject().put("op","phone-begin").put("token",token)
                .put("keyId",kid)).getString("payload");
        JSONObject job = new JSONObject(payload);
        if (!"cretli-admin-v1".equals(job.getString("purpose")) || !kid.equals(job.getString("keyId"))
                || !job.getString("id").equals(getIntent().getStringExtra("ref"))
                || !job.getString("chat").equals(getIntent().getStringExtra("chat"))) throw new IOException();
        String details = job.getString("description") + "\n\nID " + job.getString("id") + "\n"
                + job.getString("chat") + "\n\n" + job.getString("kind") + "\n" + job.getString("command");
        if (job.getString("action").equals("shell")) {
            details += "\n\nCWD «" + job.getString("cwd").replace(" ", "␣") + "»\nSHA-256\n" + job.getString("sha256");
        }
        String review = details;
        PrivateKey key = (PrivateKey) store.getKey(ALIAS, null);
        runOnUiThread(() -> {
            header();
            showAnalysis(job);
            line(getString(R.string.admin_review));
            line(review).setTypeface(Typeface.MONOSPACE);
            long expires = getIntent().getLongExtra("expiresAt", 0);
            TextView timer = expires > 0 ? line("") : null;
            Button approve = button(R.string.admin_sign, () -> {
                if (expires <= 0 || System.currentTimeMillis() < expires) sign(key, payload);
            });
            if (timer != null) countdown(timer, approve, expires);
            button(android.R.string.cancel, this::finish);
        });
    }

    // Keep advisory text out of the signed payload and outside the Admin origin.
    private TextView summary;
    private Button reviewToggle;
    private HorizontalScrollView reviewTabs;
    private String selectedModel;
    private boolean expandedReview;

    private void showAnalysis(JSONObject job) {
        summary = line("");
        summary.setTypeface(Typeface.DEFAULT_BOLD);
        summary.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        summary.setVisibility(View.GONE);
        TextView note = line(getString(R.string.admin_ai_loading));
        note.setBackground(panel(inset, 6));
        note.setPadding(dp(12), dp(10), dp(12), dp(10));
        loadAnalysis(job, note, getIntent().getStringExtra("review"));
    }

    private void retryAnalysis(JSONObject job, TextView note) {
        if (cancellation.isCanceled() || note.getParent() != body) return;
        if (reviewToggle != null) {
            summary.setOnClickListener(v -> loadAnalysis(job, note, null));
            summary.append("\n" + getString(R.string.admin_ai_unavailable));
            return;
        }
        note.setText(R.string.admin_ai_unavailable);
        note.setOnClickListener(v -> loadAnalysis(job, note, null));
    }

    private void loadAnalysis(JSONObject job, TextView note, String review) {
        summary.setOnClickListener(null);
        summary.setClickable(false);
        if (reviewToggle != null) summary.setText(R.string.admin_ai_loading);
        fetchAnalysis(job, note, review, 0, getResources().getConfiguration().getLocales().get(0).getLanguage());
    }

    private void fetchAnalysis(JSONObject job, TextView note, String review, int after, String lang) {
        note.setOnClickListener(null);
        note.setClickable(false);
        if (reviewToggle == null) note.setText(R.string.admin_ai_loading);
        String server = getIntent().getStringExtra("server");
        String id = getIntent().getStringExtra("consentId");
        try {
            if (id == null || !id.matches("[0-9a-f-]{36}")) throw new IllegalArgumentException();
            String path = "/api/admin/consents/" + id + "/review";
            boolean forwarded = review != null && !review.isEmpty();
            String cookie = forwarded ? null : androidx.webkit.ProfileStore.getInstance().getProfile(ServerPolicy.profile(server))
                    .getCookieManager().getCookie(server + path);
            new Thread(() -> {
                try {
                    JSONObject response;
                    if (forwarded) {
                        response = new JSONObject(review);
                    } else {
                        String csrf = readCretli(server, "/api/auth-status", cookie, null, null).getString("csrfToken");
                        JSONObject request = new JSONObject().put("chatId", job.getString("chat")).put("lang", lang).put("after", after);
                        response = readCretli(server, path, cookie, csrf, request);
                    }
                    if (!job.getString("id").equals(response.getString("ref"))
                            || !job.optString("sha256").equals(response.optString("sha256"))) throw new IOException();
                    JSONObject ai = response.getJSONObject("analysis");
                    org.json.JSONArray reviews = ai.optJSONArray("reviews");
                    if (reviews == null) reviews = new org.json.JSONArray().put(ai);
                    if (reviews.length() < 1 || reviews.length() > 6) throw new IOException();
                    java.util.List<Review> rows = new java.util.ArrayList<>();
                    for (int i = 0; i < reviews.length(); i++) rows.add(new Review(reviews.getJSONObject(i)));
                    rows.sort(java.util.Comparator.comparingInt(row -> row.rank));
                    int next = response.optBoolean("pending") ? response.getInt("revision") : 0;
                    if (next != 0 && (next <= after || next > 5)) throw new IOException();
                    runOnUiThread(() -> {
                        if (cancellation.isCanceled() || note.getParent() != body) return;
                        renderReviews(note, rows);
                        if (next > 0) fetchAnalysis(job, note, null, next, response.optString("lang", lang));
                    });
                } catch (Exception failure) {
                    runOnUiThread(() -> retryAnalysis(job, note));
                }
            }).start();
        } catch (RuntimeException unavailable) { retryAnalysis(job, note); }
    }

    private final class Review {
        final String model, label, risk, effect, duration;
        final int rank, color;

        Review(JSONObject ai) throws Exception {
            model = advisory(ai, "model");
            boolean pending = ai.optBoolean("pending");
            boolean missing = pending || ai.optBoolean("unavailable");
            duration = ai.has("elapsedMs") ? String.format(java.util.Locale.getDefault(),
                    " · %.2f s", ai.getLong("elapsedMs") / 1000.0) : "";
            risk = missing ? "" : advisory(ai, "risk");
            effect = missing ? "" : advisory(ai, "effect");
            int level;
            switch (missing ? "" : ai.getString("level")) {
                case "high":
                    rank = 0; color = dark ? 0xfff48771 : 0xffb42318; level = R.string.admin_ai_high; break;
                case "medium":
                    rank = 1; color = dark ? 0xffdcdcaa : 0xff765b12; level = R.string.admin_ai_medium; break;
                case "low":
                    rank = 3; color = dark ? 0xff4ec9b0 : 0xff2e7d32; level = R.string.admin_ai_low; break;
                default:
                    rank = missing ? 4 : 2; color = dark ? 0xff858585 : 0xff555555; level = R.string.admin_ai_unknown;
            }
            label = pending ? getString(R.string.admin_ai_loading) : missing ? getString(R.string.admin_ai_missing_model)
                    : getString(R.string.admin_ai_risk) + " · " + getString(level);
        }

        String clip(String value, boolean expanded) {
            return expanded || value.codePointCount(0, value.length()) <= 140
                    ? value : value.substring(0, value.offsetByCodePoints(0, 140)) + "…";
        }

        void display(TextView note, Button toggle, boolean expanded) {
            expandedReview = expanded;
            String detail = risk.isEmpty() ? "" : " — " + clip(risk, expanded) + "\n" + clip(effect, expanded);
            String title = getString(R.string.admin_ai_label) + " · " + model + duration + "\n";
            android.text.SpannableString text = new android.text.SpannableString(title + "● " + label + detail);
            text.setSpan(new android.text.style.ForegroundColorSpan(color), title.length(), title.length() + 1, 0);
            note.setText(text);
            toggle.setVisibility(risk.codePointCount(0, risk.length()) > 140 ||
                    effect.codePointCount(0, effect.length()) > 140 ? View.VISIBLE : View.GONE);
            toggle.setText(expanded ? R.string.admin_ai_less : R.string.admin_ai_more);
            toggle.setOnClickListener(v -> {
                selectedModel = model;
                display(note, toggle, !expanded);
            });
        }
    }

    private void renderReviews(TextView note, java.util.List<Review> rows) {
        if (reviewToggle != null) body.removeView(reviewToggle);
        if (reviewTabs != null) body.removeView(reviewTabs);
        int answered = 0, selected = 0;
        Review verdict = rows.get(0);
        for (int i = 0; i < rows.size(); i++) {
            Review row = rows.get(i);
            if (row.rank != 4) answered++;
            if (row.model.equals(selectedModel)) selected = i;
            if (verdict.rank != 0 && (row.rank == 2 || row.rank == 4)) verdict = row;
        }
        int title = verdict.rank == 0 ? R.string.admin_ai_summary_high
                : verdict.rank == 1 ? R.string.admin_ai_summary_medium
                : verdict.rank == 3 ? R.string.admin_ai_summary_low : R.string.admin_ai_summary_unknown;
        summary.setText("● " + getString(title) + " · " + answered + "/" + rows.size());
        summary.setTextColor(verdict.color);
        summary.setVisibility(View.VISIBLE);
        Button toggle = reviewToggle = new Button(this);
        toggle.setAllCaps(false);
        toggle.setTextColor(textColor);
        toggle.setBackground(panel(surface, 6));
        toggle.setMinHeight(dp(48));
        body.addView(toggle, body.indexOfChild(note) + 1);
        if (rows.size() == 1) {
            rows.get(0).display(note, toggle, expandedReview);
            return;
        }

        HorizontalScrollView scroll = reviewTabs = new HorizontalScrollView(this);
        RadioGroup tabs = new RadioGroup(this);
        tabs.setOrientation(LinearLayout.HORIZONTAL);
        tabs.setContentDescription(getString(R.string.admin_ai_opinions));
        scroll.addView(tabs);
        body.addView(scroll, body.indexOfChild(note));
        for (Review row : rows) {
            RadioButton tab = new RadioButton(this);
            tab.setId(View.generateViewId());
            tab.setButtonDrawable(null);
            tab.setSingleLine(true);
            tab.setMaxWidth(dp(190));
            tab.setEllipsize(android.text.TextUtils.TruncateAt.END);
            tab.setPadding(dp(10), 0, dp(10), 0);
            tab.setMinHeight(dp(48));
            tab.setText(row.model);
            tab.setContentDescription(row.model + ", " + row.label + row.duration);
            tab.setTextColor(textColor);
            GradientDrawable dot = new GradientDrawable();
            dot.setShape(GradientDrawable.OVAL);
            dot.setColor(row.color);
            dot.setSize(dp(10), dp(10));
            tab.setCompoundDrawablesRelativeWithIntrinsicBounds(dot, null, null, null);
            tab.setCompoundDrawablePadding(dp(6));
            tab.setOnCheckedChangeListener((view, checked) -> {
                tab.setBackground(checked ? panel(inset, 6) : null);
                tab.setTypeface(checked ? Typeface.DEFAULT_BOLD : Typeface.DEFAULT);
                if (checked) row.display(note, toggle, row.model.equals(selectedModel) && expandedReview);
            });
            tab.setOnClickListener(v -> selectedModel = row.model);
            tabs.addView(tab);
        }
        View active = tabs.getChildAt(selected);
        tabs.check(active.getId());
        scroll.post(() -> scroll.scrollTo(active.getLeft(), 0));
    }

    private static String advisory(JSONObject ai, String key) throws Exception {
        String value = ai.getString(key).replaceAll("[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}]+", " ").trim();
        if (value.isEmpty() || value.length() > 420) throw new IOException();
        return value;
    }

    private JSONObject readCretli(String server, String path, String cookie, String csrf, JSONObject request) throws Exception {
        HttpsURLConnection c = (HttpsURLConnection) new URL(server + path).openConnection();
        try {
            c.setInstanceFollowRedirects(false);
            c.setUseCaches(false);
            c.setConnectTimeout(5000);
            c.setReadTimeout(request == null ? 5000 : 48000);
            c.setRequestProperty("Cookie", cookie);
            if (request != null) {
                c.setDoOutput(true);
                c.setRequestProperty("Origin", server);
                c.setRequestProperty("Content-Type", "application/json");
                c.setRequestProperty("X-Cretli-Csrf", csrf);
                try (OutputStream out = c.getOutputStream()) { out.write(request.toString().getBytes(UTF_8)); }
            }
            if (c.getResponseCode() != 200) throw new IOException();
            try (InputStream in = c.getInputStream()) {
                ByteArrayOutputStream data = new ByteArrayOutputStream();
                byte[] buffer = new byte[4096];
                int n;
                while ((n = in.read(buffer)) != -1) {
                    if (data.size() + n > 32768) throw new IOException();
                    data.write(buffer, 0, n);
                }
                return new JSONObject(new String(data.toByteArray(), UTF_8));
            }
        } finally { c.disconnect(); }
    }

    private void countdown(TextView timer, Button approve, long expires) {
        if (cancellation.isCanceled() || timer.getParent() != body || isFinishing()) return;
        long left = expires - System.currentTimeMillis();
        if (left <= 30000) {
            timer.setTextColor(dark ? 0xfff48771 : 0xffb42318);
            timer.setTypeface(Typeface.DEFAULT_BOLD);
        }
        if (left <= 0) {
            timer.setText(R.string.admin_sign_expired);
            approve.setEnabled(false);
            approve.setAlpha(0.5f);
            return;
        }
        long seconds = (left + 999) / 1000;
        timer.setText(getString(seconds <= 30 ? R.string.admin_soon : R.string.admin_left,
                seconds / 60, seconds % 60));
        timer.postDelayed(() -> countdown(timer, approve, expires), (left - 1) % 1000 + 1);
    }

    private void sign(PrivateKey key, String payload) {
        try {
            Signature signer = Signature.getInstance("SHA256withECDSA");
            signer.initSign(key);
            new BiometricPrompt.Builder(this).setTitle(getString(R.string.admin_sign))
                    .setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG)
                    .setNegativeButton(getString(android.R.string.cancel),getMainExecutor(),(d,i) -> finish())
                    .build().authenticate(new BiometricPrompt.CryptoObject(signer), cancellation, getMainExecutor(),
                    new BiometricPrompt.AuthenticationCallback() {
                        @Override public void onAuthenticationSucceeded(BiometricPrompt.AuthenticationResult result) {
                            if (isFinishing() || cancellation.isCanceled()) return;
                            long expires = getIntent().getLongExtra("expiresAt", 0);
                            if (expires > 0 && expires <= System.currentTimeMillis()) {
                                message(R.string.admin_sign_expired);
                                return;
                            }
                            message(R.string.admin_loading);
                            new Thread(() -> {
                                try {
                                    Signature verified = result.getCryptoObject().getSignature();
                                    verified.update(payload.getBytes(UTF_8));
                                    String signature = Base64.encodeToString(verified.sign(), FLAGS);
                                    String status = post(new JSONObject().put("op","phone-approve")
                                            .put("token",token).put("signature",signature)).getString("status");
                                    if (!status.equals("running") && !status.equals("done")) throw new IOException();
                                    runOnUiThread(AdminActivity.this::finish);
                                } catch (Exception e) { message(R.string.admin_unknown); }
                            }).start();
                        }
                        @Override public void onAuthenticationError(int code, CharSequence error) { finish(); }
                    });
        } catch (Exception e) { message(R.string.admin_unavailable); }
    }

    private JSONObject post(JSONObject request) throws Exception {
        HttpsURLConnection c = (HttpsURLConnection) new URL(SITE + "confirm").openConnection();
        try {
            c.setInstanceFollowRedirects(false);
            c.setConnectTimeout(8000);
            c.setReadTimeout(20000);
            c.setDoOutput(true);
            c.setRequestProperty("Content-Type","application/json");
            c.setRequestProperty("Origin",SITE.substring(0,SITE.length()-1));
            try (OutputStream out = c.getOutputStream()) { out.write(request.toString().getBytes(UTF_8)); }
            if (c.getResponseCode() != 200) throw new IOException();
            try (BufferedReader in = new BufferedReader(new InputStreamReader(c.getInputStream(), UTF_8))) {
                return new JSONObject(in.readLine());
            }
        } finally { c.disconnect(); }
    }

    private void message(int id) {
        runOnUiThread(() -> {
            if (cancellation.isCanceled()) return;
            header();
            line(getString(id));
            if (id != R.string.admin_loading) button(android.R.string.ok, this::finish);
        });
    }

    private void pairPhone(byte[] raw, String kid) throws Exception {
        JSONObject offer = post(new JSONObject().put("op", "phone-offer")
                .put("key", Base64.encodeToString(raw, FLAGS)));
        if ("paired".equals(offer.getString("status"))) {
            message(R.string.admin_paired);
            return;
        }
        String ticket = offer.getString("ticket");
        Thread worker = Thread.currentThread();
        cancellation.setOnCancelListener(worker::interrupt);
        try {
            runOnUiThread(() -> {
                if (cancellation.isCanceled()) return;
                header();
                line(getString(R.string.admin_pair));
                TextView value = line(kid.substring(0, 4) + " " + kid.substring(4, 8) + " " + kid.substring(8, 12));
                value.setTextSize(21);
                value.setTypeface(Typeface.MONOSPACE);
                value.setGravity(Gravity.CENTER);
                value.setBackground(panel(inset, 6));
                value.setPadding(dp(6), dp(12), dp(6), dp(12));
                button(android.R.string.cancel, this::finish);
            });
            JSONObject query = new JSONObject().put("op", "phone-status").put("ticket", ticket).put("keyId", kid);
            while (!cancellation.isCanceled()) {
                Thread.sleep(2000);
                if (cancellation.isCanceled()) break;
                String status = post(query).getString("status");
                if ("pending".equals(status)) continue;
                message("paired".equals(status) ? R.string.admin_paired : R.string.admin_expired);
                return;
            }
        } finally {
            cancellation.setOnCancelListener(null);
            Thread.interrupted();
            try { post(new JSONObject().put("op", "phone-cancel").put("ticket", ticket)); }
            catch (Exception ignored) { /* The broker also expires abandoned requests. */ }
        }
    }

    private int dp(int size) {
        return Math.round(size * getResources().getDisplayMetrics().density);
    }

    private GradientDrawable panel(int fill, int radius) {
        GradientDrawable shape = new GradientDrawable();
        shape.setColor(fill);
        shape.setCornerRadius(dp(radius));
        shape.setStroke(dp(1), fill == primary ? primary : border);
        return shape;
    }

    private void header() {
        body.removeAllViews();
        TextView title = line(token == null ? getString(R.string.admin_pair_title) : "Cretli Admin");
        title.setTypeface(Typeface.DEFAULT_BOLD);
        title.setTextSize(18);
        title.setTextColor(dark ? 0xfff0f0f0 : 0xff111111);
    }

    private void row(View view) {
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        if (body.getChildCount() > 0) params.topMargin = dp(12);
        body.addView(view, params);
    }

    private TextView line(String content) {
        TextView text = new TextView(this);
        text.setTextColor(textColor);
        text.setTextSize(15);
        text.setLineSpacing(dp(2), 1);
        text.setTextDirection(View.TEXT_DIRECTION_LTR);
        text.setBreakStrategy(android.text.Layout.BREAK_STRATEGY_SIMPLE);
        text.setHyphenationFrequency(android.text.Layout.HYPHENATION_FREQUENCY_NONE);
        text.setText(content);
        row(text);
        return text;
    }

    private Button button(int label, Runnable action) {
        Button button = new Button(this);
        boolean main = label == R.string.admin_sign;
        button.setAllCaps(false);
        button.setLetterSpacing(0);
        button.setTextSize(15);
        button.setTextColor(main ? Color.WHITE : textColor);
        button.setBackgroundTintList(null);
        button.setBackground(new RippleDrawable(ColorStateList.valueOf(
                dark || main ? 0x30ffffff : 0x20000000), panel(main ? primary : surface, 6), null));
        button.setStateListAnimator(null);
        button.setMinHeight(dp(48));
        button.setPadding(dp(8), dp(8), dp(8), dp(8));
        button.setText(label);
        button.setFilterTouchesWhenObscured(true);
        if (action != null) button.setOnClickListener(v -> action.run());
        row(button);
        return button;
    }

    @Override protected void onDestroy() {
        cancellation.cancel();
        super.onDestroy();
    }
}
