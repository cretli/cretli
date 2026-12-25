package com.cretli.devicehelper;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertTrue;
import static org.junit.Assume.assumeTrue;

import org.junit.Before;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.TimeUnit;

/**
 * Runs the boot script on the host (real sh and flock) with fake root tools. The listening
 * socket is modelled apart from the properties: only a successful stop/start changes it.
 */
public class FirewallScriptTest {
    @Rule
    public final TemporaryFolder temp = new TemporaryFolder();

    private File dir;
    private File script;
    private File early;

    // One file per table and chain, one rule per line.
    private static final String FAKE_IPTABLES = "#!/bin/sh\n"
            + "me=$(basename $0); echo \"$me $*\" >> $STATE/log\n"
            + "[ -f $STATE/broken_$me ] && exit 1\n"
            + "shift; table=filter; [ \"$1\" = -t ] && { table=$2; shift 2; }\n"
            + "op=$1; chain=$2; shift 2; f=$STATE/$me.$table.$chain\n"
            + "[ -f $STATE/broken_$me.$table ] && exit 1\n"
            + "[ -f $STATE/hide_$me.$table ] && [ $op = -S ] && exit 1\n"
            + "case $op in\n"
            + "  -I) shift\n"
            + "      case \"$*\" in *ACCEPT) [ -f $STATE/slow_accept ] && { : > $STATE/inserting; sleep 1; } ;; esac\n"
            + "      { echo \"$*\"; cat $f 2>/dev/null; } > $f.new; mv $f.new $f ;;\n"
            + "  -C) grep -qxF -- \"$*\" $f 2>/dev/null ;;\n"
            + "  -D) grep -qxF -- \"$*\" $f 2>/dev/null || exit 1\n"
            + "      awk -v r=\"$*\" '!d && $0==r {d=1; next} {print}' $f > $f.new; mv $f.new $f ;;\n"
            + "  -S) [ ! -f $f ] || sed \"s/^/-A $chain /\" $f ;;\n"
            + "  *) exit 2 ;;\n"
            + "esac\n";

    private static final String LISTEN =
            "   0: 00000000:15B3 00000000:0000 0A 00000000:00000000 00:00000000 00000000";

    @Before
    public void setUp() throws Exception {
        assumeTrue(new File("/bin/sh").canExecute());
        dir = temp.getRoot();
        tool("iptables", FAKE_IPTABLES);
        tool("ip6tables", FAKE_IPTABLES);
        tool("getprop", "#!/bin/sh\n[ $1 = sys.boot_completed ] && { echo 1; exit; }\ncat $STATE/prop_$1 2>/dev/null\n");
        tool("setprop", "#!/bin/sh\necho \"setprop $*\" >> $STATE/log\n[ -f $STATE/stuck_$1 ] && exit 1\n"
                + "printf %s \"$2\" > $STATE/prop_$1\n");
        tool("resetprop", "#!/bin/sh\necho \"resetprop $*\" >> $STATE/log\nrm -f $STATE/prop_$3\n");
        tool("stop", "#!/bin/sh\necho stop >> $STATE/log\n[ -f $STATE/broken_stop ] && exit 1\n: > $STATE/net/tcp\n");
        tool("start", "#!/bin/sh\necho start >> $STATE/log\n"
                + "p=$(cat $STATE/prop_service.adb.tcp.port 2>/dev/null)\n"
                + "[ \"$p\" = 5555 ] && echo '" + LISTEN + "' > $STATE/net/tcp\nexit 0\n");
        tool("date", "#!/bin/sh\n[ \"$1\" = +%s ] && { cat $STATE/now; exit; }\nexec /bin/date \"$@\"\n");
        assertTrue(new File(dir, "net").mkdir());
        write("net/tcp", "");
        write("net/tcp6", "");
        write("now", "1000\n");
        script = new File(dir, "cretli-service.sh");
        Files.copy(new File("src/main/assets/cretli_adb.sh").toPath(), script.toPath());
        early = new File(dir, "post-fs-data.d/99-cretli-adb.sh");
        assertTrue(early.getParentFile().mkdir());
        Files.copy(script.toPath(), early.toPath());
    }

    private void tool(String name, String body) throws Exception {
        write(name, body);
        assertTrue(new File(dir, name).setExecutable(true));
    }

    private void write(String name, String body) throws Exception {
        Files.write(new File(dir, name).toPath(), body.getBytes(StandardCharsets.UTF_8));
    }

    private String read(String name) {
        try {
            File file = new File(dir, name);
            return file.exists() ? new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8) : "";
        } catch (java.io.IOException e) {
            throw new java.io.UncheckedIOException(e);
        }
    }

    private int run(String... args) throws Exception {
        return runScript(script, args);
    }

    private int runScript(File file, String... args) throws Exception {
        List<String> command = new ArrayList<>(List.of("/bin/sh", file.getPath()));
        command.addAll(List.of(args));
        ProcessBuilder builder = new ProcessBuilder(command).redirectErrorStream(true)
                .redirectOutput(ProcessBuilder.Redirect.appendTo(new File(dir, "out")));
        builder.environment().put("PATH", dir + ":" + System.getenv("PATH"));
        builder.environment().put("STATE", dir.getPath());
        builder.environment().put("CRETLI_SCRIPT", script.getPath());
        builder.environment().put("CRETLI_EARLY_SCRIPT", early.getPath());
        builder.environment().put("CRETLI_STATE_DIR", new File(dir, "state").getPath());
        builder.environment().put("CRETLI_PROC_NET", new File(dir, "net").getPath());
        builder.environment().put("CRETLI_ONCE", "1");
        Process process = builder.start();
        assertTrue(process.waitFor(40, TimeUnit.SECONDS));
        return process.exitValue();
    }

    private boolean listening() {
        return read("net/tcp").contains(":15B3");
    }

    private boolean blocked(String bin) {
        return read(bin + ".security.INPUT").contains("--dport 5555 --tcp-flags FIN,SYN,RST,ACK SYN -j DROP");
    }

    private boolean accepts() {
        return read("iptables.security.INPUT").contains("-j ACCEPT");
    }

    @Test
    public void bootBlocksBothFamiliesBeforeEnablingTcp() throws Exception {
        assertEquals(0, run());
        String log = read("log");
        int enable = log.indexOf("setprop service.adb.tcp.port 5555");
        assertTrue(log, enable > 0);
        assertTrue(log.indexOf("iptables -w -t security -I INPUT 1") < enable);
        assertTrue(log.lastIndexOf("ip6tables -w -t security -I INPUT 1") >= 0);
        assertTrue(log.indexOf("ip6tables -w -t security -I INPUT 1") < enable);
        assertTrue(listening() && blocked("iptables") && blocked("ip6tables"));
        // Nothing lives in the chains netd flushes.
        assertEquals("", read("iptables.filter.INPUT"));
    }

    @Test
    public void protectionNeedsNoProcessAndSurvivesNetdRewritingItsTables() throws Exception {
        run();
        assertEquals(0, run("open", "192.168.1.10"));
        // What netd does on restart; no watchdog is alive.
        write("iptables.filter.INPUT", "-j bw_INPUT\n");
        assertTrue(blocked("iptables") && blocked("ip6tables"));
        String accept = read("iptables.security.INPUT").split("\n")[0];
        assertTrue(accept, accept.startsWith("-s 192.168.1.10/32 ")
                && accept.contains("-m time --datestop 1970-01-01T00:17:40 "));
    }

    @Test
    public void lostRulesAreRestoredOrTcpIsStopped() throws Exception {
        run();
        write("iptables.security.INPUT", "");
        run();
        assertTrue(blocked("iptables") && listening());
        write("iptables.security.INPUT", "");
        write("broken_iptables", "");
        run();
        assertFalse(listening());
        assertEquals("-1", read("prop_service.adb.tcp.port"));
    }

    @Test
    public void aForeignRuleAheadOfTheBlockIsOvertaken() throws Exception {
        run();
        write("iptables.security.INPUT", "-p tcp -j ACCEPT\n" + read("iptables.security.INPUT"));
        run();
        assertTrue(read("iptables.security.INPUT").startsWith("! -i lo "));
    }

    private static final String PRIMARY = "ip6tables.mangle.PREROUTING";
    private static final String SECONDARY = "ip6tables.filter.INPUT";
    private static final String DROP6 = "-p tcp -m tcp --dport 5555 -m comment --comment cretli_v6 -j DROP\n";

    private void withoutSecurity6() throws Exception {
        write("broken_ip6tables.security", "");
        write("net/ip6_tables_names", "raw\nmangle\nfilter\n");
        write(SECONDARY, "-j bw_INPUT\n");
    }

    @Test
    public void fallbackSurvivesNetdAndIsRemovedOnlyAfterClosing() throws Exception {
        withoutSecurity6();
        assertEquals(0, runScript(early));
        assertEquals(0, run("prepare"));
        assertEquals(0, run());
        assertTrue(listening() && blocked("iptables"));
        String log = read("log");
        int enable = log.indexOf("setprop service.adb.tcp.port 5555");
        for (String check : List.of("mangle -C PREROUTING", "filter -C INPUT")) {
            int index = log.indexOf("ip6tables -w -t " + check);
            assertTrue(log, index >= 0 && index < enable);
        }
        assertEquals(0, run("open", "192.168.1.10"));
        assertTrue(accepts());
        assertEquals(DROP6 + "-j bw_INPUT\n", read(SECONDARY));
        write(SECONDARY, "-j fw_INPUT\n");
        write("ip6tables.raw.PREROUTING", "-j bw_raw_PREROUTING\n");
        write("ip6tables.mangle.INPUT", "-j wakeupctrl_mangle_INPUT\n");
        assertEquals(DROP6, read(PRIMARY));
        run();
        assertEquals(DROP6 + "-j fw_INPUT\n", read(SECONDARY));
        run("status");
        assertTrue(read("out").contains("firewall=ok"));
        write("broken_stop", "");
        assertEquals(5, run("disable"));
        assertEquals(DROP6, read(PRIMARY));
        assertTrue(new File(dir, "broken_stop").delete());
        assertEquals(0, run("disable"));
        assertEquals("", read(PRIMARY));
        assertEquals("-j fw_INPUT\n", read(SECONDARY));
    }

    private void loseFallbackRules() throws Exception {
        assertTrue(new File(dir, "state/ipv6-fallback").isFile());
        write(PRIMARY, "");
        write(SECONDARY, "");
        write("log", "");
    }

    private void assertBothDrops() {
        assertEquals(DROP6, read(PRIMARY));
        assertEquals(DROP6, read(SECONDARY));
    }

    @Test
    public void earlyBootRebuildsBothHooksDespitePersistentMarkerAndRomTcpPort() throws Exception {
        withoutSecurity6();
        assertEquals(0, run("prepare"));
        loseFallbackRules();
        write("prop_service.adb.tcp.port", "5555");
        assertEquals(0, runScript(early));
        assertBothDrops();
        assertFalse(read("log").contains("setprop "));
        assertFalse(read("log").contains("stop"));
        loseFallbackRules();
        assertEquals(0, run("prepare"));
        assertBothDrops();
        assertEquals("-1", read("prop_service.adb.tcp.port"));
    }

    @Test
    public void watchdogRepairsBothHooksBeforeFailedShutdown() throws Exception {
        withoutSecurity6();
        run();
        loseFallbackRules();
        write("stuck_service.adb.tcp.port", "");
        write("broken_stop", "");
        run();
        assertTrue(listening());
        assertBothDrops();
        String log = read("log");
        int shutdown = log.indexOf("setprop service.adb.tcp.port -1");
        for (String check : List.of("mangle -S PREROUTING", "filter -S INPUT")) {
            int verified = log.indexOf("ip6tables -w -t " + check);
            assertTrue(log, verified >= 0 && verified < shutdown);
        }
        assertTrue(log.contains("stop"));
    }

    @Test
    public void stuckPersistentPortCannotPreventRepairDuringPrepareOpenOrDisable() throws Exception {
        withoutSecurity6();
        run();
        write("prop_persist.adb.tcp.port", "5555");
        write("stuck_persist.adb.tcp.port", "");
        write("broken_stop", "");
        loseFallbackRules();
        assertEquals(4, run("prepare"));
        assertBothDrops();
        loseFallbackRules();
        assertEquals(4, run("open", "192.168.1.10"));
        assertBothDrops();
        loseFallbackRules();
        assertEquals(5, run("disable"));
        assertBothDrops();
        assertTrue(listening() && script.exists() && early.exists());
    }

    @Test
    public void oneBrokenHookDoesNotPreventTheOtherDrop() throws Exception {
        withoutSecurity6();
        write("broken_iptables", "");
        write("broken_ip6tables.mangle", "");
        assertEquals(4, run("prepare"));
        assertTrue(read(SECONDARY).startsWith(DROP6));
        assertFalse(listening());
    }

    @Test
    public void losingPrimaryOrItsPriorityRepairsAndStopsLiveTcp() throws Exception {
        withoutSecurity6();
        run();
        assertTrue(listening());
        write(PRIMARY, "-j ACCEPT\n" + DROP6);
        run("status");
        assertTrue(read("out").contains("firewall=missing"));
        run();
        assertFalse(listening());
        assertEquals("-1", read("prop_service.adb.tcp.port"));
        run();
        assertTrue(listening() && read(PRIMARY).startsWith(DROP6));
        write(PRIMARY, "");
        write(SECONDARY, "");
        assertEquals(4, run("open", "192.168.1.10"));
        assertFalse(listening() || accepts());
    }

    @Test
    public void brokenOrUnverifiableFallbackRefusesTcp() throws Exception {
        withoutSecurity6();
        for (String failure : List.of("broken_ip6tables.mangle", "broken_ip6tables.filter",
                "hide_ip6tables.mangle", "hide_ip6tables.filter")) {
            write(failure, "");
            assertEquals(4, run("prepare"));
            assertEquals(4, run("open", "192.168.1.10"));
            assertTrue(new File(dir, failure).delete());
        }
        assertFalse(read("log").contains("setprop service.adb.tcp.port 5555"));
        assertFalse(listening() || accepts());
    }

    @Test
    public void noDowngradeOnSecurityTableError() throws Exception {
        withoutSecurity6();
        write("net/ip6_tables_names", "security\nmangle\nfilter\n");
        assertEquals(4, run("prepare"));
        assertEquals("", read(PRIMARY));
    }

    @Test
    public void aKernelWithoutWorkingIp6tablesNeverGetsTcpAdb() throws Exception {
        write("broken_ip6tables", "");
        assertEquals(4, run("prepare"));
        run();
        assertEquals(4, run("open", "192.168.1.10"));
        assertFalse(read("log").contains("setprop service.adb.tcp.port 5555"));
        assertFalse(listening() || accepts());
    }

    @Test
    public void persistentPortIsRemovedOrNothingIsEnabled() throws Exception {
        write("prop_persist.adb.tcp.port", "5555");
        write("net/tcp", LISTEN + "\n");
        write("stuck_persist.adb.tcp.port", "");
        assertEquals(4, run("prepare"));
        assertTrue(read("out").contains("error=unprotected"));
        assertEquals(4, run("open", "192.168.1.10"));
        assertFalse(read("log").contains("setprop service.adb.tcp.port 5555"));
        assertFalse(accepts());
        assertTrue(new File(dir, "stuck_persist.adb.tcp.port").delete());
        assertEquals(0, run("prepare"));
        assertEquals("", read("prop_persist.adb.tcp.port"));
    }

    @Test
    public void earlyBootBlocksAndDropsThePersistentPortWithoutSetprop() throws Exception {
        write("prop_persist.adb.tcp.port", "5555");
        assertEquals(0, runScript(early));
        assertEquals("", read("prop_persist.adb.tcp.port"));
        assertTrue(blocked("iptables") && blocked("ip6tables"));
        assertFalse(("\n" + read("log")).contains("\nsetprop "));
    }

    @Test
    public void openFailsWhenNothingListens() throws Exception {
        write("broken_stop", "");
        assertNotEquals(0, run("open", "192.168.1.10"));
        assertFalse(accepts());
    }

    @Test
    public void openAcceptsOnlyTheGivenAddressAndExpiredRulesArePurged() throws Exception {
        assertEquals(0, run("open", "192.168.1.10"));
        assertTrue(accepts() && listening());
        assertFalse(read("ip6tables.security.INPUT").contains("ACCEPT"));
        write("now", "1059\n");
        run();
        assertTrue(accepts());
        write("now", "1060\n");
        run();
        assertFalse(accepts());
    }

    @Test
    public void openRejectsAnythingButOneAddress() throws Exception {
        for (String bad : new String[] {"", "1.2.3.4;reboot", "$(reboot)", "1.2.3.0/24", "1.2.3.4\n5.6.7.8"}) {
            assertEquals(bad, 2, run("open", bad));
        }
        assertEquals("", read("log"));
    }

    @Test
    public void disableClosesTheSocketThenRemovesRulesAndScripts() throws Exception {
        run("open", "192.168.1.10");
        write("log", "");
        assertEquals(0, run("disable"));
        String log = read("log");
        assertTrue(log.indexOf("stop") < log.indexOf("-D INPUT"));
        assertFalse(listening() || accepts() || blocked("iptables") || blocked("ip6tables"));
        assertFalse(script.exists() || early.exists());
    }

    @Test
    public void failingStopKeepsTheFirewallAndTheScripts() throws Exception {
        run();
        write("broken_stop", "");
        assertEquals(5, run("disable"));
        // The property says off, the socket says otherwise.
        assertEquals("-1", read("prop_service.adb.tcp.port"));
        assertTrue(listening() && blocked("iptables") && blocked("ip6tables"));
        assertTrue(script.exists() && early.exists());
        assertEquals(3, run("open", "192.168.1.10"));
        // The next boot must not enable TCP again, and retries closing it.
        assertTrue(new File(dir, "broken_stop").delete());
        write("log", "");
        run();
        assertFalse(listening());
        assertFalse(read("log").contains("setprop service.adb.tcp.port 5555"));
    }

    @Test
    public void mkshCloseOnExecKeepsLockOnlyForWatchdogTick() throws Exception {
        // Simulate mksh closing the original fd across exec, then use real flock.
        tool("flock", "#!/bin/sh\nexec 9>&-\nPATH=${PATH#*:}\nexec flock \"$@\"\n");
        tool("iptables", "#!/bin/sh\n"
                + "if flock -n \"$CRETLI_STATE_DIR/lock\" true; then touch \"$STATE/unlocked\"; fi\n"
                + FAKE_IPTABLES);
        assertEquals(0, run("prepare"));
        assertEquals(0, run());
        assertTrue(listening());
        assertFalse(new File(dir, "unlocked").exists());
        assertEquals(0, new ProcessBuilder("flock", "-n", new File(dir, "state/lock").getPath(),
                "true").start().waitFor());
    }

    @Test
    public void disableDuringAnOpenWaitsAndWins() throws Exception {
        run();
        write("slow_accept", "");
        int[] opened = {-1};
        Thread open = new Thread(() -> {
            try {
                opened[0] = run("open", "192.168.1.10");
            } catch (Exception e) {
                throw new AssertionError(e);
            }
        });
        open.start();
        for (int i = 0; i < 500 && !new File(dir, "inserting").exists(); i++) Thread.sleep(10);
        assertTrue(new File(dir, "inserting").exists());
        assertEquals(0, run("disable"));
        open.join(40_000);
        assertEquals(0, opened[0]);
        assertFalse(listening() || accepts() || script.exists());
    }

    /** A directory passes `-r` but fails to read, like a broken /proc table. */
    private void breakTable(String name) throws Exception {
        File table = new File(dir, name);
        assertTrue(table.delete() && table.mkdir());
    }

    @Test
    public void anUnreadableTableConfirmsNeitherOpenNorDisable() throws Exception {
        run();
        // The listener moved to tcp6, which cannot be read.
        write("net/tcp", "");
        breakTable("net/tcp6");
        assertEquals(7, run("open", "192.168.1.10"));
        assertTrue(read("out").contains("error=port_unknown"));
        assertFalse(accepts());
        run("status");
        assertTrue(read("out").contains("listening=unknown"));
        assertEquals(5, run("disable"));
        assertTrue(read("out").contains("error=tcp_still_on"));
        assertTrue(blocked("iptables") && blocked("ip6tables"));
        assertTrue(script.exists() && early.exists());
    }

    @Test
    public void aListenerOnlyInTcp6KeepsTheFirewall() throws Exception {
        run();
        write("net/tcp", "");
        // Survives the fake restart, which only rewrites the IPv4 table.
        write("net/tcp6", "   0: 00000000000000000000000000000000:15B3 "
                + "00000000000000000000000000000000:0000 0A 00000000:00000000\n");
        assertEquals(0, run("open", "192.168.1.10"));
        assertEquals(5, run("disable"));
        assertTrue(blocked("iptables") && blocked("ip6tables"));
        assertTrue(script.exists() && early.exists());
    }

    @Test
    public void aScriptCopyThatCannotBeRemovedIsReported() throws Exception {
        run();
        // `rm -f` cannot remove a directory, whoever runs the test.
        assertTrue(early.delete() && early.mkdir());
        assertEquals(5, run("disable"));
        assertTrue(read("out").contains("error=script_left"));
        assertFalse(listening());
        assertTrue(early.exists());
        // Still disabled: nothing may open or enable again.
        assertNotEquals(0, run("open", "192.168.1.10"));
        assertFalse(accepts() || listening());
    }
}
