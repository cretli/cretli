package com.cretli.mobile;

import android.Manifest;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebView;
import android.widget.Toast;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.core.content.ContextCompat;
import androidx.core.content.FileProvider;
import java.io.File;
import java.util.ArrayList;

/** Both Chrome callbacks need a short-lived authorization from the exact-origin main frame. */
final class MobileMedia extends WebChromeClient {
    private final MainActivity activity;
    private final ActivityResultLauncher<String> microphone;
    private final ActivityResultLauncher<Intent> picker;
    private PermissionRequest audio;
    private ValueCallback<Uri[]> files;
    private long audioUntil, fileUntil;
    private boolean micLaunched, pickerLaunched, multiple;
    private final File root;
    private File copies;
    private int revision;

    MobileMedia(MainActivity activity) {
        this.activity = activity;
        root = new File(activity.getCacheDir(), "picked-files");
        IncomingFiles.delete(root);
        microphone = activity.registerForActivityResult(new ActivityResultContracts.RequestPermission(), granted -> {
            micLaunched = false;
            finishAudio();
        });
        picker = activity.registerForActivityResult(new ActivityResultContracts.StartActivityForResult(), result -> {
            pickerLaunched = false;
            if (files == null) return;
            if (result.getResultCode() != android.app.Activity.RESULT_OK || result.getData() == null) { cancelFiles(); return; }
            final int ticket = revision;
            final Intent data = result.getData();
            activity.authorizeMedia(activity.serverOrigin(), () -> {
                if (ticket != revision || files == null) return;
                ArrayList<Uri> selected = new ArrayList<>();
                if (data.getClipData() != null) {
                    int count = data.getClipData().getItemCount();
                    if (count > (multiple ? IncomingFiles.MAX_FILES : 1)) { cancelFiles(); return; }
                    for (int i = 0; i < count; i++) selected.add(data.getClipData().getItemAt(i).getUri());
                } else if (data.getData() != null) selected.add(data.getData());
                final File stage = new File(root, java.util.UUID.randomUUID().toString());
                activity.background(() -> {
                    try {
                        ArrayList<IncomingFiles.Item> items = IncomingFiles.copy(activity, selected, stage);
                        Uri[] uris = new Uri[items.size()];
                        for (int i = 0; i < items.size(); i++) uris[i] = FileProvider.getUriForFile(activity, activity.getPackageName() + ".picked", items.get(i).file);
                        activity.onMain(() -> activity.authorizeMedia(activity.serverOrigin(), () -> {
                            if (ticket != revision || files == null) { IncomingFiles.delete(stage); return; }
                            ValueCallback<Uri[]> callback = files; files = null; copies = stage;
                            callback.onReceiveValue(uris);
                        }, () -> { IncomingFiles.delete(stage); if (ticket == revision) cancelFiles(); }));
                    } catch (Exception invalid) { activity.onMain(() -> { if (ticket == revision) { cancelFiles(); feedback(R.string.mobile_file_denied); } }); }
                });
            }, () -> { if (ticket == revision) cancelFiles(); });
        });
    }
    void prepare(String kind) {
        long until = android.os.SystemClock.elapsedRealtime() + 10000;
        if (kind.equals("audio")) audioUntil = until;
        if (kind.equals("file")) fileUntil = until;
    }
    @Override public void onPermissionRequest(PermissionRequest request) {
        if (audio != null || micLaunched || android.os.SystemClock.elapsedRealtime() > audioUntil
                || request.getResources().length != 1 || !PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(request.getResources()[0])) {
            request.deny(); return;
        }
        audioUntil = 0; audio = request;
        final int ticket = revision;
        activity.authorizeMedia(request.getOrigin().toString(), () -> {
            if (ticket != revision || audio != request) return;
            if (ContextCompat.checkSelfPermission(activity, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) finishAudio();
            else { micLaunched = true; microphone.launch(Manifest.permission.RECORD_AUDIO); }
        }, () -> { if (audio == request) cancelAudio(); });
    }
    private void finishAudio() {
        final PermissionRequest request = audio;
        if (request == null) return;
        final int ticket = revision;
        activity.authorizeMedia(request.getOrigin().toString(), () -> {
            if (ticket != revision || audio != request) return;
            audio = null;
            if (ContextCompat.checkSelfPermission(activity, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                request.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
            } else { request.deny(); feedback(R.string.mobile_mic_denied); }
        }, () -> { if (audio == request) cancelAudio(); });
    }
    @Override public void onPermissionRequestCanceled(PermissionRequest request) { if (audio == request) cancelAudio(); }
    @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
        if (files != null || pickerLaunched || android.os.SystemClock.elapsedRealtime() > fileUntil
                || params.getMode() != FileChooserParams.MODE_OPEN && params.getMode() != FileChooserParams.MODE_OPEN_MULTIPLE) {
            callback.onReceiveValue(null); return true;
        }
        fileUntil = 0; files = callback;
        multiple = params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE;
        final int ticket = revision;
        activity.authorizeMedia(view.getUrl(), () -> {
            if (ticket != revision || files != callback) return;
            try {
                if (copies != null) IncomingFiles.delete(copies);
                Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE); intent.setType("*/*");
                ArrayList<String> types = new ArrayList<>();
                for (String type : params.getAcceptTypes()) if (type.matches("[a-zA-Z0-9.+*-]+/[a-zA-Z0-9.+*-]+")) types.add(type);
                if (!types.isEmpty()) intent.putExtra(Intent.EXTRA_MIME_TYPES, types.toArray(new String[0]));
                intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, multiple);
                pickerLaunched = true; picker.launch(intent);
            } catch (Exception unavailable) { pickerLaunched = false; cancelFiles(); feedback(R.string.mobile_file_denied); }
        }, () -> { if (files == callback) cancelFiles(); });
        return true;
    }
    private void feedback(int message) { Toast.makeText(activity, message, Toast.LENGTH_LONG).show(); }
    private void cancelAudio() { if (audio != null) audio.deny(); audio = null; }
    private void cancelFiles() { ValueCallback<Uri[]> callback = files; files = null; if (callback != null) callback.onReceiveValue(null); }
    void invalidate() {
        revision++; audioUntil = fileUntil = 0; cancelAudio(); cancelFiles();
        if (copies != null) IncomingFiles.delete(copies);
        copies = null;
    }
}
