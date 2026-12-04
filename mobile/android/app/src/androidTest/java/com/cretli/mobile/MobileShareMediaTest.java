package com.cretli.mobile;

import static org.junit.Assert.*;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.webkit.PermissionRequest;
import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.File;
import java.util.ArrayList;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class MobileShareMediaTest {
    @Test public void contentResolverCopiesAndSanitizesOnlyBoundedContentUris() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        File directory = new File(context.getCacheDir(), "share-instrumentation");
        ArrayList<Uri> uris = new ArrayList<>();
        uris.add(Uri.parse("content://com.cretli.mobile.test.incoming/pdf"));
        try {
            ArrayList<IncomingFiles.Item> items = IncomingFiles.copy(context, uris, directory);
            assertEquals(1, items.size());
            assertEquals("application/pdf", items.get(0).mime);
            assertFalse(items.get(0).name.contains("/"));
            assertTrue(items.get(0).file.getCanonicalPath().startsWith(directory.getCanonicalPath() + File.separator));
            assertEquals("%PDF-1.7 sample", new String(java.nio.file.Files.readAllBytes(items.get(0).file.toPath()), java.nio.charset.StandardCharsets.UTF_8));
        } finally { IncomingFiles.delete(directory); }
        for (String uri : new String[]{"file:///etc/passwd", "content://com.cretli.mobile.test.incoming/oversized", "content://com.cretli.mobile.picked/picked/private"}) {
            uris.clear(); uris.add(Uri.parse(uri));
            try { IncomingFiles.copy(context, uris, directory); fail("Unsafe input accepted"); }
            catch (IllegalArgumentException expected) { assertFalse(directory.exists()); }
        }
    }

    @Test public void shareBindingDoesNotSurviveServerSessionChangeOrCancellation() {
        ShareBinding binding = new ShareBinding("https://example.com", "session-a");
        assertTrue(binding.check("https://example.com", "session-a"));
        assertFalse(binding.check("https://other.example", "session-a"));
        assertFalse(binding.check("https://example.com", "session-a"));
        binding = new ShareBinding("https://example.com", "session-a");
        assertFalse(binding.check("https://example.com", "session-b"));
        binding = new ShareBinding("https://example.com", "session-a");
        binding.invalidate(); assertFalse(binding.check("https://example.com", "session-a"));
    }

    @Test public void audioCaptureWithoutMainFrameAuthorizationAndForeignOriginsAreDenied() throws Exception {
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            scenario.onActivity(activity -> {
                try {
                    java.lang.reflect.Field field = MainActivity.class.getDeclaredField("media"); field.setAccessible(true);
                    MobileMedia media = (MobileMedia) field.get(activity);
                    FakeAudio request = new FakeAudio();
                    media.onPermissionRequest(request); assertTrue(request.denied); assertFalse(request.granted);
                    media.prepare("audio"); request = new FakeAudio();
                    media.onPermissionRequest(request); assertTrue(request.denied); assertFalse(request.granted);
                    media.invalidate();
                } catch (ReflectiveOperationException error) { throw new AssertionError(error); }
            });
            scenario.recreate();
        }
    }
    @Test public void systemSendAndSendMultipleAreRecognizedButOtherActionsAreNot() {
        assertTrue(IncomingFiles.isShare(new Intent(Intent.ACTION_SEND).setType("text/plain")));
        assertTrue(IncomingFiles.isShare(new Intent(Intent.ACTION_SEND_MULTIPLE).setType("image/*")));
        assertFalse(IncomingFiles.isShare(new Intent(Intent.ACTION_VIEW)));
    }
    private static final class FakeAudio extends PermissionRequest {
        boolean denied, granted;
        @Override public Uri getOrigin() { return Uri.parse("https://foreign.example"); }
        @Override public String[] getResources() { return new String[]{RESOURCE_AUDIO_CAPTURE}; }
        @Override public void grant(String[] resources) { granted = true; }
        @Override public void deny() { denied = true; }
    }
}
