package com.cretli.mobile;

import static org.junit.Assert.*;

import android.webkit.WebView;
import android.content.Context;
import android.content.SharedPreferences;
import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import androidx.webkit.ProfileStore;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.Test;
import org.junit.runner.RunWith;

/** Device tests for the real bootstrap and separate cookie/storage profiles. */
@RunWith(AndroidJUnit4.class)
public class MobileSecurityTest {
    private void onMain(Runnable action) {
        InstrumentationRegistry.getInstrumentation().runOnMainSync(action);
    }

    private String evaluate(WebView view, String script) throws Exception {
        CountDownLatch latch = new CountDownLatch(1);
        AtomicReference<String> result = new AtomicReference<>();
        onMain(() -> view.evaluateJavascript(script, value -> { result.set(value); latch.countDown(); }));
        assertTrue("JavaScript result timed out", latch.await(5, TimeUnit.SECONDS));
        return result.get();
    }

    private String awaitScript(WebView view, String script, String expected) throws Exception {
        String last = "";
        for (int i = 0; i < 100; i++) {
            last = evaluate(view, script);
            if (expected.equals(last)) return last;
            Thread.sleep(50);
        }
        fail("Expected " + expected + " but received " + last);
        return last;
    }

    @Test public void bundledBootstrapLoadsWithoutServerAndRejectsHttp() throws Exception {
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            AtomicReference<MainActivity> activity = new AtomicReference<>();
            scenario.onActivity(activity::set);
            WebView view = activity.get().getBridge().getWebView();
            awaitScript(view, "Boolean(document.querySelector('#server') && document.querySelector('h1').textContent)", "true");
            assertEquals("true", evaluate(view, "Boolean(window.Capacitor.Plugins.CretliBootstrap)"));
            onMain(() -> activity.get().connect("http://example.com"));
            awaitScript(view, "document.querySelector('#status').dataset.error", "\"true\"");
            scenario.onActivity(current -> assertEquals("invalid", current.state().getString("status")));
            SharedPreferences preferences = activity.get().getSharedPreferences("cretli-mobile", Context.MODE_PRIVATE);
            String previous = preferences.getString("server", "");
            try {
                onMain(() -> activity.get().connect("https://example.com:65534"));
                assertEquals("https://example.com:65534", preferences.getString("server", ""));
                scenario.recreate();
                scenario.onActivity(current -> assertEquals("https://example.com:65534", current.state().getString("server")));
            } finally {
                preferences.edit().putString("server", previous).commit();
            }
        }
    }

    @Test public void realWebViewProfilesIsolateCookiesAndLocalStorage() throws Exception {
        AtomicReference<WebView> first = new AtomicReference<>();
        AtomicReference<WebView> second = new AtomicReference<>();
        String firstProfile = "cretli-instrumentation-a";
        String secondProfile = "cretli-instrumentation-b";
        CountDownLatch cookie = new CountDownLatch(1);
        onMain(() -> {
            assertTrue("Update Android System WebView", WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE));
            // Delete prior test profiles before loading them in this process.
            for (String profile : ProfileStore.getInstance().getAllProfileNames()) {
                if (profile.startsWith("cretli-test-") || profile.startsWith("cretli-instrumentation-")) {
                    ProfileStore.getInstance().deleteProfile(profile);
                }
            }
            first.set(new WebView(InstrumentationRegistry.getInstrumentation().getTargetContext()));
            second.set(new WebView(InstrumentationRegistry.getInstrumentation().getTargetContext()));
            WebViewCompat.setProfile(first.get(), firstProfile);
            WebViewCompat.setProfile(second.get(), secondProfile);
            WebViewCompat.getProfile(first.get()).getCookieManager().setCookie("https://example.com", "session=first; Secure; Path=/", value -> cookie.countDown());
            for (WebView view : new WebView[]{first.get(), second.get()}) {
                view.getSettings().setJavaScriptEnabled(true);
                view.getSettings().setDomStorageEnabled(true);
                view.loadDataWithBaseURL("https://example.com", "<!doctype html><title>Profile test</title>", "text/html", "UTF-8", null);
            }
        });
        try {
            assertTrue(cookie.await(5, TimeUnit.SECONDS));
            awaitScript(first.get(), "document.title", "\"Profile test\"");
            awaitScript(second.get(), "document.title", "\"Profile test\"");
            assertEquals("\"first\"", evaluate(first.get(), "localStorage.setItem('draft', 'first'); localStorage.getItem('draft')"));
            assertEquals("null", evaluate(second.get(), "localStorage.getItem('draft')"));
            assertEquals("\"session=first\"", evaluate(first.get(), "document.cookie"));
            assertEquals("\"\"", evaluate(second.get(), "document.cookie"));
        } finally {
            onMain(() -> {
                first.get().destroy();
                second.get().destroy();
            });
            // Loaded profiles cannot be deleted in this process. The next test run
            // removes these dedicated profiles before loading either one.

        }
    }
}
