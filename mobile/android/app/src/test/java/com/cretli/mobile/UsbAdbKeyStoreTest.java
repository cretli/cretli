package com.cretli.mobile;

import static org.junit.Assert.*;

import dadb.AdbKeyPair;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import org.junit.Test;

public class UsbAdbKeyStoreTest {
    @Test
    public void generatesPersistsAndReloadsStableRsaKeyPair() throws Exception {
        File dir = Files.createTempDirectory("cretli-usb-adb-key-").toFile();
        try {
            UsbAdbKeyStore store = new UsbAdbKeyStore(dir);
            AdbKeyPair first = store.loadOrCreate();
            AdbKeyPair second = store.loadOrCreate();

            assertNotNull(first);
            assertNotNull(second);
            assertArrayEquals(first.getPublicKeyBytes$dadb(), second.getPublicKeyBytes$dadb());

            String pubText = new String(first.getPublicKeyBytes$dadb(), StandardCharsets.UTF_8);
            assertTrue("Public key must end with label and NUL", pubText.endsWith(" cretli-mobile\0"));
            String b64 = pubText.substring(0, pubText.indexOf(' '));
            // 524 bytes encoded in Base64 is 700 characters (ceil(524 / 3) * 4 = 700).
            assertEquals(700, b64.length());
            assertTrue(new File(dir, "adbkey.pk8").isFile());
            assertTrue(new File(dir, "adbkey.pub").isFile());
        } finally {
            for (File f : dir.listFiles() != null ? dir.listFiles() : new File[0]) f.delete();
            dir.delete();
        }
    }
}
