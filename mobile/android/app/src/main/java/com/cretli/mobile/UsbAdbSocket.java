package com.cretli.mobile;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Socket;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;

/**
 * Adapts a USB bulk transport to a java.net.Socket so dadb's AdbConnection can speak
 * the standard ADB wire protocol over Android USB Host bulk IN/OUT endpoints.
 *
 * Android adbd over USB expects each 24-byte ADB message header and its payload (when
 * data_length > 0) in separate USB bulk OUT transfers, followed by a zero-length packet
 * whenever a transfer length is an exact multiple of the endpoint max packet size.
 */
final class UsbAdbSocket extends Socket {
    static final int ADB_HEADER_SIZE = 24;
    static final int CMD_AUTH = 0x48545541; // "AUTH"
    static final int AUTH_RSAPUBLICKEY = 3;
    private static final int READ_TIMEOUT_MS = 60_000;
    private static final int WRITE_TIMEOUT_MS = 10_000;

    interface UsbBulkTransport {
        int read(byte[] buffer, int timeoutMs) throws IOException;
        int write(byte[] data, int length, int timeoutMs) throws IOException;
        int maxPacketSize();
        void close();
    }

    private final UsbBulkTransport transport;
    private final UsbAdbInputStream input;
    private final UsbAdbOutputStream output;
    private volatile boolean closed;

    UsbAdbSocket(UsbBulkTransport transport, Runnable onRsaPromptSent) {
        this.transport = transport;
        this.input = new UsbAdbInputStream(transport);
        this.output = new UsbAdbOutputStream(transport, onRsaPromptSent);
    }

    @Override
    public InputStream getInputStream() {
        return input;
    }

    @Override
    public OutputStream getOutputStream() {
        return output;
    }

    @Override
    public boolean isClosed() {
        return closed;
    }

    @Override
    public synchronized void close() {
        if (closed) return;
        closed = true;
        transport.close();
    }

    private final class UsbAdbInputStream extends InputStream {
        private final UsbBulkTransport bulk;
        private final byte[] buffer = new byte[16 * 1024];
        private int position = 0;
        private int limit = 0;

        UsbAdbInputStream(UsbBulkTransport bulk) {
            this.bulk = bulk;
        }

        @Override
        public int read() throws IOException {
            byte[] single = new byte[1];
            int count = read(single, 0, 1);
            return count < 0 ? -1 : (single[0] & 0xFF);
        }

        @Override
        public int read(byte[] dest, int off, int len) throws IOException {
            if (len == 0) return 0;
            while (position >= limit) {
                if (closed) return -1;
                int received = bulk.read(buffer, READ_TIMEOUT_MS);
                if (received < 0) {
                    throw new IOException("USB bulk read failed or timed out");
                }
                if (received == 0) {
                    // Zero-length packet: keep reading for the next USB frame.
                    continue;
                }
                position = 0;
                limit = received;
            }
            int available = limit - position;
            int toCopy = Math.min(available, len);
            System.arraycopy(buffer, position, dest, off, toCopy);
            position += toCopy;
            return toCopy;
        }
    }

    private final class UsbAdbOutputStream extends OutputStream {
        private final UsbBulkTransport bulk;
        private final Runnable onRsaPromptSent;
        private final ByteArrayOutputStream pending = new ByteArrayOutputStream(512);
        private int expectedPayload = -1;

        UsbAdbOutputStream(UsbBulkTransport bulk, Runnable onRsaPromptSent) {
            this.bulk = bulk;
            this.onRsaPromptSent = onRsaPromptSent;
        }

        @Override
        public void write(int b) throws IOException {
            write(new byte[]{(byte) b}, 0, 1);
        }

        @Override
        public synchronized void write(byte[] data, int off, int len) throws IOException {
            if (closed) throw new IOException("USB ADB socket is closed");
            pending.write(data, off, len);
            drainCompleteFrames();
        }

        @Override
        public synchronized void flush() throws IOException {
            drainCompleteFrames();
        }

        private void drainCompleteFrames() throws IOException {
            byte[] bytes = pending.toByteArray();
            int offset = 0;
            while (offset < bytes.length) {
                if (expectedPayload < 0) {
                    if (bytes.length - offset < ADB_HEADER_SIZE) break;
                    byte[] header = new byte[ADB_HEADER_SIZE];
                    System.arraycopy(bytes, offset, header, 0, ADB_HEADER_SIZE);
                    offset += ADB_HEADER_SIZE;

                    ByteBuffer parsed = ByteBuffer.wrap(header).order(ByteOrder.LITTLE_ENDIAN);
                    int command = parsed.getInt(0);
                    int arg0 = parsed.getInt(4);
                    int dataLength = parsed.getInt(12);
                    if (dataLength < 0) {
                        throw new IOException("Invalid ADB header payload length: " + dataLength);
                    }
                    sendBulk(header, ADB_HEADER_SIZE);
                    if (command == CMD_AUTH && arg0 == AUTH_RSAPUBLICKEY && onRsaPromptSent != null) {
                        onRsaPromptSent.run();
                    }
                    expectedPayload = dataLength == 0 ? -1 : dataLength;
                } else {
                    if (bytes.length - offset < expectedPayload) break;
                    byte[] payload = new byte[expectedPayload];
                    System.arraycopy(bytes, offset, payload, 0, expectedPayload);
                    offset += expectedPayload;
                    sendBulk(payload, payload.length);
                    expectedPayload = -1;
                }
            }
            pending.reset();
            if (offset < bytes.length) {
                pending.write(bytes, offset, bytes.length - offset);
            }
        }

        private void sendBulk(byte[] data, int length) throws IOException {
            int written = bulk.write(data, length, WRITE_TIMEOUT_MS);
            if (written != length) {
                throw new IOException("USB bulk write incomplete: " + written + " / " + length);
            }
            int maxPacket = bulk.maxPacketSize();
            if (maxPacket > 0 && length > 0 && length % maxPacket == 0) {
                bulk.write(new byte[0], 0, WRITE_TIMEOUT_MS);
            }
        }
    }
}
