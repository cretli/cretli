package com.cretli.mobile;

import java.io.IOException;
import java.io.OutputStream;

/** Saves the verified CA certificate for Android's installer. Blocking: call from a background thread only. */
final class DevicePairCaFile {
    static final String NAME = "cretli-ca.crt";

    private DevicePairCaFile() {}

    /** The MediaStore operations used here, separated so failures can be tested on the JVM. */
    interface Store<T> {
        T insert(String name);
        OutputStream open(T entry) throws IOException;
        String displayName(T entry);
        void delete(T entry);
    }

    /**
     * @return the name the file really got (MediaStore renames duplicates), or null when it was not saved;
     *         an incomplete entry is removed
     */
    static <T> String save(Store<T> store, byte[] der) {
        T entry = null;
        try {
            entry = store.insert(NAME);
            if (entry == null) return null;
            try (OutputStream out = store.open(entry)) {
                if (out == null) throw new IOException("no output stream");
                out.write(der);
            }
        } catch (IOException | RuntimeException failure) {
            if (entry != null) {
                try { store.delete(entry); } catch (RuntimeException undeletable) { /* nothing more to clean up */ }
            }
            return null;
        }
        try {
            String actual = store.displayName(entry);
            return actual == null || actual.isEmpty() ? NAME : actual;
        } catch (RuntimeException unreadable) { return NAME; }
    }
}
