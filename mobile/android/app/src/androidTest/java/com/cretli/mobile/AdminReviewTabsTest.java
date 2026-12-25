package com.cretli.mobile;

import static org.junit.Assert.*;
import static androidx.test.espresso.Espresso.onView;
import static androidx.test.espresso.action.ViewActions.*;
import static androidx.test.espresso.assertion.ViewAssertions.matches;
import static androidx.test.espresso.matcher.ViewMatchers.*;
import static org.hamcrest.Matchers.containsString;
import static org.hamcrest.Matchers.not;

import android.content.Intent;
import android.widget.RadioButton;
import android.widget.RadioGroup;
import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class AdminReviewTabsTest {
    private static void selectTab(String model) throws Exception {
        var tab = onView(withText(model));
        tab.perform(click());
        for (int i = 0; i < 20; i++) {
            try { tab.check(matches(isChecked())); return; }
            catch (AssertionError e) { Thread.sleep(50); }
        }
        tab.check(matches(isChecked()));
    }

    // Build with -PadminReviewTest. Run with -e class com.cretli.mobile.AdminReviewTabsTest com.cretli.mobile.test/com.cretli.mobile.AdminReviewRunner
    @Test public void twoOpinions() throws Exception {
        var runner = InstrumentationRegistry.getInstrumentation();
        org.junit.Assume.assumeTrue(runner instanceof AdminReviewRunner);
        String id = "00000000-0000-4000-8000-000000000001";
        var job = new JSONObject().put("id", id).put("sha256", "demo");
        var rows = new org.json.JSONArray();
        for (String model : new String[]{"qwen3:4b", "qwen3:8b"}) {
            rows.put(new JSONObject().put("model", model).put("level", "low")
                    .put("risk", "Read only").put("effect", rows.length() == 0 ?
                            "First assessment" : "Second assessment " + "detail ".repeat(24) + "end"));
        }
        var response = new JSONObject().put("ref", id).put("sha256", "demo")
                .put("analysis", new JSONObject().put("reviews", rows));
        Intent intent = new Intent(runner.getTargetContext(), AdminActivity.class)
                .putExtra("token", "demo").putExtra("consentId", id).putExtra("review", response.toString());
        try (ActivityScenario<AdminActivity> scenario = ActivityScenario.launch(intent)) {
            var header = AdminActivity.class.getDeclaredMethod("header");
            var show = AdminActivity.class.getDeclaredMethod("showAnalysis", JSONObject.class);
            header.setAccessible(true);
            show.setAccessible(true);
            scenario.onActivity(activity -> {
                try {
                    header.invoke(activity);
                    show.invoke(activity, job);
                } catch (ReflectiveOperationException e) { throw new AssertionError(e); }
            });
            for (int i = 0; i < 50; i++) {
                try { onView(isAssignableFrom(RadioGroup.class)).check(matches(isDisplayed())); break; }
                catch (androidx.test.espresso.NoMatchingViewException e) { Thread.sleep(100); }
            }
            onView(isAssignableFrom(RadioGroup.class)).check((view, error) -> {
                if (error != null) throw error;
                RadioGroup group = (RadioGroup)view;
                assertEquals(2, group.getChildCount());
                for (int i = 0; i < 2; i++) {
                    RadioButton tab = (RadioButton)group.getChildAt(i);
                    var dot = (android.graphics.drawable.GradientDrawable)tab.getCompoundDrawablesRelative()[0];
                    int color = dot.getColor().getDefaultColor();
                    assertTrue(android.graphics.Color.green(color) > android.graphics.Color.red(color));
                    assertTrue(tab.getContentDescription().toString().contains(view.getResources().getString(R.string.admin_ai_low)));
                }
            });
            onView(withText("qwen3:4b")).check(matches(isChecked()));
            onView(withText(containsString("First assessment"))).check(matches(isDisplayed()));
            // Wait for the floating window to finish its entrance animation before injecting touch.
            Thread.sleep(800);
            selectTab("qwen3:8b");
            onView(withText(containsString("Second assessment"))).check(matches(not(withText(containsString("end")))));
            onView(withText(R.string.admin_ai_more)).perform(scrollTo(), click());
            onView(withText(containsString("detail end"))).check(matches(isDisplayed()));
            selectTab("qwen3:4b");
            onView(withText("qwen3:8b")).check(matches(isNotChecked()));
            onView(withText(containsString("First assessment"))).check(matches(isDisplayed()));
        }
    }
}
