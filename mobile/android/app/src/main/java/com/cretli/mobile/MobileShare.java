package com.cretli.mobile;

import android.content.Intent;
import android.widget.EditText;
import android.widget.Toast;
import androidx.appcompat.app.AlertDialog;
import com.getcapacitor.JSObject;
import java.io.File;
import java.io.RandomAccessFile;
import java.util.ArrayList;
import java.util.UUID;
import org.json.JSONArray;
import org.json.JSONObject;

/** No persisted outgoing queue: restart, auth change and navigation discard a bound share. */
final class MobileShare {
    private final MainActivity activity;
    private final File root;
    private File directory;
    private ArrayList<IncomingFiles.Item> files = new ArrayList<>();
    private String token = "", origin = "", text = "", chat = "";
    private boolean bound;
    private ShareBinding ownership;
    private int revision;
    private AlertDialog dialog;

    MobileShare(MainActivity activity) {
        this.activity = activity;
        root = new File(activity.getCacheDir(), "incoming-share");
        IncomingFiles.delete(root);
    }
    boolean receive(Intent intent) {
        if (!IncomingFiles.isShare(intent) || (intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) return false;
        activity.setIntent(new Intent(activity, MainActivity.class));
        clear();
        EditText address = new EditText(activity);
        address.setInputType(android.text.InputType.TYPE_CLASS_TEXT | android.text.InputType.TYPE_TEXT_VARIATION_URI);
        address.setText(activity.serverOrigin());
        dialog = new AlertDialog.Builder(activity).setTitle(R.string.mobile_share_server)
            .setMessage(R.string.mobile_share_server_hint).setView(address)
            .setNegativeButton(R.string.mobile_share_cancel, (view, which) -> clear())
            .setOnCancelListener(view -> clear())
            .setPositiveButton(R.string.mobile_share_continue, (view, which) -> {
                final String selected;
                try { selected = ServerPolicy.serverOrigin(address.getText().toString()); }
                catch (Exception invalid) { error(); return; }
                activity.connect(selected);
                final String selectedCookie = activity.sessionCookie();
                final int ticket = ++revision;
                final File stage = new File(root, UUID.randomUUID().toString());
                activity.background(() -> {
                    try {
                        CharSequence extra = intent.getCharSequenceExtra(Intent.EXTRA_TEXT);
                        String value = extra == null ? "" : extra.toString();
                        if (value.length() > 65536) throw new IllegalArgumentException("size");
                        ArrayList<IncomingFiles.Item> copied = IncomingFiles.copy(activity, IncomingFiles.streams(intent), stage);
                        if (value.isEmpty() && copied.isEmpty()) throw new IllegalArgumentException("empty");
                        activity.onMain(() -> {
                            if (ticket != revision || !selected.equals(activity.serverOrigin())) { IncomingFiles.delete(stage); return; }
                            files = copied; directory = stage; origin = selected; text = value;
                            ownership = new ShareBinding(selected, selectedCookie); token = UUID.randomUUID().toString();
                            activity.signalShare();
                        });
                    } catch (Exception invalid) { IncomingFiles.delete(stage); activity.onMain(() -> { if (ticket == revision) error(); }); }
                });
            }).create();
        dialog.show();
        return true;
    }
    void session(String selected, String cookie) {
        if (!token.isEmpty() && (ownership == null || !ownership.check(selected, cookie))) clear();
    }
    JSObject command(String command, JSONObject request, String selected, String cookie) throws Exception {
        session(selected, cookie);
        JSObject result = new JSObject();
        if (token.isEmpty()) return result;
        bound = true;
        if (command.equals("sharePending")) {
            JSONArray items = new JSONArray();
            for (IncomingFiles.Item item : files) items.put(new JSONObject().put("name", item.name).put("type", item.mime).put("size", item.file.length()));
            result.put("token", token); result.put("text", text); result.put("files", items); return result;
        }
        if (!token.equals(request.optString("token"))) throw new IllegalArgumentException("token");
        if (command.equals("shareCancel") || command.equals("shareComplete")) { clear(); return result; }
        String target = request.optString("chatId");
        if (!target.matches("[a-zA-Z0-9_-]{1,128}")) throw new IllegalArgumentException("chat");
        if (command.equals("shareConfirm")) { chat = target; result.put("confirmed", true); return result; }
        if (command.equals("shareValidate")) {
            if (!chat.equals(target)) throw new IllegalArgumentException("chat");
            result.put("confirmed", true); return result;
        }
        if (!command.equals("shareRead") || !chat.equals(target)) throw new IllegalArgumentException("confirmation");
        int index = request.getInt("index"), offset = request.getInt("offset");
        if (index < 0 || index >= files.size() || offset < 0 || offset > files.get(index).file.length()) throw new IllegalArgumentException("range");
        try (RandomAccessFile input = new RandomAccessFile(files.get(index).file, "r")) {
            input.seek(offset);
            byte[] bytes = new byte[(int) Math.min(49152, input.length() - offset)]; input.readFully(bytes);
            result.put("base64", android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP));
        }
        return result;
    }
    void navigation() { if (bound) clear(); }
    void clear() {
        revision++;
        if (dialog != null) { dialog.dismiss(); dialog = null; }
        if (directory != null) IncomingFiles.delete(directory);
        directory = null; files.clear(); token = origin = text = chat = ""; bound = false;
        if (ownership != null) ownership.invalidate();
        ownership = null;
    }
    private void error() { clear(); Toast.makeText(activity, R.string.mobile_share_error, Toast.LENGTH_LONG).show(); }
}
