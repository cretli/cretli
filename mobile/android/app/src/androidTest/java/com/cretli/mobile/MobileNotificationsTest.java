package com.cretli.mobile;

import static org.junit.Assert.*;
import android.Manifest;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;
import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import java.util.UUID;

@RunWith(AndroidJUnit4.class)
public class MobileNotificationsTest {
    private Context context() { return InstrumentationRegistry.getInstrumentation().getTargetContext(); }

    @Test public void alertAndQuietChannelsAndPersistentDeduplication() throws Exception {
        Context context = context();
        if (Build.VERSION.SDK_INT >= 33) InstrumentationRegistry.getInstrumentation().getUiAutomation()
            .grantRuntimePermission(context.getPackageName(), Manifest.permission.POST_NOTIFICATIONS);
        MobileNotifications notifications = new MobileNotifications(context);
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel alert = manager.getNotificationChannel(MobileNotifications.ALERT);
            NotificationChannel quiet = manager.getNotificationChannel(MobileNotifications.QUIET);
            assertNotNull(alert.getSound());
            assertTrue(alert.shouldVibrate());
            assertNull(quiet.getSound());
            assertFalse(quiet.shouldVibrate());
        }
        String id = "test-" + UUID.randomUUID();
        String origin = "https://example.com";
        JSONObject request = new JSONObject().put("origin", origin).put("notificationId", id).put("revision", 1)
            .put("chatId", "chat-test").put("title", "Test").put("body", "Quiet notification").put("silent", true);
        String tag = "seen:" + ServerPolicy.profile(origin) + ":" + id;
        try {
            assertEquals("granted", notifications.permission());
            assertTrue(notifications.show(origin, request));
            assertFalse(new MobileNotifications(context).show(origin, request));
            request.put("revision", 2);
            assertFalse(new MobileNotifications(context).show(origin, request));
            boolean found = false;
            for (android.service.notification.StatusBarNotification posted : manager.getActiveNotifications()) {
                if (!tag.equals(posted.getTag())) continue;
                found = true;
                if (Build.VERSION.SDK_INT >= 26) assertEquals(MobileNotifications.QUIET, posted.getNotification().getChannelId());
                assertNotNull(posted.getNotification().contentIntent);
            }
            assertTrue("Quiet notifications must stay visible", found);
            try { notifications.show("https://other.example", request); fail("Cross-server payload accepted"); }
            catch (IllegalArgumentException expected) { /* Exact-origin mismatch must fail. */ }
        } finally {
            manager.cancel(tag, 0);
            SharedPreferences store = context.getSharedPreferences("cretli-notifications", Context.MODE_PRIVATE);
            SharedPreferences.Editor edit = store.edit().remove(tag);
            for (String key : store.getAll().keySet()) {
                if (key.startsWith("tap:") && store.getString(key, "").contains("chat-test")) edit.remove(key);
            }
            edit.commit();
        }
    }

    @Test public void coldAndWarmTapSelectConfiguredServerAndExactChatAndRejectForgedTargets() throws Exception {
        Context context = context();
        SharedPreferences configured = context.getSharedPreferences("cretli-mobile", Context.MODE_PRIVATE);
        SharedPreferences store = context.getSharedPreferences("cretli-notifications", Context.MODE_PRIVATE);
        String previous = configured.getString("server", "");
        String first = "https://example.com:65533";
        String second = "https://example.com:65534";
        boolean hadFirst = configured.getBoolean("configured:" + first, false);
        boolean hadSecond = configured.getBoolean("configured:" + second, false);
        String cold = UUID.randomUUID().toString();
        String warm = UUID.randomUUID().toString();
        JSONObject record = new JSONObject().put("origin", first).put("chatId", "cold-chat").put("at", System.currentTimeMillis());
        store.edit().putString("tap:" + cold, record.toString()).commit();
        record.put("origin", second).put("chatId", "warm-chat");
        store.edit().putString("tap:" + warm, record.toString()).commit();
        configured.edit().putBoolean("configured:" + first, true).putBoolean("configured:" + second, true).commit();
        try {
            MobileNotifications notifications = new MobileNotifications(context);
            Intent forged = new Intent(context, MainActivity.class).putExtra("origin", first).putExtra("chatId", "stolen");
            assertNull(notifications.target(forged, configured));
            Intent intent = MobileNotifications.tapIntent(context, cold);
            assertEquals("cold-chat", new MobileNotifications(context).target(intent, configured).getString("chatId"));
            try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(intent)) {
                scenario.onActivity(activity -> {
                    assertEquals(first, activity.state().getString("server"));
                    assertTarget(activity, "cold-chat");
                });
                scenario.recreate();
                scenario.onActivity(activity -> {
                    assertEquals(first, activity.state().getString("server"));
                    assertTarget(activity, "cold-chat");
                    activity.onNewIntent(MobileNotifications.tapIntent(context, warm));
                    assertEquals(second, activity.state().getString("server"));
                    assertTarget(activity, "warm-chat");
                    // Restore the launch identity used by ActivityScenario lifecycle tracking.
                    activity.setIntent(intent);
                    activity.finish();
                });
            }
            configured.edit().remove("configured:" + second).commit();
            assertNull(notifications.target(MobileNotifications.tapIntent(context, warm), configured));
        } finally {
            configured.edit().putString("server", previous).putBoolean("configured:" + first, hadFirst)
                .putBoolean("configured:" + second, hadSecond).commit();
            store.edit().remove("tap:" + cold).remove("tap:" + warm).commit();
        }
    }

    private void assertTarget(MainActivity activity, String expected) {
        try {
            java.lang.reflect.Field field = MainActivity.class.getDeclaredField("notificationTarget");
            field.setAccessible(true);
            assertEquals(expected, ((JSONObject) field.get(activity)).getString("chatId"));
        } catch (Exception error) { throw new AssertionError(error); }
    }
}
