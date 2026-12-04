package com.cretli.mobile;

import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.util.ArrayList;

/** The only reader of outside URIs. Copies are bounded and confined to private cache. */
final class IncomingFiles {
    static final int MAX_BYTES = 16 * 1024 * 1024;
    static final int MAX_FILES = 8;
    static final class Item {
        final File file;
        final String name, mime;
        Item(File file, String name, String mime) { this.file = file; this.name = name; this.mime = mime; }
    }
    static boolean isShare(Intent intent) {
        return intent != null && (Intent.ACTION_SEND.equals(intent.getAction()) || Intent.ACTION_SEND_MULTIPLE.equals(intent.getAction()));
    }
    static ArrayList<Uri> streams(Intent intent) {
        ArrayList<Uri> result = new ArrayList<>();
        if (Intent.ACTION_SEND_MULTIPLE.equals(intent.getAction())) {
            ArrayList<Uri> values = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (values != null) result.addAll(values);
        } else {
            Uri value = intent.getParcelableExtra(Intent.EXTRA_STREAM);
            if (value != null) result.add(value);
        }
        return result;
    }
    static ArrayList<Item> copy(Context context, ArrayList<Uri> uris, File directory) throws Exception {
        if (uris.size() > MAX_FILES) throw new IllegalArgumentException("size");
        directory.mkdirs();
        ArrayList<Item> result = new ArrayList<>();
        int total = 0;
        try {
            for (Uri uri : uris) {
                if (uri == null || !"content".equals(uri.getScheme()) || uri.getUserInfo() != null
                        || (context.getPackageName() + ".picked").equals(uri.getAuthority())) throw new IllegalArgumentException("uri");
                String mime = context.getContentResolver().getType(uri);
                if (mime == null) mime = "application/octet-stream";
                if (!mime.matches("[a-zA-Z0-9!#$&^_.+-]+/[a-zA-Z0-9!#$&^_.+-]+")) throw new IllegalArgumentException("mime");
                String name = "attachment";
                try (Cursor cursor = context.getContentResolver().query(uri, new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE}, null, null, null)) {
                    if (cursor != null && cursor.moveToFirst()) {
                        name = cursor.getString(0);
                        if (!cursor.isNull(1) && cursor.getLong(1) > MAX_BYTES) throw new IllegalArgumentException("size");
                    }
                }
                name = name == null ? "attachment" : name.replaceAll("[\\\\/\\p{Cntrl}]", "_");
                if (name.isEmpty() || name.equals(".") || name.equals("..")) name = "attachment";
                name = name.substring(0, Math.min(name.length(), 160));
                File folder = new File(directory, java.util.UUID.randomUUID().toString());
                folder.mkdirs();
                File file = new File(folder, name);
                result.add(new Item(file, name, mime));
                try (InputStream input = context.getContentResolver().openInputStream(uri);
                        FileOutputStream output = new FileOutputStream(file)) {
                    if (input == null) throw new IllegalArgumentException("uri");
                    byte[] buffer = new byte[16384]; int count;
                    while ((count = input.read(buffer)) != -1) {
                        total += count;
                        if (total > MAX_BYTES) throw new IllegalArgumentException("size");
                        output.write(buffer, 0, count);
                    }
                }
            }
            return result;
        } catch (Exception error) { delete(directory); throw error; }
    }
    static void delete(File file) {
        File[] children = file.listFiles();
        if (children != null) for (File child : children) delete(child);
        file.delete();
    }
}
