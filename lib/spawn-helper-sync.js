/**
 * Synchronous form of `spawn-helper.js` for the few checks that must not yield to the event loop.
 *
 * `execFileSync` starts the command from the server process, which costs tens of milliseconds per command once the
 * server uses gigabytes of memory. Here a worker thread passes the command to a small helper process while this
 * thread waits, so the caller keeps its "nothing runs in between" guarantee and only waits for the command itself.
 *
 * Only the server turns it on (`enableSyncSpawnHelper`). Everywhere else, and until the worker is ready or after it
 * failed, `execFileSync` runs directly with the same results and errors.
 */

import { execFileSync } from 'node:child_process';
import { MessageChannel, Worker, receiveMessageOnPort } from 'node:worker_threads';

/** Wait beyond the command's own timeout before the worker counts as stuck. */
const GRACE_MS = 10_000;
/** Longest wait for a command that sets no timeout of its own. */
const NO_TIMEOUT_WAIT_MS = 10 * 60_000;
const EXEC_FILE_SYNC_MAX_BUFFER = 1024 * 1024;

/** @typedef {import('node:child_process').ExecFileSyncOptions} ExecFileSyncOptions */
/** @typedef {{ worker: Worker, port: import('node:worker_threads').MessagePort, signal: Int32Array, ready: boolean }} Bridge */

/** @type {Bridge | null} */
let bridge = null;
let nextId = 0;

/** Start the worker and its helper process now, while the server is still small. Resolves when it is usable. */
export function enableSyncSpawnHelper() {
  if (bridge || process.platform === 'win32') return Promise.resolve(false);
  const signal = new Int32Array(new SharedArrayBuffer(4));
  const { port1, port2 } = new MessageChannel();
  /** @type {Worker} */
  let worker;
  try {
    // The worker needs none of the server's preloads; an empty list also keeps it small.
    worker = new Worker(new URL('./spawn-helper-sync-worker.js', import.meta.url), {
      workerData: { port: port2, signal }, transferList: [port2], execArgv: [],
    });
  } catch {
    port1.close();
    return Promise.resolve(false);
  }
  /** @type {Bridge} */
  const current = { worker, port: port1, signal, ready: false };
  bridge = current;
  port1.unref();
  worker.unref();
  return new Promise((resolve) => {
    const lost = () => {
      if (bridge === current) bridge = null;
      port1.close();
      resolve(false);
    };
    worker.once('message', () => { current.ready = true; resolve(true); });
    worker.once('error', lost);
    worker.once('exit', lost);
  });
}

/** Stop using the worker and end it together with its helper process. */
export async function disableSyncSpawnHelper() {
  const current = bridge;
  bridge = null;
  await current?.worker.terminate();
}

/** @returns {boolean} */
export function isSyncSpawnHelperReady() {
  return bridge?.ready === true;
}

/**
 * `execFileSync` with captured output: returns stdout, throws the error `execFileSync` reports (`status`, `signal`,
 * `code`, `stdout`, `stderr`). stdin is always empty and stderr is never printed.
 *
 * @param {string} file
 * @param {string[]} args
 * @param {ExecFileSyncOptions} [options]
 * @returns {any}
 */
export function runCommandSync(file, args, options = {}) {
  const current = bridge;
  if (!current?.ready) return execFileSync(file, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
  // `signal` cannot be cloned and has no effect on a blocking call.
  const { stdio: _stdio, signal: _signal, encoding, ...rest } = /** @type {ExecFileSyncOptions & { signal?: AbortSignal }} */ (options);
  const id = nextId += 1;
  const timeout = Number(options.timeout) || 0;
  Atomics.store(current.signal, 0, 0);
  current.port.postMessage({
    id, file, args,
    options: { maxBuffer: EXEC_FILE_SYNC_MAX_BUFFER, ...rest, cwd: rest.cwd ?? process.cwd(), env: { ...(rest.env ?? process.env) }, encoding: encoding ?? 'buffer' },
  });
  const outcome = Atomics.wait(current.signal, 0, 0, timeout ? timeout + GRACE_MS : NO_TIMEOUT_WAIT_MS);
  const answer = outcome === 'timed-out' ? null : receiveMessageOnPort(current.port)?.message;
  if (answer?.id !== id) {
    // The outcome is unknown, so the command is not repeated: it may already have changed something.
    if (bridge === current) bridge = null;
    void current.worker.terminate();
    throw Object.assign(new Error('The command helper stopped answering'), { status: null, signal: 'SIGKILL', code: 'ETIMEDOUT', stdout: '', stderr: '' });
  }
  const stdout = restoreBuffer(answer.stdout);
  const stderr = restoreBuffer(answer.stderr);
  if (!answer.error) return stdout;
  throw syncError(answer.error, stdout, stderr);
}

/** Structured clone turns a Buffer into a plain Uint8Array. @param {any} value */
function restoreBuffer(value) {
  return value instanceof Uint8Array && !Buffer.isBuffer(value) ? Buffer.from(value.buffer, value.byteOffset, value.byteLength) : value;
}

/**
 * `execFile` reports the exit status in `code`; `execFileSync` in `status`, with `code` only for failures to run.
 * @param {any} source
 * @param {any} stdout
 * @param {any} stderr
 */
function syncError(source, stdout, stderr) {
  const { message, code, killed, signal, cmd: _cmd, name: _name, ...fields } = source;
  const status = typeof code === 'number' ? code : null;
  const failure = code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'ENOBUFS' : killed && typeof code !== 'string' ? 'ETIMEDOUT' : code;
  return Object.assign(new Error(message), fields, {
    status, signal: signal ?? null, stdout, stderr, ...(typeof failure === 'string' ? { code: failure } : {}),
  });
}
