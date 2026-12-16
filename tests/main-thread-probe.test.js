import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { captureMainThreadState, createStallProbe, PROBE_AFTER_MS, PROBE_REPEAT_MS } from '../lib/server-health/main-thread-probe.js';

test('capture names the blocking syscall, its file and the children without arguments', () => {
  const stat = (state) => `7 (node server) ${state} 1 1 1 0 -1 0 0 0 42 0 30 12 0`;
  const files = {
    '/proc/7/task/7/stat': stat('D'),
    '/proc/7/task/7/wchan': 'pipe_read',
    '/proc/7/task/7/syscall': '0 0x15 0x0 0x0 0x0 0x0 0x0 0x0 0x0',
    '/proc/7/task/7/children': '9 ',
    '/proc/9/stat': stat('S'),
    '/proc/9/cmdline': '/usr/bin/node\0/app/worker.mjs\0--token=secret\0',
  };
  const out = captureMainThreadState({
    pid: 7,
    readFile: (file) => { if (!(file in files)) throw new Error('missing'); return files[file]; },
    readlink: (file) => (file === '/proc/7/fd/21' ? 'pipe:[123]' : ''),
  });
  assert.equal(out.state, 'D');
  assert.equal(out.majorFaults, 42);
  assert.equal(out.cpuTicks, 42);
  assert.deepEqual(out.syscall, { nr: 0, name: 'read', target: 'pipe:[123]' });
  assert.deepEqual(out.children, [{ pid: 9, state: 'S', wchan: '', command: 'node worker.mjs' }]);
});

test('poll decodes bounded descriptors, timeout, Unix socket metadata and a child pipe peer', () => {
  const entries = Buffer.alloc(16);
  entries.writeInt32LE(21, 0); entries.writeInt16LE(1, 4);
  entries.writeInt32LE(22, 8); entries.writeInt16LE(4, 12);
  const files = {
    '/proc/7/task/7/syscall': '7 0x1000 0x2 0xffffffffffffffff 0 0 0 0 0',
    '/proc/7/task/7/children': '9',
    '/proc/9/cmdline': '/usr/bin/node\0/app/child.mjs\0--secret\0',
    '/proc/self/net/unix': 'Num RefCount Protocol Flags Type St Inode Path\n000: 00000002 00000000 00010000 0001 03 45678 /tmp/example.sock',
  };
  const out = captureMainThreadState({
    pid: 7,
    readFile: (file) => files[file] || '',
    readMem: (address, length) => address === 0x1000 && length === 16 ? entries : null,
    readdir: (file) => file === '/proc/9/fd' ? ['3'] : [],
    readlink: (file) => ({ '/proc/7/fd/21': 'pipe:[123]', '/proc/7/fd/22': 'socket:[45678]', '/proc/9/fd/3': 'pipe:[123]' })[file] || '',
  });
  assert.equal(out.syscall.name, 'poll');
  assert.equal(out.syscall.poll.timeoutMs, -1);
  assert.equal(out.syscall.poll.nfds, 2);
  assert.deepEqual(out.syscall.poll.fds[0], { fd: 21, events: 1, revents: 0, target: 'pipe:[123]', peerChildren: [{ pid: 9, fd: 3 }] });
  assert.deepEqual(out.syscall.poll.fds[1], { fd: 22, events: 4, revents: 0, target: 'socket:[45678]', socket: { protocol: 'unix', type: '0001', state: '03', path: 'example.sock' } });
  assert.ok(!JSON.stringify(out).includes('--secret'));
});

test('network socket tables are read lazily and identify UDP, TCP6 and netlink endpoints', () => {
  const entries = Buffer.alloc(3 * 8);
  [31, 32, 33].forEach((fd, i) => entries.writeInt32LE(fd, i * 8));
  const reads = [];
  const files = {
    '/proc/self/net/udp': 'sl local_address rem_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode\n0: 0100007F:0035 00000000:0000 07 0:0 00:0 0 0 0 12345',
    '/proc/self/net/tcp6': 'sl local_address rem_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode\n0: 00000000000000000000000001000000:1F90 00000000000000000000000000000000:0000 0A 0:0 00:0 0 0 0 12346',
    '/proc/self/net/netlink': 'sk Eth Pid Groups Rmem Wmem Dump Locks Drops Inode\n000 0 101 00000001 0 0 0 0 0 12347',
  };
  const out = captureMainThreadState({
    pid: 7,
    readFile: (file) => { reads.push(file); return file.endsWith('/syscall') ? '7 0x1000 0x3 0x1388 0 0 0 0 0' : files[file] || ''; },
    readMem: (_address, length) => entries.subarray(0, length),
    readlink: (file) => ({ '/proc/7/fd/31': 'socket:[12345]', '/proc/7/fd/32': 'socket:[12346]', '/proc/7/fd/33': 'socket:[12347]' })[file] || '',
  });
  assert.deepEqual(out.syscall.poll.fds[0].socket, { protocol: 'udp', local: { address: '127.0.0.1', port: 53 }, remote: { address: '0.0.0.0', port: 0 }, state: '07' });
  assert.deepEqual(out.syscall.poll.fds[1].socket, { protocol: 'tcp6', local: { address: '0:0:0:0:0:0:0:1', port: 8080 }, remote: { address: '0:0:0:0:0:0:0:0', port: 0 }, state: '0A' });
  assert.deepEqual(out.syscall.poll.fds[2].socket, { protocol: 'netlink', local: { pid: 101, groups: '00000001' }, state: 'unknown' });
  const pipeOnly = captureMainThreadState({
    pid: 7,
    readFile: (file) => { if (file.includes('/net/')) throw new Error('socket table must stay lazy'); return file.endsWith('/syscall') ? '7 0x1000 0x1 0x1388 0 0 0 0 0' : ''; },
    readMem: (_address, length) => entries.subarray(0, length),
    readlink: () => 'pipe:[99]',
  });
  assert.equal(pipeOnly.syscall.poll.fds[0].target, 'pipe:[99]');
  assert.ok(reads.includes('/proc/self/net/udp'));
});

test('stack scan reports only executable module basenames and offsets, capped at 40 hits', () => {
  const stack = Buffer.alloc(16 * 1024);
  for (let i = 0; i < 80; i += 1) stack.writeBigUInt64LE(0x5010n, i * 8);
  const files = {
    '/proc/self/maps': '1000-2000 r-xp 00000000 00:00 0 /usr/bin/node\n5000-6000 r-xp 00001000 00:00 0 /usr/lib/libc.so.6\n7000-8000 rw-p 00000000 00:00 0 [stack]',
  };
  const out = captureMainThreadState({
    pid: 7,
    readFile: (file) => file.endsWith('/syscall') ? '7 0x0 0x0 0x0 0x0 0x0 0x0 0x3000 0x1010' : files[file] || '',
    readMem: (address, length) => address === 0x3000 && length === 16 * 1024 ? stack : null,
  });
  assert.deepEqual(out.stackModules.pc, { module: 'node', offset: '0x10' });
  assert.equal(out.stackModules.stack.length, 40);
  assert.deepEqual(out.stackModules.stack[0], { word: 0, module: 'libc.so.6', offset: '0x1010' });
  assert.ok(!JSON.stringify(out).includes('/usr/lib'));
  assert.ok(!JSON.stringify(out).includes('0x5010'));
});

test('ppoll decodes timespec and reads at most 16 pollfd entries', () => {
  const entries = Buffer.alloc(16 * 8);
  for (let i = 0; i < 16; i += 1) entries.writeInt32LE(i + 3, i * 8);
  const timeout = Buffer.alloc(16);
  timeout.writeBigInt64LE(2n, 0);
  timeout.writeBigInt64LE(500_000_000n, 8);
  const reads = [];
  const out = captureMainThreadState({
    pid: 7,
    readFile: (file) => file.endsWith('/syscall') ? '271 0x1000 0x20 0x2000 0 0 0 0 0' : '',
    readMem: (address, length) => { reads.push([address, length]); return address === 0x2000 ? timeout : entries; },
    readlink: () => '',
  });
  assert.equal(out.syscall.name, 'ppoll');
  assert.equal(out.syscall.poll.timeoutMs, 2500);
  assert.equal(out.syscall.poll.nfds, 32);
  assert.equal(out.syscall.poll.fds.length, 16);
  assert.deepEqual(reads, [[0x2000, 16], [0x1000, 128]]);
});

test('unreadable poll memory leaves a named syscall without throwing', () => {
  const out = captureMainThreadState({
    pid: 7,
    readFile: (file) => file.endsWith('/syscall') ? '7 0x1000 0x2 0xa 0 0 0 0 0' : '',
    readMem: () => { throw new Error('unreadable'); },
  });
  assert.equal(out.syscall.name, 'poll');
  assert.equal(out.syscall.poll, undefined);
});

test('probe samples long stalls on a schedule and starts over for the next stall', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stall-probe-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'probe.jsonl');
  const probe = createStallProbe({ file, capture: () => ({ state: 'D' }) });
  assert.equal(probe.sample(PROBE_AFTER_MS - 1), false);
  assert.equal(probe.sample(PROBE_AFTER_MS), true);
  assert.equal(probe.sample(PROBE_AFTER_MS + 250), false);
  assert.equal(probe.sample(PROBE_AFTER_MS + PROBE_REPEAT_MS), true);
  assert.equal(probe.sample(0), false);
  assert.equal(probe.sample(PROBE_AFTER_MS), true);
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(lines.length, 3);
  assert.equal(lines[0].state, 'D');
});
