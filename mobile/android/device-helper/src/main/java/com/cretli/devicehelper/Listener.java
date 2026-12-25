package com.cretli.devicehelper;

import java.io.Closeable;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.HashSet;
import java.util.Set;

/** One challenge, one request line, one reply per connection, with bounded size, time and count. */
final class Listener implements Closeable {
    static final int MAX_CONNECTIONS = 4;
    static final int READ_DEADLINE_MS = 10_000;

    private final OpenRequestHandler handler;
    private final int readDeadlineMs;
    private final ServerSocket server;
    /** Peers being served: at most one connection per address, MAX_CONNECTIONS in total. */
    private final Set<String> active = new HashSet<>();

    Listener(OpenRequestHandler handler, int port) throws IOException {
        this(handler, port, READ_DEADLINE_MS);
    }

    Listener(OpenRequestHandler handler, int port, int readDeadlineMs) throws IOException {
        this.handler = handler;
        this.readDeadlineMs = readDeadlineMs;
        server = new ServerSocket();
        server.setReuseAddress(true);
        server.bind(new InetSocketAddress(port));
        new Thread(this::acceptLoop, "device-helper-accept").start();
    }

    int port() {
        return server.getLocalPort();
    }

    boolean isOpen() {
        return !server.isClosed();
    }

    private void acceptLoop() {
        while (!server.isClosed()) {
            Socket socket;
            try {
                socket = server.accept();
            } catch (IOException e) {
                if (server.isClosed()) return;
                continue;
            }
            String source = socket.getInetAddress().getHostAddress();
            boolean admitted;
            synchronized (active) {
                admitted = active.size() < MAX_CONNECTIONS && active.add(source);
            }
            if (!admitted) {
                closeQuietly(socket);
                continue;
            }
            new Thread(() -> serve(socket, source), "device-helper-client").start();
        }
    }

    private void serve(Socket socket, String source) {
        try (Socket s = socket) {
            OpenRequestHandler.Challenge challenge = handler.newChallenge();
            OutputStream out = s.getOutputStream();
            write(out, OpenRequestHandler.greeting(challenge));
            String line = readLine(s);
            if (line == null) {
                write(out, OpenRequestHandler.error("too_large"));
                return;
            }
            write(out, handler.handle(challenge, line, source));
        } catch (IOException | RuntimeException e) {
            // Dropped, slow or broken peers get nothing; the port stays closed.
        } finally {
            synchronized (active) {
                active.remove(source);
            }
        }
    }

    /** @return the line without its terminator, or null when it exceeds the size limit. */
    private String readLine(Socket socket) throws IOException {
        long deadline = System.nanoTime() + readDeadlineMs * 1_000_000L;
        InputStream in = socket.getInputStream();
        byte[] buffer = new byte[Protocol.MAX_LINE_BYTES];
        int length = 0;
        while (true) {
            long left = (deadline - System.nanoTime()) / 1_000_000L;
            if (left <= 0) throw new IOException("deadline");
            socket.setSoTimeout((int) left);
            int next = in.read();
            if (next < 0) throw new IOException("closed");
            if (next == '\n') return new String(buffer, 0, length, StandardCharsets.US_ASCII);
            if (length == buffer.length) return null;
            buffer[length++] = (byte) next;
        }
    }

    private static void write(OutputStream out, String line) throws IOException {
        out.write((line + "\n").getBytes(StandardCharsets.US_ASCII));
        out.flush();
    }

    private static void closeQuietly(Closeable closeable) {
        try {
            closeable.close();
        } catch (IOException ignored) {
            // Nothing to recover.
        }
    }

    @Override
    public void close() {
        closeQuietly(server);
    }
}
