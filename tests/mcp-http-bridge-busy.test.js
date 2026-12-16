import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { test } from 'node:test';

const BRIDGE = new URL('../scripts/cretli-mcp-http-bridge.mjs', import.meta.url).pathname;

/** Fake Cretli /mcp: `behave(msg)` returns { delayMs, status, result }. */
async function fakeServer(behave) {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const msg = JSON.parse(body);
      const { delayMs = 0, status = 200, result = {} } = behave(msg);
      setTimeout(() => {
        if (status !== 200) { res.writeHead(status).end(); return; }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
      }, delayMs);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  return { url: `http://127.0.0.1:${port}/mcp`, close: () => { server.closeAllConnections(); server.close(); } };
}

function tmpdir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-bridge-busy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * Run the bridge, send lines, and close stdin once `until(stdoutLines)` holds.
 * @returns {Promise<{ lines: any[], stderr: string, ms: number }>}
 */
function runBridge(env, input, until = () => true) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [BRIDGE], { env: { ...process.env, CRETLI_MCP_TOKEN: 'tok', ...env } });
    let out = '', stderr = '', closed = false;
    const lines = () => out.split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const check = () => { if (!closed && until(lines())) { closed = true; child.stdin.end(); } };
    child.stdout.on('data', (c) => { out += c; check(); });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('close', () => resolve({ lines: lines(), stderr, ms: Date.now() - started }));
    child.stdin.write(input.map((m) => JSON.stringify(m)).join('\n') + '\n');
    check();
  });
}

test('a busy server gets the handshake answered from the last good reply', async (t) => {
  const cacheDir = tmpdir(t);
  let slow = false;
  const server = await fakeServer((msg) => ({ delayMs: slow ? 3000 : 0, result: { tag: `${msg.method}:${slow ? 'late' : 'live'}` } }));
  t.after(server.close);
  const env = { CRETLI_MCP_URL: server.url, CRETLI_MCP_CACHE_DIR: cacheDir, CRETLI_MCP_FAST_MS: '300' };
  const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} };
  const live = await runBridge(env, [init]);
  assert.deepEqual(live.lines, [{ jsonrpc: '2.0', id: 1, result: { tag: 'initialize:live' } }]);
  assert.equal(fs.readdirSync(cacheDir).length, 1);

  slow = true;
  const busy = await runBridge(env, [{ ...init, id: 9 }], (lines) => lines.length >= 1);
  assert.deepEqual(busy.lines[0], { jsonrpc: '2.0', id: 9, result: { tag: 'initialize:live' } });
  assert.ok(busy.ms < 2500, `answered in ${busy.ms} ms`);
  assert.match(busy.stderr, /initialize answered from cache after 300 ms/);
});

test('without a cached reply the bridge keeps waiting for the real answer', async (t) => {
  const server = await fakeServer(() => ({ delayMs: 800, result: { ok: true } }));
  t.after(server.close);
  const run = await runBridge({ CRETLI_MCP_URL: server.url, CRETLI_MCP_CACHE_DIR: tmpdir(t), CRETLI_MCP_FAST_MS: '100' },
    [{ jsonrpc: '2.0', id: 2, method: 'tools/list' }]);
  assert.deepEqual(run.lines, [{ jsonrpc: '2.0', id: 2, result: { ok: true } }]);
});

test('a cached tool list that turns out stale is followed by tools/list_changed', async (t) => {
  const cacheDir = tmpdir(t);
  let version = 1, delayMs = 0;
  const server = await fakeServer(() => ({ delayMs, result: { tools: [{ name: `t${version}` }] } }));
  t.after(server.close);
  const env = { CRETLI_MCP_URL: server.url, CRETLI_MCP_CACHE_DIR: cacheDir, CRETLI_MCP_FAST_MS: '200' };
  await runBridge(env, [{ jsonrpc: '2.0', id: 1, method: 'tools/list' }]);
  version = 2; delayMs = 700;
  const run = await runBridge(env, [{ jsonrpc: '2.0', id: 3, method: 'tools/list' }], (lines) => lines.length >= 2);
  assert.deepEqual(run.lines, [
    { jsonrpc: '2.0', id: 3, result: { tools: [{ name: 't1' }] } },
    { jsonrpc: '2.0', method: 'notifications/tools/list_changed' },
  ]);
  // The refreshed list is what the next busy handshake serves.
  const again = await runBridge(env, [{ jsonrpc: '2.0', id: 4, method: 'tools/list' }], (lines) => lines.length >= 1);
  assert.deepEqual(again.lines[0].result, { tools: [{ name: 't2' }] });
});

test('errors say that the local server is blocked, with the latest stall snapshot', async (t) => {
  const dataDir = tmpdir(t);
  const tokens = path.join(dataDir, 'mcp-managed-tokens');
  fs.mkdirSync(tokens);
  fs.writeFileSync(path.join(tokens, 'client.token'), 'tok');
  const busySince = new Date(Date.now() - 90_000).toISOString();
  fs.writeFileSync(path.join(dataDir, 'supervisor-state.json'), JSON.stringify({ state: 'running', childPid: 77, busy: 'blocked', busySince }));
  fs.writeFileSync(path.join(dataDir, 'supervisor-stall-latest.json'), JSON.stringify({
    at: new Date().toISOString(), childPid: 77, reason: 'busy:blocked', summary: 'stall-snapshot reason=busy:blocked pid=77 main=S/futex_wait_queue',
  }));
  const server = await fakeServer(() => ({ status: 503 }));
  t.after(server.close);
  const run = await runBridge({ CRETLI_MCP_URL: server.url, CRETLI_MCP_CACHE_DIR: tmpdir(t), CRETLI_MCP_RETRY_MS: '1000',
    CRETLI_MCP_TOKEN_FILE: path.join(tokens, 'client.token') }, [{ jsonrpc: '2.0', id: 5, method: 'tools/call', params: {} }]);
  assert.equal(run.lines.length, 1);
  const { message } = run.lines[0].error;
  assert.match(message, /^Cretli returned HTTP 503 — Cretli server is running but its event loop is blocked for \d+ s \(since /);
  assert.match(message, /last snapshot: stall-snapshot reason=busy:blocked pid=77 main=S\/futex_wait_queue$/);
});

test('errors carry no supervisor note when the server is not busy or the snapshot is for another child', async (t) => {
  const dataDir = tmpdir(t);
  const statePath = path.join(dataDir, 'supervisor-state.json');
  fs.writeFileSync(statePath, JSON.stringify({ state: 'running', childPid: 1, busy: null }));
  const server = await fakeServer(() => ({ status: 503 }));
  t.after(server.close);
  const env = { CRETLI_MCP_URL: server.url, CRETLI_MCP_CACHE_DIR: tmpdir(t), CRETLI_MCP_RETRY_MS: '1000', CRETLI_SUPERVISOR_STATE_FILE: statePath };
  const call = [{ jsonrpc: '2.0', id: 6, method: 'tools/call', params: {} }];
  assert.equal((await runBridge(env, call)).lines[0].error.message, 'Cretli returned HTTP 503');
  fs.writeFileSync(statePath, JSON.stringify({ state: 'crash_loop', childPid: 2 }));
  fs.writeFileSync(path.join(dataDir, 'supervisor-stall-latest.json'), JSON.stringify({ at: new Date().toISOString(), childPid: 1, summary: 'old child' }));
  assert.equal((await runBridge(env, call)).lines[0].error.message, 'Cretli returned HTTP 503 — Cretli supervisor state: crash_loop');
});
