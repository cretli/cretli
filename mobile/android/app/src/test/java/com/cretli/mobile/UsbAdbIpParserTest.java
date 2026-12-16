package com.cretli.mobile;

import static org.junit.Assert.*;

import org.junit.Test;

public class UsbAdbIpParserTest {
    @Test
    public void extractsWlanIpFromIpRoute() {
        String output = "10.0.0.0/24 dev rmnet0 proto kernel scope link src 10.0.0.5\n"
                + "192.168.1.0/24 dev wlan0 proto kernel scope link src 192.168.1.42\n";
        assertEquals("192.168.1.42", UsbAdbIpParser.parseIpRoute(output));
    }

    @Test
    public void extractsIpFromIpAddrAndDhcpProp() {
        String addr = "22: wlan0: <BROADCAST,MULTICAST,UP,LOWER_UP>\n"
                + "    inet 172.16.50.77/24 brd 172.16.50.255 scope global wlan0\n";
        assertEquals("172.16.50.77", UsbAdbIpParser.parseIpAddr(addr));
        assertEquals("10.12.34.56", UsbAdbIpParser.parseDhcpProp("10.12.34.56\n"));
        assertEquals("", UsbAdbIpParser.parseDhcpProp("100.88.1.2"));
    }

    @Test
    public void rejectsCgnatAndPrefersWlanRoute() {
        assertFalse(UsbAdbIpParser.isPrivateIpv4("100.88.1.2"));
        String output = "100.64.0.0/10 dev tun0 src 100.88.1.2\n192.168.1.0/24 dev wlan0 src 192.168.1.42\n";
        assertEquals("192.168.1.42", UsbAdbIpParser.parseIpRoute(output));
    }

    @Test
    public void rejectsLoopbackLinkLocalAndPublicIps() {
        assertFalse(UsbAdbIpParser.isPrivateIpv4("127.0.0.1"));
        assertFalse(UsbAdbIpParser.isPrivateIpv4("169.254.1.2"));
        assertFalse(UsbAdbIpParser.isPrivateIpv4("8.8.8.8"));
        assertFalse(UsbAdbIpParser.isPrivateIpv4(""));
        assertEquals("", UsbAdbIpParser.parseIpRoute("default via 1.2.3.4 dev rmnet0 src 8.8.4.4\n"));
    }
}
