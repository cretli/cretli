/**
 * Runs short commands (`git`, `adb`, `ps`, ...) from a small helper process.
 *
 * Starting a process copies the page tables of the parent, so its cost grows with the parent's memory: about 1 ms
 * for a small process, 40 ms at 1 GB and 70 ms at 2 GB, all of it on the blocked event loop. The server starts
 * dozens of Git commands after a single todo change. The helper stays small, so the same command costs the server
 * one IPC message.
 *
 * Only the server turns the helper on (`enableSpawnHelper`). Scripts and tests, and a server whose helper cannot
 * run, use `execFile` directly with the same results and errors.
 */

import { execFile, fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HELPER_PATH = fileURLToPath(new URL('./spawn-helper-child.js', import.meta.url));
/** A helper that dies this soon after its start counts as a failed start. */
const EARLY_EXIT_MS = 10_000;
const MAX_EARLY_EXITS = 3;

/** `keepStdinOpen`: do not close stdin when there is no input. @typedef {import('node:child_process').ExecFileOptions & { encoding?: BufferEncoding | 'buffer', keepStdinOpen?: boolean }} ExecOptions */
/** @typedef {{ stdout: any, stderr: any }} ExecResult */
/** @typedef {{ resolve: (value: ExecResult) => void, reject: (error: Error) => void, cleanup: () => void }} Pending */

let enabled = false;
let earlyExits = 0;
let nextId = 0;
/** @type {{ child: import('node:child_process').ChildProcess, pending: Map<number, Pending> } | null} */
let helper = null;

/** Turn the helper on and start it now, while the server is still small. */
export function enableSpawnHelper() {
  if (process.platform === 'win32') return;
  enabled = true;
  earlyExits = 0;
  startHelper();
}

/** Stop using the helper. Commands already running in it finish and are answered. */
export function disableSpawnHelper() {
  enabled = false;
  if (helper && helper.pending.size === 0) helper.child.disconnect();
  helper = null;
}

/** @returns {number | null} pid of the running helper */
export function getSpawnHelperPid() {
  return helper?.child.pid ?? null;
}

function startHelper() {
  if (helper || !enabled) return helper;
  if (earlyExits >= MAX_EARLY_EXITS) return null;
  const startedAt = Date.now();
  try {
    const child = fork(HELPER_PATH, [], {
      execArgv: ['--max-old-space-size=256'],
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    /** @type {Map<number, Pending>} */
    const pending = new Map();
    const current = { child, pending };
    const lost = () => {
      if (helper === current) {
        helper = null;
        if (Date.now() - startedAt < EARLY_EXIT_MS) earlyExits += 1;
      }
      // Their outcome is unknown, so they are never repeated here: a command may already have changed something.
      for (const entry of pending.values()) {
        entry.cleanup();
        entry.reject(Object.assign(new Error('The command helper process stopped'), { killed: true, signal: 'SIGKILL', code: null, stdout: '', stderr: '' }));
      }
      pending.clear();
    };
    child.on('message', (/** @type {any} */ message) => {
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      entry.cleanup();
      if (pending.size === 0) {
        child.unref();
        child.channel?.unref();
        if (helper !== current && child.connected) child.disconnect();
      }
      if (!message.error) entry.resolve({ stdout: message.stdout, stderr: message.stderr });
      else {
        const { message: text, ...fields } = message.error;
        entry.reject(Object.assign(new Error(text), fields, { stdout: message.stdout, stderr: message.stderr }));
      }
    });
    child.once('error', lost);
    child.once('exit', lost);
    child.once('disconnect', lost);
    child.unref();
    child.channel?.unref();
    helper = current;
  } catch {
    earlyExits += 1;
    helper = null;
  }
  return helper;
}

/**
 * Promise form of `execFile` with an optional stdin text. Resolves with the output; rejects with the error
 * `execFile` reports (`code`, `signal`, `killed`) plus `stdout` and `stderr`.
 *
 * @param {string} file
 * @param {string[]} args
 * @param {ExecOptions & { input?: string | Buffer }} [options] functions are not supported
 * @returns {Promise<ExecResult>}
 */
export function runCommand(file, args, { input, ...options } = {}) {
  const target = startHelper();
  if (!target?.child.connected || options.signal?.aborted) return runDirect(file, args, options, input);
  const { child, pending } = target;
  const id = nextId += 1;
  const { signal, ...plain } = options;
  return new Promise((resolve, reject) => {
    const onAbort = () => { if (child.connected) child.send({ abort: id }, () => {}); };
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    pending.set(id, { resolve, reject, cleanup });
    signal?.addEventListener('abort', onAbort, { once: true });
    child.ref();
    child.channel?.ref();
    // The helper would otherwise use the working directory and environment it was started with.
    const request = { id, file, args, input, options: { ...plain, cwd: plain.cwd ?? process.cwd(), env: { ...(plain.env ?? process.env) } } };
    child.send(request, (error) => {
      if (!error || !pending.delete(id)) return;
      cleanup();
      reject(Object.assign(error, { stdout: '', stderr: '' }));
    });
  });
}

/**
 * @param {string} file
 * @param {string[]} args
 * @param {ExecOptions} options
 * @param {string | Buffer} [input]
 * @returns {Promise<ExecResult>}
 */
export function runDirect(file, args, { keepStdinOpen = false, ...options }, input) {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, options, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stdout, stderr }));
      else resolve({ stdout, stderr });
    });
    // Swallow EPIPE when the command exits before reading all of stdin; the exit code reports the failure.
    child.stdin?.on('error', () => {});
    if (!keepStdinOpen) child.stdin?.end(input ?? undefined);
  });
}
