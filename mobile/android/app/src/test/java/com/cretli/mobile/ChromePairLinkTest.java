package com.cretli.mobile;

import org.junit.Test;
import static org.junit.Assert.*;

public class ChromePairLinkTest {
    @Test public void acceptsOnlyOpaquePairingTickets() {
        String ticket = "ab12".repeat(12);
        String link = "cretli://pair-chrome/" + ticket;
        assertEquals(ticket, ChromePairLink.parse(link));
        assertEquals(ticket, ChromePairLink.parse("CRETLI:PHONE:1:" + ticket));
        assertNull(ChromePairLink.parse(null));
        assertNull(ChromePairLink.parse(link + "?server=https://example.com"));
        assertNull(ChromePairLink.parse(link + "#fragment"));
        assertNull(ChromePairLink.parse(link.substring(1)));
        assertNull(ChromePairLink.parse("cretli://pair-chrome/short"));
    }
}
