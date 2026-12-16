package com.cretli.mobile;

import dadb.AdbKeyPair;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.math.BigInteger;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyFactory;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.PrivateKey;
import java.security.interfaces.RSAPublicKey;
import java.security.spec.PKCS8EncodedKeySpec;

/**
 * Generates and persists the 2048-bit RSA keypair used for ADB-over-USB authentication.
 * Keys live in app-private storage (excluded from backup) with owner-only permissions.
 * Uses pure Java crypto + RFC 4648 Base64 so it works identically on API 24+ and JVM tests.
 */
final class UsbAdbKeyStore {
    private static final int KEY_LENGTH_BITS = 2048;
    private static final int KEY_LENGTH_WORDS = KEY_LENGTH_BITS / 32; // 64
    private static final String PRIVATE_FILE = "adbkey.pk8";
    private static final String PUBLIC_FILE = "adbkey.pub";
    private static final String KEY_LABEL = " cretli-mobile\0";
    private static final char[] BASE64_ALPHABET =
            "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".toCharArray();

    private final File directory;

    UsbAdbKeyStore(File directory) {
        this.directory = directory;
    }

    synchronized AdbKeyPair loadOrCreate() throws IOException, GeneralSecurityException {
        File privateFile = new File(directory, PRIVATE_FILE);
        File publicFile = new File(directory, PUBLIC_FILE);
        if (privateFile.isFile() && publicFile.isFile() && privateFile.length() > 0 && publicFile.length() > 0) {
            byte[] privateDer = readAll(privateFile);
            byte[] publicBytes = readAll(publicFile);
            PrivateKey privateKey = KeyFactory.getInstance("RSA").generatePrivate(new PKCS8EncodedKeySpec(privateDer));
            return new AdbKeyPair(privateKey, publicBytes);
        }
        if (!directory.exists() && !directory.mkdirs()) {
            throw new IOException("Unable to create ADB key directory");
        }
        KeyPairGenerator generator = KeyPairGenerator.getInstance("RSA");
        generator.initialize(KEY_LENGTH_BITS);
        KeyPair keyPair = generator.generateKeyPair();
        byte[] privateDer = keyPair.getPrivate().getEncoded();
        byte[] publicBytes = encodeAdbPublicKey((RSAPublicKey) keyPair.getPublic());
        writePrivateFile(privateFile, privateDer);
        writePrivateFile(publicFile, publicBytes);
        return new AdbKeyPair(keyPair.getPrivate(), publicBytes);
    }

    /**
     * Encodes an RSA-2048 public key into Android's RSAPublicKey wire format:
     * base64(len, n0inv, n[64], rr[64], exponent) + " cretli-mobile\0".
     */
    static byte[] encodeAdbPublicKey(RSAPublicKey publicKey) {
        BigInteger r32 = BigInteger.ZERO.setBit(32);
        BigInteger n = publicKey.getModulus();
        BigInteger r = BigInteger.ZERO.setBit(KEY_LENGTH_BITS);
        BigInteger rr = r.modPow(BigInteger.valueOf(2), n);
        BigInteger rem = n.remainder(r32);
        BigInteger n0inv = rem.modInverse(r32).negate().remainder(r32);

        ByteBuffer buffer = ByteBuffer.allocate(524).order(ByteOrder.LITTLE_ENDIAN);
        buffer.putInt(KEY_LENGTH_WORDS);
        buffer.putInt(n0inv.intValue());

        BigInteger curN = n;
        for (int i = 0; i < KEY_LENGTH_WORDS; i++) {
            BigInteger[] div = curN.divideAndRemainder(r32);
            buffer.putInt(div[1].intValue());
            curN = div[0];
        }
        BigInteger curRr = rr;
        for (int i = 0; i < KEY_LENGTH_WORDS; i++) {
            BigInteger[] div = curRr.divideAndRemainder(r32);
            buffer.putInt(div[1].intValue());
            curRr = div[0];
        }
        buffer.putInt(publicKey.getPublicExponent().intValue());

        String encoded = base64Encode(buffer.array()) + KEY_LABEL;
        return encoded.getBytes(StandardCharsets.UTF_8);
    }

    static String base64Encode(byte[] input) {
        StringBuilder out = new StringBuilder(((input.length + 2) / 3) * 4);
        int i = 0;
        while (i < input.length) {
            int b0 = input[i++] & 0xFF;
            int b1 = i < input.length ? (input[i++] & 0xFF) : -1;
            int b2 = i < input.length ? (input[i++] & 0xFF) : -1;
            out.append(BASE64_ALPHABET[b0 >>> 2]);
            out.append(BASE64_ALPHABET[((b0 & 0x03) << 4) | (b1 >= 0 ? (b1 >>> 4) : 0)]);
            out.append(b1 >= 0 ? BASE64_ALPHABET[((b1 & 0x0F) << 2) | (b2 >= 0 ? (b2 >>> 6) : 0)] : '=');
            out.append(b2 >= 0 ? BASE64_ALPHABET[b2 & 0x3F] : '=');
        }
        return out.toString();
    }

    private static byte[] readAll(File file) throws IOException {
        try (FileInputStream in = new FileInputStream(file)) {
            byte[] data = new byte[(int) file.length()];
            int offset = 0;
            while (offset < data.length) {
                int read = in.read(data, offset, data.length - offset);
                if (read < 0) break;
                offset += read;
            }
            return data;
        }
    }

    private static void writePrivateFile(File file, byte[] bytes) throws IOException {
        try (FileOutputStream out = new FileOutputStream(file)) {
            out.write(bytes);
        }
        file.setReadable(false, false);
        file.setReadable(true, true);
        file.setWritable(false, false);
        file.setWritable(true, true);
    }
}
