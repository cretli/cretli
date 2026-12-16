// Sandboxed entry of the second Cretli instance used by the heap diagnosis (run.mjs). Before
// server.js is imported it:
//  - refuses to start unless CRETLI_DATA_DIR is the owned copy inside a private temp root,
//  - blocks every child process (spawn/exec/fork, sync and async) so no agent, git, harness CLI or
//    PTY sweep can run against real workspaces,
//  - blocks signals to any process other than itself (the copied registries name live PIDs),
//  - blocks main-thread fs writes, renames and deletes outside the temp root,
//  - starts the V8 sampling heap profiler, so allocation sites of everything the boot keeps alive
//    are recorded.
// The parent drives it over IPC: stats, heap profile, CPU profile, optional heap snapshot.
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import inspector from 'node:inspector';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import v8 from 'node:v8';

const root = process.env.CRETLI_HEAP_DIAG_ROOT || '';
const token = process.env.CRETLI_HEAP_DIAG_TOKEN || '';
const dataDir = process.env.CRETLI_DATA_DIR || '';
let marker = '';
try { marker = fs.readFileSync(path.join(root, '.cretli-heap-diag'), 'utf8').trim(); } catch { /* refused below */ }
if (!process.send || !root || !token || marker !== token || path.resolve(dataDir) !== path.join(root, 'data')
  || !path.basename(root).startsWith('cretli-heap-diag-') || path.resolve(os.tmpdir()) !== path.join(root, 'tmp')) {
  console.error('heap-diag entry: refusing to start outside an owned diagnosis directory');
  process.exit(3);
}

const blocked = { spawn: 0, kill: 0, fsWrite: 0, last: [] };
const note = (kind, detail) => {
  blocked[kind] += 1;
  if (blocked.last.length < 40) blocked.last.push(`${kind}: ${String(detail).split(root).join('<root>').slice(0, 160)}`);
};

// --- child processes -----------------------------------------------------------------------
const denied = (cmd) => Object.assign(new Error(`heap-diag sandbox: child process blocked (${cmd})`), { code: 'EACCES', errno: -13 });
function fakeChild(cmd, cb) {
  /** @type {any} */
  const child = new EventEmitter();
  Object.assign(child, { pid: undefined, exitCode: 1, killed: false, stdin: null, stdout: null, stderr: null, kill: () => false, unref() {}, ref() {} });
  const { PassThrough } = /** @type {any} */ (globalThis.__heapDiagStream);
  child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
  process.nextTick(() => {
    const err = denied(cmd);
    // Real ChildProcess would also crash an unlistened 'error'; callers that ignore it only see exit code 1.
    if (child.listenerCount('error') > 0) child.emit('error', err);
    child.stdout.end(); child.stderr.end();
    child.emit('exit', 1, null); child.emit('close', 1, null);
    if (typeof cb === 'function') cb(err, '', '');
  });
  return child;
}
globalThis.__heapDiagStream = await import('node:stream');
const lastFn = (args) => [...args].reverse().find((a) => typeof a === 'function');
for (const name of ['spawn', 'execFile', 'exec', 'fork']) {
  childProcess[name] = (cmd, ...args) => { note('spawn', `${name} ${cmd} ${Array.isArray(args[0]) ? args[0].slice(0, 4).join(' ') : ''}`); return fakeChild(cmd, lastFn(args)); };
}
childProcess.spawnSync = /** @type {any} */ ((cmd, args) => { note('spawn', `spawnSync ${cmd} ${Array.isArray(args) ? args.slice(0, 4).join(' ') : ''}`); return { pid: 0, status: null, signal: null, output: [null, '', ''], stdout: '', stderr: '', error: denied(cmd) }; });
for (const name of ['execFileSync', 'execSync']) {
  childProcess[name] = (cmd, args) => { note('spawn', `${name} ${cmd} ${Array.isArray(args) ? args.slice(0, 4).join(' ') : ''}`); throw denied(cmd); };
}

// --- signals -------------------------------------------------------------------------------
const realKill = process.kill.bind(process);
process.kill = (pid, signal) => {
  // Signal 0 only probes liveness; the own pid is the server's graceful shutdown path.
  if (Number(pid) === process.pid || signal === 0 || signal === '0') return realKill(pid, signal);
  note('kill', `${pid} ${signal ?? 'SIGTERM'}`);
  return true;
};

// --- filesystem writes outside the temp root -----------------------------------------------
const inside = (p) => {
  if (p === undefined || p === null || typeof p === 'number') return true; // file descriptors were opened through the guard
  let s = p instanceof URL ? p.pathname : Buffer.isBuffer(p) ? p.toString() : String(p);
  s = path.resolve(s);
  return s === root || s.startsWith(`${root}${path.sep}`) || s === '/dev/null';
};
const W_FLAGS = /[wa+]/;
const guardPaths = (name, fn, argIdx, { flagsIdx = -1 } = {}) => function guarded(...args) {
  if (flagsIdx >= 0) {
    const flags = args[flagsIdx];
    const f = typeof flags === 'object' && flags ? flags.flags : flags;
    const writes = typeof f === 'number' ? (f & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT)) !== 0 : W_FLAGS.test(String(f ?? 'r'));
    if (!writes) return fn.apply(this, args);
  }
  const bad = argIdx.find((i) => !inside(args[i]));
  if (bad === undefined) return fn.apply(this, args);
  note('fsWrite', `${name} ${args[bad]}`);
  const err = Object.assign(new Error(`heap-diag sandbox: write outside the temp root blocked (${name})`), { code: 'EACCES', errno: -13 });
  const cb = typeof args[args.length - 1] === 'function' ? args[args.length - 1] : null;
  if (name.endsWith('Sync')) throw err;
  if (cb) { process.nextTick(cb, err); return undefined; }
  return Promise.reject(err);
};
const WRITE_FNS = [
  ['writeFile', [0]], ['appendFile', [0]], ['mkdir', [0]], ['rm', [0]], ['rmdir', [0]], ['unlink', [0]], ['rename', [0, 1]],
  ['copyFile', [1]], ['cp', [1]], ['symlink', [1]], ['link', [1]], ['truncate', [0]], ['chmod', [0]], ['chown', [0]], ['utimes', [0]],
  ['mkdtemp', [0]], ['createWriteStream', [0]],
];
for (const [name, idx] of /** @type {Array<[string, number[]]>} */ (WRITE_FNS)) {
  if (typeof fs[name] === 'function') fs[name] = guardPaths(name, fs[name], idx);
  if (typeof fs[`${name}Sync`] === 'function') fs[`${name}Sync`] = guardPaths(`${name}Sync`, fs[`${name}Sync`], idx);
  if (typeof fs.promises[name] === 'function') fs.promises[name] = guardPaths(`promises.${name}`, fs.promises[name], idx);
}
fs.open = /** @type {any} */ (guardPaths('open', fs.open, [0], { flagsIdx: 1 }));
fs.openSync = guardPaths('openSync', fs.openSync, [0], { flagsIdx: 1 });
fs.promises.open = guardPaths('promises.open', fs.promises.open, [0], { flagsIdx: 1 });
syncBuiltinESMExports();

// --- heap sampling from the first application allocation ------------------------------------
const session = new inspector.Session();
session.connect();
const post = (method, params = {}) => new Promise((resolve, reject) => session.post(method, params, (err, res) => (err ? reject(err) : resolve(res))));
await post('HeapProfiler.enable');
await post('HeapProfiler.startSampling', { samplingInterval: Number(process.env.CRETLI_HEAP_DIAG_SAMPLING) || 65536 });
const artifacts = path.join(root, 'artifacts');
fs.mkdirSync(artifacts, { recursive: true });

await import('../../../server.js');

function stats() {
  return {
    heap: v8.getHeapStatistics(),
    spaces: v8.getHeapSpaceStatistics().map((s) => ({ name: s.space_name, used: s.space_used_size, size: s.space_size })),
    memory: process.memoryUsage(),
    uptimeSec: Math.round(process.uptime()),
    hostFreeMb: Math.round(os.freemem() / 1048576),
    blocked: { spawn: blocked.spawn, kill: blocked.kill, fsWrite: blocked.fsWrite, last: blocked.last },
  };
}

async function heapProfile(name) {
  const { profile } = await post('HeapProfiler.getSamplingProfile');
  const file = path.join(artifacts, `${name}.heapprofile`);
  fs.writeFileSync(file, JSON.stringify(profile));
  return file;
}

async function cpuProfile(name, ms) {
  await post('Profiler.enable');
  await post('Profiler.setSamplingInterval', { interval: 1000 });
  await post('Profiler.start');
  await new Promise((resolve) => setTimeout(resolve, ms));
  const { profile } = await post('Profiler.stop');
  const file = path.join(artifacts, `${name}.cpuprofile`);
  fs.writeFileSync(file, JSON.stringify(profile));
  return file;
}

async function heapSnapshot(name, minFreeMb) {
  const used = v8.getHeapStatistics().used_heap_size;
  const freeMb = os.freemem() / 1048576;
  // Serializing a snapshot needs roughly the heap size again; refuse when the host cannot spare it.
  if (freeMb < minFreeMb + (2 * used) / 1048576) return { skipped: `host free ${Math.round(freeMb)} MB < ${minFreeMb} MB + 2x heap ${Math.round(used / 1048576)} MB` };
  const file = path.join(artifacts, `${name}.heapsnapshot`);
  const fd = fs.openSync(file, 'w');
  const onChunk = (m) => fs.writeSync(fd, m.params.chunk);
  session.on('HeapProfiler.addHeapSnapshotChunk', onChunk);
  try { await post('HeapProfiler.takeHeapSnapshot', { reportProgress: false }); } finally {
    session.off('HeapProfiler.addHeapSnapshotChunk', onChunk);
    fs.closeSync(fd);
  }
  return { file };
}

process.on('message', async (/** @type {any} */ msg) => {
  const reply = (body) => process.send?.({ id: msg?.id, ...body });
  try {
    if (msg?.type === 'stats') return reply({ ok: true, stats: stats() });
    if (msg?.type === 'heapProfile') return reply({ ok: true, file: await heapProfile(msg.name) });
    if (msg?.type === 'cpuProfile') return reply({ ok: true, file: await cpuProfile(msg.name, msg.ms) });
    if (msg?.type === 'heapSnapshot') return reply({ ok: true, ...(await heapSnapshot(msg.name, msg.minFreeMb || 1500)) });
    return reply({ ok: false, error: `unknown command ${msg?.type}` });
  } catch (error) {
    return reply({ ok: false, error: String(error?.message || error) });
  }
});
// The parent is gone: shut down through the server's own SIGTERM path, never leave an orphan.
process.on('disconnect', () => process.kill(process.pid, 'SIGTERM'));
