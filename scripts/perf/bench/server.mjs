// Parent-side control of the server under test: spawn with a minimal, isolated environment, wait for
// readiness, sign in with a synthetic password and issue timed requests.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { assertBenchDirectory } from './dataset.mjs';

const ENTRY = fileURLToPath(new URL('./server-entry.mjs', import.meta.url));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function freePort() {
  const srv = net.createServer();
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const { port } = /** @type {net.AddressInfo} */ (srv.address());
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

/**
 * Environment of the server under test. Only PATH and locale are inherited: no credentials, alternate
 * data/control directories, Redis or harness configuration from the caller's shell can leak in.
 */
export function benchServerEnv(owner, port, workspaceFolder) {
  const { root, dir } = assertBenchDirectory(owner.root);
  return {
    PATH: process.env.PATH || '/usr/bin:/bin', LANG: process.env.LANG || 'C.UTF-8',
    HOME: path.join(root, 'home'), XDG_CONFIG_HOME: path.join(root, 'home', '.config'), XDG_CACHE_HOME: path.join(root, 'home', '.cache'),
    CRETLI_DATA_DIR: dir, CURSOR_REMOTE_DATA_DIR: dir, CRETLI_PERF_BENCH_ROOT: root, CRETLI_PERF_BENCH_TOKEN: owner.token,
    PORT: String(port), CRETLI_BIND: '127.0.0.1', USE_HTTPS: '0', NODE_ENV: 'test', CRETLI_DELEGATION_STORE: 'sqlite',
    // A syntactically valid placeholder lets an SDK room open for a WS client; no agent run is ever started.
    CURSOR_API_KEY: 'synthetic-perf-bench-key-not-a-secret', WORKSPACE_FOLDER: workspaceFolder,
  };
}

/**
 * @param {{ owner: { root: string, token: string }, workspaceFolder: string, bootTimeoutSeconds: number, logFile?: string, signal?: AbortSignal }} options
 */
export async function startBenchServer({ owner, workspaceFolder, bootTimeoutSeconds, logFile = '', signal }) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [ENTRY], {
    // The synthetic workspace is the process cwd, so nothing resolves against the repository checkout.
    cwd: workspaceFolder, env: benchServerEnv(owner, port, workspaceFolder), stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let log = '';
  const logFd = logFile ? fs.openSync(logFile, 'w') : null;
  const keep = (chunk) => {
    log = (log + chunk).slice(-8000);
    if (logFd !== null) { try { fs.writeSync(logFd, String(chunk)); } catch { /* best effort */ } }
  };
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  let exited = false;
  child.on('exit', () => { exited = true; if (logFd !== null) { try { fs.closeSync(logFd); } catch { /* already closed */ } } });
  child.on('error', (error) => { keep(`\nspawn error: ${error.message}`); exited = true; });

  let nextId = 0;
  const pending = new Map();
  child.on('message', (/** @type {any} */ msg) => {
    const entry = pending.get(msg?.id);
    if (!entry) return;
    pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.ok) entry.resolve(msg); else entry.reject(new Error(msg.error || 'server entry command failed'));
  });
  const rpc = (type, payload = {}, timeoutMs = 120_000) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`server entry timeout: ${type}`)); }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    child.send({ id, type, ...payload });
  });

  const started = performance.now();
  for (;;) {
    if (exited) throw new Error(`server exited during boot:\n${log}`);
    if (signal?.aborted) {
      child.kill('SIGTERM');
      await Promise.race([once(child, 'exit'), sleep(15_000)]);
      if (!exited) child.kill('SIGKILL');
      throw new Error('benchmark interrupted during boot');
    }
    if (performance.now() - started > bootTimeoutSeconds * 1000) {
      child.kill('SIGKILL');
      throw new Error(`boot timeout after ${bootTimeoutSeconds}s:\n${log}`);
    }
    try {
      const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(5000) });
      if (res.ok && (await res.json())?.lifecycle?.state === 'ready') break;
    } catch { /* not listening yet */ }
    await sleep(100);
  }
  const bootMs = Math.round(performance.now() - started);

  async function stop() {
    for (const entry of pending.values()) clearTimeout(entry.timer);
    pending.clear();
    if (exited) return;
    child.kill('SIGTERM');
    await Promise.race([once(child, 'exit'), sleep(15_000)]);
    if (!exited) { child.kill('SIGKILL'); await Promise.race([once(child, 'exit'), sleep(5000)]); }
  }
  return { port, base, child, bootMs, rpc, stop, log: () => log, get exited() { return exited; } };
}

/** First-run setup with a synthetic password; returns the session cookie and CSRF token. */
export async function signIn(base) {
  const res = await fetch(`${base}/api/setup`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'synthetic-perf-bench-password-0001' }), signal: AbortSignal.timeout(30_000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.csrfToken) throw new Error(`synthetic sign-in failed: HTTP ${res.status}`);
  const cookie = res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  return { cookie, csrf: body.csrfToken };
}

/**
 * Timed request. Resolves with status, parsed JSON (or null) and wall-clock latency; never throws.
 *
 * @param {string} base @param {{ cookie: string, csrf: string }} auth
 */
export async function timedRequest(base, auth, method, url, body, timeoutMs = 60_000) {
  const t0 = performance.now();
  try {
    const res = await fetch(base + url, {
      method,
      headers: { 'content-type': 'application/json', cookie: auth.cookie, 'x-cretli-csrf': auth.csrf, origin: base },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    const ms = performance.now() - t0;
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON body */ }
    return { status: res.status, json, ms, bytes: text.length };
  } catch (error) {
    return { status: 0, json: null, ms: performance.now() - t0, bytes: 0, error: String(error?.name || error) };
  }
}
