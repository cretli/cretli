// Kernel view of the main thread while it is blocked, taken from the watchdog worker.
// A CPU profile cannot see a blocking native call (the inspector answers only after
// the call returns); /proc shows which syscall, file or child it is waiting on.
import fs from 'node:fs';
import path from 'node:path';

/** First sample once a stall is this old; the CPU profile covers shorter ones. */
export const PROBE_AFTER_MS = 5000;
export const PROBE_REPEAT_MS = 15_000;
export const PROBE_MAX_PER_STALL = 10;
const PROBE_MAX_BYTES = 1024 * 1024;
const MAX_CHILDREN = 20;
const MAX_POLL_FDS = 16;
const MAX_CHILD_FDS = 128;
const MAX_STACK_BYTES = 16 * 1024;
const MAX_STACK_HITS = 40;

/** x86_64 syscalls whose first argument is a file descriptor. */
const FD_SYSCALLS = new Map([[0, 'read'], [1, 'write'], [8, 'lseek'], [16, 'ioctl'], [17, 'pread64'], [18, 'pwrite64'], [73, 'flock'], [74, 'fsync'], [75, 'fdatasync']]);
const OTHER_SYSCALLS = new Map([[4, 'stat'], [7, 'poll'], [9, 'mmap'], [11, 'munmap'], [28, 'madvise'], [56, 'clone'], [57, 'fork'], [58, 'vfork'], [61, 'wait4'], [202, 'futex'], [257, 'openat'], [262, 'newfstatat'], [271, 'ppoll'], [435, 'clone3']]);

const read = (file, readFile) => {
  try { return String(readFile(file, 'utf8')).trim(); } catch { return ''; }
};

/** Fields of `/proc/<pid>/stat` after the parenthesised command name. */
function statFields(text) {
  const rest = text.slice(text.lastIndexOf(')') + 2).split(' ');
  return { state: rest[0] || '', majorFaults: Number(rest[9]) || 0, cpuTicks: (Number(rest[11]) || 0) + (Number(rest[12]) || 0) };
}

/** Read a bounded byte range from this process only; never return its contents. */
function readOwnMemory(address, length) {
  if (!Number.isSafeInteger(address) || address <= 0 || length < 1 || length > MAX_STACK_BYTES) return null;
  let fd;
  try {
    fd = fs.openSync('/proc/self/mem', 'r');
    const bytes = Buffer.alloc(length);
    return fs.readSync(fd, bytes, 0, length, address) === length ? bytes : null;
  } catch { return null; }
  finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* diagnostic only */ } }
}

function pointer(raw) {
  try {
    const value = BigInt(raw || '0');
    return value > 0n && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : 0;
  } catch { return 0; }
}

function signedArg(raw, bits) {
  try { return Number(BigInt.asIntN(bits, BigInt(raw || '0'))); } catch { return null; }
}

/** Parse only public socket metadata, never socket buffers or payloads. */
function unixSocketInfo(readFile, root) {
  const sockets = new Map();
  for (const line of read(path.join(root, 'net', 'unix'), readFile).split('\n').slice(1)) {
    const fields = line.trim().split(/\s+/, 8);
    if (fields.length < 7 || !/^\d+$/.test(fields[6])) continue;
    sockets.set(fields[6], { type: fields[4], state: fields[5], ...(fields[7] ? { path: path.basename(fields[7]) } : {}) });
  }
  return sockets;
}

function decodeEndpoint(raw, ipv6) {
  const [hex, portHex] = String(raw || '').split(':');
  if (!hex || !portHex || !/^[0-9a-f]+$/i.test(hex)) return null;
  let address;
  if (ipv6 && hex.length === 32) {
    const bytes = Buffer.from(hex, 'hex');
    for (let i = 0; i < 16; i += 4) bytes.subarray(i, i + 4).reverse();
    address = Array.from({ length: 8 }, (_, i) => bytes.readUInt16BE(i * 2).toString(16)).join(':');
  } else if (!ipv6 && hex.length === 8) {
    address = Array.from(Buffer.from(hex, 'hex').reverse()).join('.');
  } else return null;
  return { address, port: Number.parseInt(portHex, 16) };
}

/** Load socket tables only for a descriptor actually seen in pollfd. */
function socketInfo(inode, readFile, root) {
  const unix = unixSocketInfo(readFile, path.join(root, 'self'));
  if (unix.has(inode)) return { protocol: 'unix', ...unix.get(inode) };
  for (const protocol of ['udp', 'udp6', 'tcp', 'tcp6']) {
    const lines = read(path.join(root, 'self', 'net', protocol), readFile).split('\n').slice(1);
    for (const line of lines) {
      const fields = line.trim().split(/\s+/);
      if (fields[9] !== inode) continue;
      return {
        protocol,
        local: decodeEndpoint(fields[1], protocol.endsWith('6')),
        remote: decodeEndpoint(fields[2], protocol.endsWith('6')),
        state: fields[3],
      };
    }
  }
  for (const line of read(path.join(root, 'self', 'net', 'netlink'), readFile).split('\n').slice(1)) {
    const fields = line.trim().split(/\s+/);
    if (fields[9] === inode) return { protocol: 'netlink', local: { pid: Number(fields[2]), groups: fields[3] }, state: 'unknown' };
  }
  return null;
}

/** Project stack candidates into executable mappings without exposing raw addresses. */
function stackModules(args, memory, readFile, root) {
  const sp = pointer(args[6]);
  const pc = pointer(args[7]);
  if (!sp && !pc) return null;
  const mappings = [];
  for (const line of read(path.join(root, 'self', 'maps'), readFile).split('\n')) {
    const match = /^([0-9a-f]+)-([0-9a-f]+)\s+(\S+)\s+([0-9a-f]+)\s+\S+\s+\S+\s*(.*)$/i.exec(line);
    if (!match || !match[3].includes('x')) continue;
    const name = path.basename(match[5] || '');
    if (!name) continue;
    mappings.push({ start: BigInt(`0x${match[1]}`), end: BigInt(`0x${match[2]}`), fileOffset: BigInt(`0x${match[4]}`), name });
  }
  const locate = (value) => {
    const address = BigInt(value);
    const mapping = mappings.find((row) => address >= row.start && address < row.end);
    return mapping ? { module: mapping.name, offset: `0x${(address - mapping.start + mapping.fileOffset).toString(16)}` } : null;
  };
  const result = { pc: pc ? locate(pc) : null, stack: [] };
  if (!sp || !memory) return result;
  const bytes = memory(sp, MAX_STACK_BYTES);
  if (!bytes) return result;
  for (let i = 0; i + 8 <= bytes.length && result.stack.length < MAX_STACK_HITS; i += 8) {
    const hit = locate(bytes.readBigUInt64LE(i));
    if (hit) result.stack.push({ word: i / 8, ...hit });
  }
  return result;
}

/** Find direct child descriptors sharing a pipe inode, with strict scan limits. */
function pipePeers(target, children, root, readlink, readdir) {
  if (!/^pipe:\[\d+\]$/.test(target)) return [];
  const peers = [];
  for (const child of children.slice(0, MAX_CHILDREN)) {
    let names;
    try { names = readdir(path.join(root, String(child.pid), 'fd')).slice(0, MAX_CHILD_FDS); } catch { continue; }
    for (const name of names) {
      try {
        if (String(readlink(path.join(root, String(child.pid), 'fd', String(name)))) === target) {
          peers.push({ pid: child.pid, fd: Number(name) });
          if (peers.length >= MAX_POLL_FDS) return peers;
        }
      } catch { /* child descriptor closed */ }
    }
  }
  return peers;
}

function pollDetails(number, args, deps, root, pid, children, readFile, readlink, readdir) {
  const nfds = pointer(args[1]);
  if (!Number.isSafeInteger(nfds) || nfds > 1_000_000) return null;
  const memory = deps.readMem || (pid === process.pid ? readOwnMemory : null);
  if (!memory) return null;
  const details = { nfds, fds: [] };
  if (number === 7) details.timeoutMs = signedArg(args[2], 32);
  else if (pointer(args[2]) === 0) details.timeoutMs = null;
  else {
    const time = memory(pointer(args[2]), 16);
    if (time?.length === 16) {
      const sec = time.readBigInt64LE(0);
      const ns = time.readBigInt64LE(8);
      if (sec >= 0n && sec <= BigInt(Math.floor(Number.MAX_SAFE_INTEGER / 1000)) && ns >= 0n && ns < 1_000_000_000n) {
        details.timeoutMs = Number(sec) * 1000 + Number(ns) / 1e6;
      }
    }
  }
  if (!nfds) return details;
  const count = Math.min(nfds, MAX_POLL_FDS);
  const bytes = memory(pointer(args[0]), count * 8);
  if (!bytes || bytes.length !== count * 8) return details;
  for (let i = 0; i < count; i += 1) {
    const fd = bytes.readInt32LE(i * 8);
    const row = { fd, events: bytes.readInt16LE(i * 8 + 4), revents: bytes.readInt16LE(i * 8 + 6) };
    if (fd >= 0) {
      try { row.target = String(readlink(path.join(root, String(pid), 'fd', String(fd)))); } catch { /* descriptor closed */ }
      const socket = /^socket:\[(\d+)\]$/.exec(row.target || '');
      if (socket) {
        const info = socketInfo(socket[1], readFile, root);
        if (info) row.socket = info;
      }
      const peers = pipePeers(row.target || '', children, root, readlink, readdir);
      if (peers.length) row.peerChildren = peers;
    }
    details.fds.push(row);
  }
  return details;
}

/**
 * @param {{ pid?: number, procRoot?: string, readFile?: Function, readlink?: Function, readdir?: Function, readMem?: Function }} [deps]
 * @returns {Record<string, any>}
 */
export function captureMainThreadState(deps = {}) {
  const pid = deps.pid ?? process.pid;
  const root = deps.procRoot ?? '/proc';
  const readFile = deps.readFile || fs.readFileSync;
  const readlink = deps.readlink || fs.readlinkSync;
  const readdir = deps.readdir || fs.readdirSync;
  const task = path.join(root, String(pid), 'task', String(pid));
  /** @type {Record<string, any>} */
  const out = { ...statFields(read(path.join(task, 'stat'), readFile)), wchan: read(path.join(task, 'wchan'), readFile) };

  // "running" or "<nr> <arg0> ... <sp> <pc>"
  const [nr, ...args] = read(path.join(task, 'syscall'), readFile).split(' ');
  if (nr && nr !== 'running') {
    const number = Number(nr);
    out.syscall = { nr: number, name: FD_SYSCALLS.get(number) || OTHER_SYSCALLS.get(number) || '' };
    if (FD_SYSCALLS.has(number)) {
      try { out.syscall.target = String(readlink(path.join(root, String(pid), 'fd', String(Number(args[0]))))); } catch { /* fd already closed */ }
    }
  } else if (nr) out.syscall = { name: 'running' };

  out.children = read(path.join(task, 'children'), readFile).split(/\s+/).filter(Boolean).slice(0, MAX_CHILDREN).map((child) => {
    const base = path.join(root, child);
    // Executable and script names only: further arguments may carry secrets.
    const argv = read(path.join(base, 'cmdline'), readFile).split('\0').filter(Boolean);
    return {
      pid: Number(child),
      state: statFields(read(path.join(base, 'stat'), readFile)).state,
      wchan: read(path.join(base, 'wchan'), readFile),
      command: argv.slice(0, 2).filter((arg) => !arg.startsWith('-')).map((arg) => path.basename(arg)).join(' '),
    };
  });
  if (out.syscall?.nr === 7 || out.syscall?.nr === 271) {
    try { out.syscall.poll = pollDetails(out.syscall.nr, args, deps, root, pid, out.children, readFile, readlink, readdir); }
    catch { /* A racing or unreadable /proc sample remains useful without poll details. */ }
  }
  if (nr && nr !== 'running') {
    try { out.stackModules = stackModules(args, deps.readMem || (pid === process.pid ? readOwnMemory : null), readFile, root); }
    catch { /* Stack metadata is optional when mappings or memory race with the sample. */ }
  }
  return out;
}

/**
 * @param {{ file?: string, now?: () => number, capture?: () => Record<string, any> }} options
 * @returns {{ sample: (stalledMs: number) => boolean }}
 */
export function createStallProbe({ file, now = Date.now, capture = captureMainThreadState }) {
  let taken = 0;
  let nextAtMs = PROBE_AFTER_MS;
  let lastStalledMs = 0;
  return {
    /** Call on every watchdog check while the heartbeat is stale. */
    sample(stalledMs) {
      // A shorter age than the last one means a new stall.
      if (stalledMs < lastStalledMs) { taken = 0; nextAtMs = PROBE_AFTER_MS; }
      lastStalledMs = stalledMs;
      if (!file || taken >= PROBE_MAX_PER_STALL || stalledMs < nextAtMs) return false;
      taken += 1;
      nextAtMs = stalledMs + PROBE_REPEAT_MS;
      try {
        const line = `${JSON.stringify({ at: new Date(now()).toISOString(), pid: process.pid, stalledMs, ...capture() })}\n`;
        let size = 0;
        try { size = fs.statSync(file).size; } catch { /* first sample */ }
        if (size > PROBE_MAX_BYTES) fs.renameSync(file, `${file}.1`);
        fs.appendFileSync(file, line, { mode: 0o600 });
        return true;
      } catch {
        return false; // diagnostics only
      }
    },
  };
}
