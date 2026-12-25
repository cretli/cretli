package com.cretli.devicehelper;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.After;
import org.junit.Before;
import org.junit.Test;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

public class ListenerTest {
    private final List<String> opened = new ArrayList<>();
    private Listener listener;

    @Before
    public void setUp() throws Exception {
        OpenRequestHandler handler = new OpenRequestHandler(() -> null, address -> {
            opened.add(address);
            return "OK";
        }, System::currentTimeMillis);
        listener = new Listener(handler, 0, 500);
    }

    @After
    public void tearDown() {
        listener.close();
    }

    private static BufferedReader reader(Socket socket) throws IOException {
        socket.setSoTimeout(5000);
        return new BufferedReader(new InputStreamReader(socket.getInputStream(), StandardCharsets.US_ASCII));
    }

    private static void send(Socket socket, String text) throws IOException {
        socket.getOutputStream().write(text.getBytes(StandardCharsets.US_ASCII));
    }

    @Test
    public void sendsAChallengeAndOneReply() throws Exception {
        try (Socket socket = new Socket("127.0.0.1", listener.port())) {
            BufferedReader in = reader(socket);
            assertTrue(in.readLine().matches("DH1 CHALLENGE [A-Za-z0-9_-]{43} 30"));
            send(socket, "junk\n");
            assertEquals("DH1 ERR bad_request", in.readLine());
            assertNull(in.readLine());
        }
        assertTrue(opened.isEmpty());
    }

    @Test
    public void rejectsOversizedLines() throws Exception {
        try (Socket socket = new Socket("127.0.0.1", listener.port())) {
            BufferedReader in = reader(socket);
            in.readLine();
            send(socket, "x".repeat(Protocol.MAX_LINE_BYTES + 1));
            assertEquals("DH1 ERR too_large", in.readLine());
        }
    }

    @Test
    public void allowsOneConnectionPerPeerAndDropsSlowOnes() throws Exception {
        try (Socket first = new Socket("127.0.0.1", listener.port())) {
            BufferedReader in = reader(first);
            in.readLine();
            try (Socket second = new Socket("127.0.0.1", listener.port())) {
                assertNull(reader(second).readLine());
            }
            // No request line within the deadline: the server hangs up.
            assertNull(in.readLine());
        }
    }
}
