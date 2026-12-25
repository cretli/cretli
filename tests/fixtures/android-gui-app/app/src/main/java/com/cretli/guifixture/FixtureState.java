package com.cretli.guifixture;

import android.content.Context;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Persisted fixture state, read by oracle.mjs. The schema and the seed data match
 * tests/fixtures/gui-web/state.mjs.
 */
final class FixtureState {
    static final String FILE_NAME = "gui-state.json";
    static final int RECORD_COUNT = 45;

    private FixtureState() {}

    static String recordId(int index) {
        return String.format(Locale.ROOT, "REC-%03d", index);
    }

    static JSONObject seed(String trialId) throws JSONException {
        JSONArray records = new JSONArray();
        for (int i = 1; i <= RECORD_COUNT; i++) {
            records.put(new JSONObject()
                .put("id", recordId(i))
                .put("text", String.format(Locale.ROOT, "Record %03d", i)));
        }
        return new JSONObject()
            .put("schemaVersion", 1)
            .put("trialId", trialId)
            .put("selectedId", JSONObject.NULL)
            .put("mutationCount", 0)
            .put("records", records);
    }

    static synchronized JSONObject load(Context context) throws IOException, JSONException {
        File file = new File(context.getFilesDir(), FILE_NAME);
        if (!file.exists()) return reset(context, "unreset");
        try (InputStream in = new FileInputStream(file)) {
            ByteArrayOutputStream bytes = new ByteArrayOutputStream();
            byte[] buffer = new byte[4096];
            for (int n = in.read(buffer); n != -1; n = in.read(buffer)) bytes.write(buffer, 0, n);
            return new JSONObject(new String(bytes.toByteArray(), StandardCharsets.UTF_8));
        }
    }

    static synchronized JSONObject reset(Context context, String trialId) throws IOException, JSONException {
        JSONObject state = seed(trialId);
        save(context, state);
        return state;
    }

    /** Writes a temporary file and renames it, so a reader never sees a partial state. */
    static synchronized void save(Context context, JSONObject state) throws IOException {
        File target = new File(context.getFilesDir(), FILE_NAME);
        File temporary = new File(context.getFilesDir(), FILE_NAME + ".tmp");
        try (FileOutputStream out = new FileOutputStream(temporary)) {
            out.write(state.toString().getBytes(StandardCharsets.UTF_8));
            out.getFD().sync();
        }
        if (!temporary.renameTo(target)) throw new IOException("could not replace " + FILE_NAME);
    }
}
