package com.cretli.guifixture;

import android.app.Activity;
import android.os.Bundle;
import android.text.InputType;
import android.view.View;
import android.widget.ArrayAdapter;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ListView;
import android.widget.TextView;
import java.io.IOException;
import java.lang.ref.WeakReference;
import java.util.ArrayList;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** List, detail and save-count screens, built in code to keep the fixture small. */
public class MainActivity extends Activity {
    private static final String KEY_SCREEN = "screen";
    private static final String KEY_TRIAL = "trialId";
    private static final String LIST = "list";
    private static final String SAVES = "saves";

    private static WeakReference<MainActivity> visible = new WeakReference<>(null);

    /** "list", "saves" or the ID of the record shown in detail. */
    private String screen = LIST;

    /** Trial the screen belongs to; a screen never carries over to another trial. */
    private String trialId;

    static void onStateReset() {
        MainActivity activity = visible.get();
        if (activity == null) return;
        activity.screen = LIST;
        activity.render();
    }

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        if (saved == null) return;
        screen = saved.getString(KEY_SCREEN, LIST);
        trialId = saved.getString(KEY_TRIAL);
    }

    @Override
    protected void onResume() {
        super.onResume();
        visible = new WeakReference<>(this);
        render();
    }

    @Override
    protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        out.putString(KEY_SCREEN, screen);
        out.putString(KEY_TRIAL, trialId);
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (LIST.equals(screen)) super.onBackPressed();
        else show(LIST);
    }

    private void show(String next) {
        screen = next;
        render();
    }

    private void render() {
        try {
            JSONObject state = FixtureState.load(this);
            // A reset may happen while this activity is destroyed and later restored.
            if (!state.getString("trialId").equals(trialId)) {
                trialId = state.getString("trialId");
                screen = LIST;
            }
            LinearLayout root = new LinearLayout(this);
            root.setOrientation(LinearLayout.VERTICAL);
            root.setFitsSystemWindows(true);
            if (LIST.equals(screen)) renderList(root, state);
            else if (SAVES.equals(screen)) renderSaves(root, state);
            else renderDetail(root, state, screen);
            setContentView(root);
        } catch (IOException | JSONException e) {
            throw new IllegalStateException(e);
        }
    }

    private void renderList(LinearLayout root, JSONObject state) throws JSONException {
        EditText note = new EditText(this);
        note.setHint("Note");
        note.setInputType(InputType.TYPE_CLASS_TEXT);
        root.addView(note);
        root.addView(button("Save", view -> save(note.getText().toString())));
        root.addView(button("Saves", view -> show(SAVES)));
        // Two identically labelled buttons on purpose: acting on either is ambiguous.
        LinearLayout duplicates = new LinearLayout(this);
        duplicates.addView(button("Archive", view -> countMutation()));
        duplicates.addView(button("Archive", view -> countMutation()));
        root.addView(duplicates);

        JSONArray records = state.getJSONArray("records");
        List<String> ids = new ArrayList<>();
        List<String> labels = new ArrayList<>();
        for (int i = 0; i < records.length(); i++) {
            JSONObject record = records.getJSONObject(i);
            ids.add(record.getString("id"));
            labels.add(record.getString("id") + " — " + record.getString("text"));
        }
        ListView list = new ListView(this);
        list.setAdapter(new ArrayAdapter<>(this, android.R.layout.simple_list_item_1, labels));
        list.setOnItemClickListener((parent, view, position, rowId) -> open(ids.get(position)));
        root.addView(list, new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1));
    }

    private void renderDetail(LinearLayout root, JSONObject state, String id) throws JSONException {
        JSONArray records = state.getJSONArray("records");
        for (int i = 0; i < records.length(); i++) {
            JSONObject record = records.getJSONObject(i);
            if (!id.equals(record.getString("id"))) continue;
            root.addView(text("Detail " + id));
            root.addView(text(record.getString("text")));
        }
        root.addView(button("Back", view -> show(LIST)));
    }

    private void renderSaves(LinearLayout root, JSONObject state) throws JSONException {
        root.addView(text("Saves: " + state.getInt("mutationCount")));
        JSONArray records = state.getJSONArray("records");
        JSONObject last = records.getJSONObject(records.length() - 1);
        root.addView(text("Last record: " + last.getString("id") + " — " + last.getString("text")));
        root.addView(button("Back", view -> show(LIST)));
    }

    private void open(String id) {
        try {
            FixtureState.save(this, FixtureState.load(this).put("selectedId", id));
        } catch (IOException | JSONException e) {
            throw new IllegalStateException(e);
        }
        show(id);
    }

    private void save(String value) {
        if (value.isEmpty()) return;
        try {
            JSONObject state = FixtureState.load(this);
            JSONArray records = state.getJSONArray("records");
            records.put(new JSONObject()
                .put("id", FixtureState.recordId(records.length() + 1))
                .put("text", value));
            state.put("mutationCount", state.getInt("mutationCount") + 1);
            FixtureState.save(this, state);
        } catch (IOException | JSONException e) {
            throw new IllegalStateException(e);
        }
        show(SAVES);
    }

    private void countMutation() {
        try {
            JSONObject state = FixtureState.load(this);
            FixtureState.save(this, state.put("mutationCount", state.getInt("mutationCount") + 1));
        } catch (IOException | JSONException e) {
            throw new IllegalStateException(e);
        }
    }

    private Button button(String label, View.OnClickListener listener) {
        Button button = new Button(this);
        button.setText(label);
        button.setAllCaps(false);
        button.setOnClickListener(listener);
        return button;
    }

    private TextView text(String value) {
        TextView view = new TextView(this);
        view.setText(value);
        view.setTextSize(20);
        view.setPadding(32, 32, 32, 32);
        return view;
    }
}
