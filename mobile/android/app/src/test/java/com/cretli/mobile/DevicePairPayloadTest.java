package com.cretli.mobile;

import static org.junit.Assert.*;

import org.junit.Test;

public class DevicePairPayloadTest {
    private static final String FP = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    private static final String CODE = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNO_-";

    private static String payload(String origin, String fp, String code) {
        return "CRETLI:PAIR:1:" + origin + "|" + fp + "|" + code;
    }

    @Test
    public void acceptsCanonicalPayload() {
        DevicePairPayload parsed = DevicePairPayload.parse(payload("https://pc.lan:3011", FP, CODE));
        assertNotNull(parsed);
        assertEquals("https://pc.lan:3011", parsed.origin);
        assertEquals(FP, parsed.caFingerprint);
        assertEquals(CODE, parsed.code());
        assertNotNull(DevicePairPayload.parse(payload("https://pc", FP, CODE)));
    }

    @Test
    public void wipeDropsCode() {
        DevicePairPayload parsed = DevicePairPayload.parse(payload("https://pc", FP, CODE));
        parsed.wipe();
        assertNull(parsed.code());
        assertTrue(parsed.wiped());
    }

    @Test
    public void rejectsBadOrigins() {
        String[] origins = {
            "http://pc", "https://pc/", "https://pc/path", "https://pc?x=1", "https://pc#f",
            "https://user:pw@pc", "https://pc:443", "https://pc:0", "https://pc:70000", "https://PC", "ftp://pc", "pc", "",
        };
        for (String origin : origins) assertNull(origin, DevicePairPayload.parse(payload(origin, FP, CODE)));
    }

    @Test
    public void rejectsOtherPrefixOrVersion() {
        assertNull(DevicePairPayload.parse("CRETLI:PAIR:2:https://pc|" + FP + "|" + CODE));
        assertNull(DevicePairPayload.parse("CRETLI:LOGIN:1:https://pc|" + FP + "|" + CODE));
        assertNull(DevicePairPayload.parse("cretli:pair:1:https://pc|" + FP + "|" + CODE));
        assertNull(DevicePairPayload.parse(" " + payload("https://pc", FP, CODE)));
        assertNull(DevicePairPayload.parse(null));
    }

    @Test
    public void rejectsBadHexOrCode() {
        assertNull(DevicePairPayload.parse(payload("https://pc", FP.toUpperCase(), CODE)));
        assertNull(DevicePairPayload.parse(payload("https://pc", FP.substring(1), CODE)));
        assertNull(DevicePairPayload.parse(payload("https://pc", FP.replace('0', 'g'), CODE)));
        assertNull(DevicePairPayload.parse(payload("https://pc", FP, CODE.substring(1))));
        assertNull(DevicePairPayload.parse(payload("https://pc", FP, CODE + "A")));
        assertNull(DevicePairPayload.parse(payload("https://pc", FP, CODE.substring(1) + "=")));
        assertNull(DevicePairPayload.parse(payload("https://pc", FP, CODE) + "|extra"));
        assertNull(DevicePairPayload.parse(payload("https://pc", FP, CODE) + "\n"));
        assertNull(DevicePairPayload.parse("CRETLI:PAIR:1:https://pc|" + FP));
    }
}
