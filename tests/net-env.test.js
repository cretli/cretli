import './helpers/isolated-data-dir.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { createNetEnvService, createCachedProcOwners, execute, resolveProcOwners } from '../lib/net-env/index.js';
import { parseSs, parsePortproxy, parseWslConfig, parseNetworkingMode, parseExcludedPortRanges, findExcludedRange, parseNetworkProfiles } from '../lib/net-env/parsers.js';

const ss = `LISTEN 0 511 0.0.0.0:3011 0.0.0.0:* users:(("node",pid=42,fd=10))
LISTEN 0 128 127.0.0.1:9222 0.0.0.0:*
LISTEN 0 128 [::1]:8080 [::]:*`;
const rules = `Listen on ipv4:             Connect to ipv4:
Address         Port        Address         Port
--------------- ----------  --------------- ----------
0.0.0.0         9222        192.0.2.2       9222
198.51.100.2    9000        192.0.2.1       9000
198.51.100.2    8081        192.0.2.2       8081`;
const config = '[wsl2]\nnetworkingMode=mirrored\nlocalhostForwarding=false\nfirewall=true\n[other]\nfirewall=false';
function service(overrides = {}) {
  const calls = [];
  const values = { ss, wslinfo: 'nat\r\n', hostname: '192.0.2.2\n', 'powershell.exe': '7.0', 'netsh.exe': rules,
    'cmd.exe': 'C:\\Users\\example\r\n', wslpath: '/mnt/c/Users/example/.wslconfig\n' };
  const instance = createNetEnvService({ platform: 'linux', release: '6.6-microsoft-standard-WSL2', procOwners: async () => {},
    executor: async (file, args, options) => { calls.push({ file, args, options }); return values[file]; },
    read: async () => config, ...overrides });
  return { ...instance, calls };
}

test('fixture parsers handle ss, localized netsh headers, wslinfo and wslconfig', () => {
  assert.deepEqual(parseSs(ss), [
    { address: '0.0.0.0', port: 3011, pid: 42, command: 'node' },
    { address: '127.0.0.1', port: 9222, pid: null, command: null },
    { address: '::1', port: 8080, pid: null, command: null },
  ]);
  assert.equal(parsePortproxy(rules).length, 3);
  assert.equal(parsePortproxy('invalid 123 nope 456\n192.0.2.1 99999 192.0.2.2 80').length, 0);
  assert.deepEqual(parseWslConfig(config), { networkingMode: 'mirrored', localhostForwarding: false, firewall: true });
  assert.equal(parseNetworkingMode('mirrored\r\n'), 'mirrored');
  assert.equal(parseNetworkingMode('unknown'), null);
});

test('NAT fixture covers every issue class and safe, actionable metadata', async () => {
  const svc = service();
  const report = await svc.getReport();
  assert.equal(report.partial, false);
  assert.deepEqual(new Set(report.issues.map((i) => i.code)), new Set([
    'loopback-only', 'unsafe-debug-proxy', 'stale-wsl-address', 'dead-proxy', 'missing-proxy', 'recommend-mirrored',
    // The fixture's .wslconfig asks for mirrored while wslinfo reports nat.
    'networking-mode-fallback',
  ]));
  assert.equal(report.issues.find((i) => i.code === 'networking-mode-fallback').level, 'warning');
  for (const issue of report.issues) {
    assert.ok(['info', 'warning', 'error'].includes(issue.level));
    assert.ok(issue.description && issue.command);
    assert.equal(typeof issue.needsAdmin, 'boolean');
    assert.equal(typeof issue.needsWslRestart, 'boolean');
  }
  const recommendation = report.issues.find((i) => i.code === 'recommend-mirrored');
  assert.match(recommendation.description, /Docker/);
  assert.match(recommendation.command, /Set-NetFirewallHyperVVMSetting/);
  assert.match(recommendation.command, /New-NetFirewallHyperVRule/);
  // The network category query is the one slow call: it has its own, longer bound.
  assert.ok(svc.calls.every((c) => c.options.timeout === (c.file === 'powershell.exe' ? 8000 : 1500)));
  assert.deepEqual(svc.calls.find((c) => c.file === 'wslpath').args, ['-u', 'C:\\Users\\example\\.wslconfig']);
});

test('mirrored mode avoids NAT forwarding and restart recommendations', async () => {
  const svc = service({ executor: async (file) => ({ ss, wslinfo: 'mirrored', hostname: '192.0.2.2', 'powershell.exe': '7', 'netsh.exe': '', 'cmd.exe': '%USERPROFILE%' }[file]) });
  const r = await svc.getReport();
  assert.equal(r.networkingMode, 'mirrored');
  assert.ok(!r.issues.some((i) => ['missing-proxy', 'recommend-mirrored'].includes(i.code)));
});

test('mirrored mode flags NAT-era portproxy rules; the one on a WSL listener port is an error', async () => {
  const leftovers = `Listen on ipv4:             Connect to ipv4:
Address         Port        Address         Port
--------------- ----------  --------------- ----------
0.0.0.0         3011        172.16.133.244 3011
0.0.0.0         8080        172.16.133.244 8080
172.16.128.1   9223        127.0.0.1       9223`;
  const svc = service({ executor: async (file) => ({ ss, wslinfo: 'mirrored', hostname: '172.16.10.33', 'powershell.exe': '7', 'netsh.exe': leftovers,
    'cmd.exe': 'C:\\Users\\example\r\n', wslpath: '/mnt/c/Users/example/.wslconfig\n' }[file]) });
  const r = await svc.getReport();
  const conflict = r.issues.filter((i) => i.code === 'mirrored-proxy-conflict');
  assert.equal(conflict.length, 1);
  assert.equal(conflict[0].level, 'error');
  assert.match(conflict[0].description, /Port 3011/);
  assert.equal(conflict[0].command, 'netsh interface portproxy delete v4tov4 listenaddress=0.0.0.0 listenport=3011');
  const stale = r.issues.filter((i) => i.code === 'stale-nat-proxy');
  assert.deepEqual(stale.map((i) => i.level), ['warning']);
  assert.match(stale[0].description, /Port 8080/);
  // A loopback-target rule (for example a Windows-side debugger relay) is not a NAT leftover.
  assert.ok(!r.issues.some((i) => /Port 9223/.test(i.description) && ['stale-nat-proxy', 'mirrored-proxy-conflict', 'dead-proxy'].includes(i.code)));
  assert.ok(!r.issues.some((i) => i.code === 'networking-mode-fallback'));
});

test('networkingMode none (failed mirrored setup) is an error that asks for a WSL restart', async () => {
  const svc = service({ executor: async (file) => ({ ss, wslinfo: 'none', hostname: '172.17.0.1', 'powershell.exe': '7', 'netsh.exe': '',
    'cmd.exe': 'C:\\Users\\example\r\n', wslpath: '/mnt/c/Users/example/.wslconfig\n' }[file]) });
  const r = await svc.getReport();
  assert.equal(r.networkingMode, 'none');
  const issue = r.issues.find((i) => i.code === 'networking-mode-fallback');
  assert.equal(issue.level, 'error');
  assert.equal(issue.needsWslRestart, true);
  assert.match(issue.description, /although \.wslconfig asks for mirrored/);
  assert.match(issue.command, /ProviderName -eq 'WSL'/);
});

test('missing interop yields partial report, without false missing-rule warnings', async () => {
  const svc = service({ checkBinfmtInterop: async () => true, executor: async (file) => {
    if (file === 'netsh.exe') throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    return { ss, wslinfo: 'nat', hostname: '192.0.2.2' }[file];
  } });
  const report = await svc.getReport();
  assert.ok(report.partial);
  assert.equal(report.availability.interop, false);
  assert.ok(report.reasons.some((r) => r.source === 'interop' && r.code === 'ENOENT'));
  assert.ok(!report.issues.some((i) => i.code === 'missing-proxy'));
  assert.ok(!report.issues.some((i) => i.code === 'wsl-interop-broken'));
});

test('broken WSL binfmt_misc interop emits wsl-interop-broken with persistent repair command, unlike a timeout', async () => {
  const peFallback = service({ executor: async (file) => {
    if (file === 'netsh.exe') throw Object.assign(new Error('exec failed'), { code: 2, stderr: '/mnt/c/Windows/System32/netsh.exe: 1: MZ: not found\n' });
    return { ss, wslinfo: 'nat', hostname: '192.0.2.2' }[file];
  } });
  const r1 = await peFallback.getReport();
  assert.ok(r1.reasons.some((r) => r.source === 'interop' && r.code === 'WSL_INTEROP_BROKEN'));
  const issue1 = r1.issues.find((i) => i.code === 'wsl-interop-broken');
  assert.ok(issue1);
  assert.equal(issue1.level, 'error');
  assert.match(issue1.command, /\/proc\/sys\/fs\/binfmt_misc\/register/);
  assert.match(issue1.command, /\/etc\/binfmt\.d\/WSLInterop\.conf/);

  const missingBinfmt = service({ checkBinfmtInterop: async () => false, executor: async (file) => {
    if (file === 'netsh.exe') throw Object.assign(new Error('failed'), { code: 1 });
    return { ss, wslinfo: 'nat', hostname: '192.0.2.2' }[file];
  } });
  const r2 = await missingBinfmt.getReport();
  assert.ok(r2.issues.some((i) => i.code === 'wsl-interop-broken'));

  const timedOut = service({ timeout: 25, checkBinfmtInterop: async () => false, executor: async (file) => file === 'netsh.exe' ? new Promise(() => {}) : ({ ss, wslinfo: 'nat', hostname: '192.0.2.2' }[file]) });
  const r3 = await timedOut.getReport();
  assert.ok(r3.reasons.some((r) => r.source === 'interop' && r.code === 'ETIMEDOUT'));
  assert.ok(!r3.issues.some((i) => i.code === 'wsl-interop-broken'));
});

test('checkWslBinfmtInterop classifies enabled, missing, disabled and unavailable binfmt_misc', async () => {
  const { checkWslBinfmtInterop } = await import('../lib/net-env/index.js');
  const fakeFs = (files) => ({ readFile: async (p) => { if (p in files) return files[p]; throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); } });
  assert.equal(await checkWslBinfmtInterop(fakeFs({})), null);
  assert.equal(await checkWslBinfmtInterop(fakeFs({ '/proc/sys/fs/binfmt_misc/status': 'disabled\n' })), false);
  assert.equal(await checkWslBinfmtInterop(fakeFs({ '/proc/sys/fs/binfmt_misc/status': 'enabled\n' })), false);
  assert.equal(await checkWslBinfmtInterop(fakeFs({ '/proc/sys/fs/binfmt_misc/status': 'enabled\n', '/proc/sys/fs/binfmt_misc/WSLInterop': 'disabled\n' })), false);
  assert.equal(await checkWslBinfmtInterop(fakeFs({ '/proc/sys/fs/binfmt_misc/status': 'enabled\n', '/proc/sys/fs/binfmt_misc/WSLInterop': 'enabled\ninterpreter /init\n' })), true);
  assert.equal(await checkWslBinfmtInterop(fakeFs({ '/proc/sys/fs/binfmt_misc/status': 'enabled\n', '/proc/sys/fs/binfmt_misc/WSLInterop-late': 'enabled\ninterpreter /init\n' })), true);
});

test('hung injected interop call is bounded by timeout', async () => {
  const start = Date.now();
  const report = await service({ timeout: 25, executor: async (file) => file === 'netsh.exe' ? new Promise(() => {}) : ({ ss, wslinfo: 'nat', hostname: '192.0.2.2' }[file]) }).getReport();
  assert.ok(Date.now() - start < 1000);
  assert.ok(report.reasons.some((r) => r.code === 'ETIMEDOUT'));
});

test('real executor terminates a hanging process', async () => {
  await assert.rejects(execute(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { timeout: 30 }), (error) => error.killed === true);
});

test('native Linux does not invoke Windows commands', async () => {
  const svc = service({ release: '6.6-generic' });
  const report = await svc.getReport();
  assert.equal(report.platform, 'linux');
  assert.equal(report.partial, false);
  assert.deepEqual(svc.calls.map((c) => c.file), ['ss']);
  assert.equal(report.networkingMode, null);
});

test('Windows and macOS are recognized with explicit unsupported listener reason', async () => {
  for (const [platform, expected] of [['win32', 'windows'], ['darwin', 'macos']]) {
    const svc = service({ platform });
    const r = await svc.getReport();
    assert.equal(r.platform, expected);
    assert.equal(r.partial, true);
    assert.equal(r.reasons[0].code, 'UNSUPPORTED');
    assert.equal(svc.calls.length, 0);
  }
});

test('failed ss and missing config are explicit, without false dead-proxy findings', async () => {
  const report = await service({ executor: async (file) => {
    if (file === 'ss') throw Object.assign(new Error(), { code: 'ENOENT' });
    return { wslinfo: 'nat', hostname: '192.0.2.2', 'powershell.exe': '7', 'netsh.exe': rules, 'cmd.exe': 'C:\\Users\\example', wslpath: '/config' }[file];
  }, read: async () => { throw Object.assign(new Error(), { code: 'ENOENT' }); } }).getReport();
  assert.equal(report.partial, true);
  assert.equal(report.wslConfig, null);
  assert.ok(!report.issues.some((i) => i.code === 'dead-proxy'));
});

test('TTL, forced refresh and concurrent requests', async () => {
  let time = 0;
  const svc = service({ now: () => time, ttl: 100 });
  const [a, b] = await Promise.all([svc.getReport(), svc.getReport()]);
  assert.equal(a, b);
  const calls = svc.calls.length;
  assert.equal(await svc.getReport(), a);
  assert.equal(svc.calls.length, calls);
  assert.notEqual(await svc.getReport({ refresh: true }), a);
  time = 101;
  const before = svc.calls.length;
  await svc.getReport();
  assert.ok(svc.calls.length > before);
});

test('/proc fallback resolves exact socket owner and tolerates inaccessible processes', async () => {
  const listeners = parseSs('LISTEN 0 1 127.0.0.1:9222 *:*');
  await resolveProcOwners(listeners, {
    readFile: async (p) => p.endsWith('/comm') ? 'chrome\n' : p.endsWith('tcp6') ? 'header\n' : 'header\n0: 0100007F:2406 00000000:0000 0A 0:0 0:0 0 0 0 123\n',
    readdir: async (p) => p === '/proc' ? ['42', '43', 'self'] : p.includes('43') ? Promise.reject(new Error()) : ['1'],
    readlink: async () => 'socket:[123]',
  });
  assert.equal(listeners[0].pid, 42);
  assert.equal(listeners[0].command, 'chrome');
});

test('debug forwarding is unsafe even when its public port is different', async () => {
  const report = await service({ executor: async (file) => ({ ss, wslinfo: 'nat', hostname: '192.0.2.2', 'powershell.exe': '7',
    'netsh.exe': '0.0.0.0 8088 192.0.2.2 9222', 'cmd.exe': '%USERPROFILE%' }[file]) }).getReport();
  assert.ok(report.issues.some((i) => i.code === 'unsafe-debug-proxy'));
});

test('/proc fallback resolves IPv6 loopback ownership', async () => {
  const listeners = parseSs('LISTEN 0 1 [::1]:9222 [::]:*');
  const hex = os.endianness() === 'LE' ? '00000000000000000000000001000000' : '00000000000000000000000000000001';
  await resolveProcOwners(listeners, {
    readFile: async (p) => p.endsWith('/comm') ? 'chrome\n' : p.endsWith('tcp6') ? `header\n0: ${hex}:2406 0:0 0A 0:0 0:0 0 0 0 123\n` : 'header\n',
    readdir: async (p) => p === '/proc' ? ['42'] : ['1'], readlink: async () => 'socket:[123]',
  });
  assert.equal(listeners[0].pid, 42);
});

test('loopback-only Windows forwarding does not count as LAN exposure', async () => {
  const report = await service({ executor: async (file) => ({ ss, wslinfo: 'nat', hostname: '192.0.2.2', 'powershell.exe': '7',
    'netsh.exe': '127.0.0.1 3011 192.0.2.2 3011', 'cmd.exe': '%USERPROFILE%' }[file]) }).getReport();
  assert.ok(report.issues.some((i) => i.code === 'missing-proxy'));
});

test('an ownerless listener walks /proc once, not on every snapshot', async () => {
  let walks = 0;
  let at = 1000;
  const owners = createCachedProcOwners(async () => { walks += 1; }, { ttl: 500, now: () => at });
  const listeners = () => [{ address: '127.0.0.53', port: 53, pid: null }];
  await owners(listeners());
  await owners(listeners());
  assert.equal(walks, 1);
  at += 501;
  await owners(listeners());
  assert.equal(walks, 2);
});

test('a resolved owner is never remembered as unowned', async () => {
  let calls = 0;
  const owners = createCachedProcOwners(async (list) => { calls += 1; for (const l of list) l.pid = 7; });
  await owners([{ address: '0.0.0.0', port: 3000, pid: null }]);
  await owners([{ address: '0.0.0.0', port: 3000, pid: null }]);
  assert.equal(calls, 2);
});

test('stale reads answer from the last report and renew it in the background', async () => {
  let at = 0;
  let runs = 0;
  const svc = service({ now: () => at, ttl: 100, platform: 'darwin', executor: async () => '', procOwners: async () => {} });
  const count = { getReport: async (o) => { runs += 1; return svc.getReport(o); } };
  const first = await count.getReport();
  at = 200;
  assert.equal(await count.getReport({ stale: true }), first);
  await new Promise((r) => setTimeout(r, 5));
  assert.notEqual(await count.getReport({ stale: true }), first);
  assert.equal(svc.peek() === null, false);
  assert.equal(runs, 3);
});

test('/proc owner walk yields during large scans and preserves last matching owner', async () => {
  const listeners = parseSs('LISTEN 0 1 127.0.0.1:9222 *:*');
  const visited = [];
  let yielded = false;
  setImmediate(() => { yielded = true; });
  await resolveProcOwners(listeners, {
    readFile: async (p) => p.endsWith('/comm') ? 'chrome\n' : p.endsWith('tcp6') ? 'header\n' : 'header\n0: 0100007F:2406 00000000:0000 0A 0:0 0:0 0 0 0 123\n',
    readdir: async (p) => p === '/proc' ? ['41', '42'] : p.includes('/41/') ? Array.from({ length: 128 }, (_, i) => String(i)) : ['1'],
    readlink: async (p) => { visited.push(p); return p.includes('/42/') ? 'socket:[123]' : 'socket:[1]'; },
  });
  assert.equal(listeners[0].pid, 42);
  assert.equal(visited.length, 129);
  assert.equal(yielded, true);
});

test('parseExcludedPortRanges reads netsh excludedportrange output, including administered rows', () => {
  const text = [
    'Protocol tcp Port Exclusion Ranges', '', 'Start Port    End Port      ', '----------    --------      ',
    '      5357        5357      ', '      9844        9943      ', '     50000       50059     *', '', '* - Administered port exclusions.', '',
  ].join('\r\n');
  const ranges = parseExcludedPortRanges(text);
  assert.deepEqual(ranges, [
    { start: 5357, end: 5357, administered: false },
    { start: 9844, end: 9943, administered: false },
    { start: 50000, end: 50059, administered: true },
  ]);
  assert.deepEqual(findExcludedRange(9876, ranges), { start: 9844, end: 9943, administered: false });
  assert.equal(findExcludedRange(3999, ranges), null);
  assert.deepEqual(parseExcludedPortRanges('garbage\n70000 70010\n10 5'), []);
});

test('WSL report: excluded port ranges come from netsh, and a failing call leaves the list empty (fail-open)', async () => {
  const excluded = 'Start Port    End Port\n----------    --------\n      9844        9943\n';
  const ok = service({ executor: async (file, args) => {
    if (file === 'netsh.exe') return args.includes('excludedportrange') ? excluded : rules;
    return { ss, wslinfo: 'nat', hostname: '192.0.2.2' }[file];
  } });
  const report = await ok.getReport();
  assert.equal(report.availability.excludedPorts, true);
  assert.deepEqual(report.excludedPorts, [{ start: 9844, end: 9943, administered: false }]);

  const failing = service({ executor: async (file, args) => {
    if (file === 'netsh.exe' && args.includes('excludedportrange')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return { ss, wslinfo: 'nat', hostname: '192.0.2.2', 'netsh.exe': rules }[file];
  } });
  const partial = await failing.getReport();
  assert.equal(partial.availability.excludedPorts, false);
  assert.deepEqual(partial.excludedPorts, []);
  assert.ok(partial.reasons.some((r) => r.source === 'excludedPorts'));
});

test('parseNetworkProfiles keeps IPv4 rows with a known category', () => {
  assert.deepEqual(parseNetworkProfiles('192.0.2.10|Public|Ethernet 3\r\n10.5.0.2|Private|VPN|x\r\n::1|Public|lo\r\n192.0.2.11|Odd|Wi-Fi\r\n'), [
    { address: '192.0.2.10', category: 'Public', interfaceAlias: 'Ethernet 3' },
    { address: '10.5.0.2', category: 'Private', interfaceAlias: 'VPN|x' },
  ]);
});

const profileRows = "192.0.2.10|Public|Wi-Fi 'home'\n198.51.100.7|Private|Ethernet";
const profileExecutor = async (file) => ({ ss, wslinfo: 'nat', hostname: '192.0.2.2',
  'powershell.exe': profileRows, 'netsh.exe': rules, 'cmd.exe': '%USERPROFILE%' }[file]);

test('a Public Windows network on the LAN host is a warning with a quoted Private command', async () => {
  const report = await service({ getHost: () => '192.0.2.10', executor: profileExecutor }).getReport();
  assert.deepEqual(report.lanProfile, { category: 'Public', interfaceAlias: "Wi-Fi 'home'" });
  const issue = report.issues.find((i) => i.code === 'lan-profile-public');
  assert.equal(issue.level, 'warning');
  assert.equal(issue.command, "Set-NetConnectionProfile -InterfaceAlias 'Wi-Fi ''home''' -NetworkCategory Private");
  const privateHost = await service({ getHost: () => '198.51.100.7', executor: profileExecutor }).getReport();
  assert.equal(privateHost.lanProfile.category, 'Private');
  assert.ok(!privateHost.issues.some((i) => i.code === 'lan-profile-public'));
});

test('network categories are cached and a failed query marks the report partial without an issue', async () => {
  let t = 0;
  let queries = 0;
  const svc = service({ getHost: () => '192.0.2.10', now: () => t, ttl: 1, profileTtl: 1000, executor: async (file) => {
    if (file === 'powershell.exe') { queries += 1; throw Object.assign(new Error('slow'), { code: 'ETIMEDOUT' }); }
    return { ss, wslinfo: 'nat', hostname: '192.0.2.2', 'netsh.exe': rules, 'cmd.exe': '%USERPROFILE%' }[file];
  } });
  const first = await svc.getReport();
  assert.equal(first.availability.lanProfile, false);
  assert.ok(first.reasons.some((r) => r.source === 'lanProfile'));
  assert.equal(first.lanProfile, null);
  assert.ok(!first.issues.some((i) => i.code === 'lan-profile-public'));
  t = 10;
  await svc.getReport({ refresh: true });
  assert.equal(queries, 1, 'within profileTtl the query is not repeated');
});

test('a Public category is re-read after 20 s and awaited, so a switch to Private shows at once', async () => {
  let t = 0;
  let category = 'Public';
  const svc = service({ getHost: () => '192.0.2.10', now: () => t, ttl: 1, executor: async (file) => ({ ss, wslinfo: 'nat', hostname: '192.0.2.2',
    'powershell.exe': `192.0.2.10|${category}|Wi-Fi`, 'netsh.exe': rules, 'cmd.exe': '%USERPROFILE%' }[file]) });
  assert.equal((await svc.getReport()).lanProfile.category, 'Public');
  category = 'Private';
  t = 10_000;
  assert.equal((await svc.getReport({ refresh: true })).lanProfile.category, 'Public', 'trusted for 20 s');
  t = 21_000;
  assert.equal((await svc.getReport({ refresh: true })).lanProfile.category, 'Private');
});

test('a dual-stack `*` listener counts as a wildcard: no dead-proxy, and missing-proxy still applies', async () => {
  const star = 'LISTEN 0 511 *:4173 *:* users:(("node",pid=7,fd=20))\nLISTEN 0 511 *:5000 *:*';
  const proxy = `${rules}\n0.0.0.0         4173        192.0.2.2       4173`;
  const report = await service({ executor: async (file) => ({ ss: star, wslinfo: 'nat', hostname: '192.0.2.2', 'netsh.exe': proxy, 'cmd.exe': '%USERPROFILE%' }[file]) }).getReport();
  assert.equal(report.listeners[0].address, '*');
  assert.ok(!report.issues.some((i) => i.code === 'dead-proxy' && /port 4173/.test(i.description)));
  assert.ok(report.issues.some((i) => i.code === 'missing-proxy' && /Port 5000/.test(i.description)));
  assert.ok(!report.issues.some((i) => i.code === 'missing-proxy' && /Port 4173/.test(i.description)));
});
