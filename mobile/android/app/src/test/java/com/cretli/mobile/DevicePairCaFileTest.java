package com.cretli.mobile;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import org.junit.Test;

public class DevicePairCaFileTest {
    private static final byte[] DER = {1, 2, 3};

    private static class FakeStore implements DevicePairCaFile.Store<String> {
        final ByteArrayOutputStream written = new ByteArrayOutputStream();
        String entry = "entry";
        String name = DevicePairCaFile.NAME;
        boolean deleted;
        @Override public String insert(String requested) { return entry; }
        @Override public OutputStream open(String target) throws IOException { return written; }
        @Override public String displayName(String target) { return name; }
        @Override public void delete(String target) { deleted = true; }
    }

    @Test public void returnsTheNameMediaStoreReallyUsed() {
        FakeStore store = new FakeStore();
        store.name = "cretli-ca (1).crt";
        assertEquals("cretli-ca (1).crt", DevicePairCaFile.save(store, DER));
        assertArrayEquals(DER, store.written.toByteArray());
        assertFalse(store.deleted);
    }

    @Test public void unreadableNameFallsBackToTheRequestedOne() {
        FakeStore store = new FakeStore();
        store.name = null;
        assertEquals(DevicePairCaFile.NAME, DevicePairCaFile.save(store, DER));
        assertEquals(DevicePairCaFile.NAME, DevicePairCaFile.save(new FakeStore() {
            @Override public String displayName(String target) { throw new SecurityException(); }
        }, DER));
    }

    @Test public void failedInsertIsReported() {
        FakeStore store = new FakeStore();
        store.entry = null;
        assertNull(DevicePairCaFile.save(store, DER));
        assertFalse(store.deleted);
        assertNull(DevicePairCaFile.save(new FakeStore() {
            @Override public String insert(String requested) { throw new IllegalStateException(); }
        }, DER));
    }

    @Test public void missingStreamRemovesTheEntry() {
        FakeStore store = new FakeStore() {
            @Override public OutputStream open(String target) { return null; }
        };
        assertNull(DevicePairCaFile.save(store, DER));
        assertTrue(store.deleted);
    }

    @Test public void failedWriteRemovesTheEntryEvenWhenDeleteFails() {
        class Failing extends FakeStore {
            @Override public OutputStream open(String target) {
                return new OutputStream() {
                    @Override public void write(int value) throws IOException { throw new IOException("disk full"); }
                };
            }
        }
        FakeStore store = new Failing();
        assertNull(DevicePairCaFile.save(store, DER));
        assertTrue(store.deleted);
        assertNull(DevicePairCaFile.save(new Failing() {
            @Override public void delete(String target) { throw new SecurityException(); }
        }, DER));
    }
}
