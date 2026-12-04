import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { createMcpServer } from '../lib/mcp/mcp-service.js';
import { loadMcpDocument } from '../lib/persist/mcp-persist.js';
import {
  MCP_SERVER_LOG_MAX_BYTES,
  MCP_SERVER_LOG_STDERR_BUDGET,
  MCP_SERVER_LOG_STDERR_WINDOW_MS,
  appendMcpServerLog,
  attachMcpStderr,
  clearMcpServerLog,
  getMcpServerRuntimeState,
  maskMcpLogText,
  mcpServerLogPath,
  readMcpServerLog,
  recordMcpServerEvent,
  resetMcpServerLogForTests,
} from '../lib/mcp/mcp-server-log.js';

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('masking: stored secrets, bearer tokens, OAuth codes and token parameters', async () => {
  await createMcpServer({
    name: 'Masked',
    transport: 'stdio',
    harnesses: ['claude'],
    connection: { command: 'node' },
    secrets: { API_KEY: 'very-secret-api-key-123' },
  }, loadMcpDocument().revision);
  const masked = maskMcpLogText([
    'using key very-secret-api-key-123',
    'Authorization: Bearer abc.def.ghi',
    'GET /callback?code=4/0AbCdEf&state=xyz',
    'refresh_token=rt-123 access_token: at-456',
    '{"client_secret":"cs-789"}',
    'exit code: 1',
  ].join('\n'));
  assert.doesNotMatch(masked, /very-secret-api-key-123|abc\.def\.ghi|4\/0AbCdEf|rt-123|at-456|cs-789/);
  assert.match(masked, /Bearer \*\*\*/);
  assert.match(masked, /code=\*\*\*&state=xyz/);
  assert.match(masked, /exit code: 1/, 'an error code is not an OAuth code');
});

test('stderr is captured line by line, masked on disk and level-guessed', async () => {
  resetMcpServerLogForTests();
  const stream = new PassThrough();
  attachMcpStderr('stderr-srv', stream);
  stream.write('starting server\nWARN slow ');
  stream.write('disk\nError: token=leaked-value rejected\npartial');
  stream.end();
  await tick();
  const { entries } = readMcpServerLog('stderr-srv');
  assert.deepEqual(entries.map((row) => row.message), ['starting server', 'WARN slow disk', 'Error: token=*** rejected', 'partial']);
  assert.deepEqual(entries.map((row) => row.level), ['info', 'warn', 'error', 'info']);
  assert.ok(entries.every((row) => row.source === 'stderr'));
  const onDisk = fs.readFileSync(mcpServerLogPath('stderr-srv'), 'utf8');
  assert.doesNotMatch(onDisk, /leaked-value/);
  assert.equal(readMcpServerLog('stderr-srv', { level: 'warn' }).entries.length, 2, 'level is a minimum');
  assert.equal(readMcpServerLog('stderr-srv', { q: 'SLOW' }).entries.length, 1, 'search ignores case');
  const lastSeq = entries[1].seq;
  assert.equal(readMcpServerLog('stderr-srv', { afterSeq: lastSeq }).entries.length, 2, 'afterSeq returns only newer lines');
});

test('stderr over budget is dropped and summarized in the next window', async () => {
  resetMcpServerLogForTests();
  let now = 1_000_000;
  const stream = new PassThrough();
  attachMcpStderr('noisy-srv', stream, { now: () => now });
  stream.write(`${Array.from({ length: MCP_SERVER_LOG_STDERR_BUDGET + 25 }, (_, i) => `line ${i}`).join('\n')}\n`);
  await tick();
  assert.equal(readMcpServerLog('noisy-srv', { limit: 500 }).entries.length, MCP_SERVER_LOG_STDERR_BUDGET);
  now += MCP_SERVER_LOG_STDERR_WINDOW_MS;
  stream.write('after\n');
  await tick();
  const tail = readMcpServerLog('noisy-srv', { limit: 2 }).entries;
  assert.match(tail[0].message, /^25 stderr line\(s\) dropped/);
  assert.equal(tail[1].message, 'after');
});

test('file rotates at the size cap and the tail survives a restart', () => {
  resetMcpServerLogForTests();
  const file = mcpServerLogPath('rot-srv');
  const big = 'x'.repeat(1500);
  const lines = Math.ceil(MCP_SERVER_LOG_MAX_BYTES / 1500) + 5;
  for (let i = 0; i < lines; i += 1) appendMcpServerLog('rot-srv', { message: `${i} ${big}` });
  assert.ok(fs.existsSync(`${file}.1`), 'one generation rotated');
  assert.ok(fs.statSync(file).size < MCP_SERVER_LOG_MAX_BYTES);
  resetMcpServerLogForTests();
  const reloaded = readMcpServerLog('rot-srv', { limit: 500 }).entries;
  assert.ok(reloaded.length > 0);
  assert.match(reloaded[reloaded.length - 1].message, new RegExp(`^${lines - 1} `));
  clearMcpServerLog('rot-srv');
  assert.equal(fs.existsSync(file) || fs.existsSync(`${file}.1`), false);
});

test('lifecycle events keep pid, last connect, last exit and last error', () => {
  resetMcpServerLogForTests();
  recordMcpServerEvent('life-srv', 'connected', { message: 'Connected in 12 ms', durationMs: 12, pid: 4242 });
  let state = getMcpServerRuntimeState('life-srv');
  assert.equal(state.pid, 4242);
  assert.equal(state.lastConnectMs, 12);
  recordMcpServerEvent('life-srv', 'exit', { level: 'error', message: 'Process 4242 exited with status 1', code: 1 });
  state = getMcpServerRuntimeState('life-srv');
  assert.equal(state.pid, 0);
  assert.equal(state.lastExit?.code, 1);
  assert.equal(state.lastError?.event, 'exit');
  // After a restart the last error is recovered from the file.
  resetMcpServerLogForTests();
  assert.equal(getMcpServerRuntimeState('life-srv').lastError?.event, 'exit');
});

test('F1: stderr errors and failed catalog refreshes do not become connect failures', async () => {
  resetMcpServerLogForTests();
  const { diagnoseMcpServer } = await import('../lib/mcp/mcp-availability.js');
  const def = { id: 'diag-srv', name: 'D', kind: 'external', enabled: true, scope: 'all', harnesses: ['claude'], transport: 'stdio', connection: { command: 'node' } };
  recordMcpServerEvent('diag-srv', 'connected', { message: 'Connected in 5 ms', durationMs: 5, pid: 11 });
  const stream = new PassThrough();
  attachMcpStderr('diag-srv', stream);
  stream.write('Error: file not found\n');
  await tick();
  recordMcpServerEvent('diag-srv', 'catalog_refresh', { level: 'error', message: 'Tool catalog refresh failed: timeout' });
  const state = getMcpServerRuntimeState('diag-srv');
  assert.equal(state.lastError?.event, 'catalog_refresh', 'the header still shows the last error line');
  assert.equal(state.lastConnectError, null);
  assert.equal(diagnoseMcpServer(def, { runtime: state }).code, 'ok');
});

test('F1: after a restart, a connect line that followed an auth failure keeps the server healthy', async () => {
  resetMcpServerLogForTests();
  const { diagnoseMcpServer } = await import('../lib/mcp/mcp-availability.js');
  const def = { id: 'hyd-srv', name: 'H', kind: 'external', enabled: true, scope: 'all', harnesses: ['claude'], transport: 'stdio', connection: { command: 'node' } };
  recordMcpServerEvent('hyd-srv', 'auth_failed', { level: 'error', message: 'Authorization failed: HTTP 401' });
  await new Promise((resolve) => setTimeout(resolve, 5));
  recordMcpServerEvent('hyd-srv', 'connected', { message: 'Connected in 9 ms', durationMs: 9, pid: 77 });
  resetMcpServerLogForTests(); // simulated restart: state comes back from disk only
  const restored = getMcpServerRuntimeState('hyd-srv');
  assert.ok(restored.lastConnectAt, 'lastConnectAt is rehydrated');
  assert.equal(restored.lastConnectMs, 9);
  assert.equal(restored.pid, 0, 'no pid from a previous process');
  assert.equal(restored.lastConnectError, null, 'the later connect superseded the failure');
  assert.equal(diagnoseMcpServer(def, { runtime: restored }).code, 'ok');

  // Failure after the connect, then restart: still failing.
  recordMcpServerEvent('hyd-srv', 'exit', { level: 'error', message: 'Process 77 exited with status 2', code: 2, pid: 77 });
  resetMcpServerLogForTests();
  const again = getMcpServerRuntimeState('hyd-srv');
  assert.equal(again.lastExit?.code, 2);
  assert.equal(diagnoseMcpServer(def, { runtime: again }).code, 'process_exited');
});

test('F2: inner values of JSON-stored OAuth secrets are masked', async () => {
  const tokens = JSON.stringify({ access_token: 'ya29.inner-access-token', refresh_token: '1//inner-refresh-token', token_type: 'Bearer', expires_in: 3599 });
  const client = JSON.stringify({ client_id: 'client-id-123456', client_secret: 'inner-client-secret' });
  await createMcpServer({
    name: 'OAuth blobs',
    transport: 'stdio',
    harnesses: ['claude'],
    connection: { command: 'node' },
    secrets: { oauth_tokens: tokens, oauth_client: client },
  }, loadMcpDocument().revision);
  const masked = maskMcpLogText('got ya29.inner-access-token and 1//inner-refresh-token; secret inner-client-secret; type Bearer');
  assert.doesNotMatch(masked, /inner-access-token|inner-refresh-token|inner-client-secret/);
  assert.match(masked, /type Bearer$/, 'non-secret JSON fields (token_type) are not treated as secrets');
  const { listAllMcpSecretValues } = await import('../lib/mcp/mcp-secrets.js');
  assert.ok(!listAllMcpSecretValues().includes('Bearer'));
});

test('F3: a secret straddling the clip boundary of an over-long stderr line never leaks', async () => {
  resetMcpServerLogForTests();
  await createMcpServer({
    name: 'Long line',
    transport: 'stdio',
    harnesses: ['claude'],
    connection: { command: 'node' },
    secrets: { LONG_KEY: 'boundary-secret-ABCDEFGHIJ' },
  }, loadMcpDocument().revision);
  const stream = new PassThrough();
  attachMcpStderr('long-srv', stream);
  // The secret starts just before the 2000-char clip and arrives split over two chunks.
  const head = 'x'.repeat(1990);
  stream.write(`${head}boundary-sec`);
  stream.write('ret-ABCDEFGHIJ tail\nnext line\n');
  // An unterminated line longer than the mask window: its head is kept, the rest until the newline dropped.
  stream.write(`${'y'.repeat(70 * 1024)}boundary-secret-ABCDEFGHIJ`);
  stream.write(' still the same line\nafter\n');
  await tick();
  const { entries } = readMcpServerLog('long-srv');
  const messages = entries.map((row) => row.message);
  assert.ok(messages.every((m) => !/boundary-sec|ABCDEFGHIJ/.test(m)), 'no part of the secret is stored');
  // The line is 2021 original characters: clipped at original position 2000, the secret crossing it is masked.
  assert.equal(messages[0], `${head}*** […]`, 'masked across the chunk boundary before clipping');
  assert.ok(messages[2].length <= 2000 + 4 && messages[2].endsWith('[…]'), 'over-long line clipped after masking');
  assert.deepEqual(messages.slice(1).map((m) => m.slice(0, 5)), ['next ', 'yyyyy', 'after']);
  assert.doesNotMatch(fs.readFileSync(mcpServerLogPath('long-srv'), 'utf8'), /boundary-sec|ABCDEFGHIJ/);
});

test('F4: escaped JSON, JSON Authorization, URL userinfo and cookies are masked', () => {
  const masked = maskMcpLogText([
    '{"body":"{\\"access_token\\":\\"esc-token-1\\",\\"x\\":1}"}',
    '{"Authorization": "Token raw-auth-2", "Cookie": "sid=cookie-3"}',
    'connecting to https://alice:url-pass-4@db.example.com/x',
    'Set-Cookie: session=cookie-5; Path=/',
    'Cookie: a=cookie-6',
  ].join('\n'));
  assert.doesNotMatch(masked, /esc-token-1|raw-auth-2|cookie-3|url-pass-4|alice|cookie-5|cookie-6/);
  assert.match(masked, /https:\/\/\*\*\*:\*\*\*@db\.example\.com/);
});

test('F7: lines for a deleted server are dropped, not re-created', () => {
  resetMcpServerLogForTests();
  recordMcpServerEvent('gone-srv', 'connected', { message: 'Connected', pid: 5 });
  clearMcpServerLog('gone-srv');
  // The process exit arrives after the delete.
  recordMcpServerEvent('gone-srv', 'exit', { level: 'error', message: 'Process 5 exited with status 1', code: 1, pid: 5 });
  appendMcpServerLog('gone-srv', { message: 'late stderr' });
  assert.equal(fs.existsSync(mcpServerLogPath('gone-srv')), false);
  assert.equal(readMcpServerLog('gone-srv').entries.length, 0);
  assert.equal(getMcpServerRuntimeState('gone-srv').lastError, null);
});

/**
 * Run `fn` with every log timestamp pinned to one millisecond.
 * @param {() => void} fn
 */
function sameMillisecond(fn) {
  const original = Date.prototype.toISOString;
  Date.prototype.toISOString = () => '2026-11-28T10:00:00.000Z';
  try {
    fn();
  } finally {
    Date.prototype.toISOString = original;
  }
}

test('F1-tie: failure and success in the same millisecond resolve by order, live and after a restart', async () => {
  const { diagnoseMcpServer } = await import('../lib/mcp/mcp-availability.js');
  const def = (id) => ({ id, name: id, kind: 'external', enabled: true, scope: 'all', harnesses: ['claude'], transport: 'stdio', connection: { command: 'node' } });
  resetMcpServerLogForTests();
  // Failure, then success: healthy.
  sameMillisecond(() => {
    recordMcpServerEvent('tie-a', 'auth_failed', { level: 'error', message: 'Authorization failed: HTTP 401' });
    recordMcpServerEvent('tie-a', 'connected', { message: 'Connected', durationMs: 3, pid: 1 });
  });
  // Success, then failure: failing.
  sameMillisecond(() => {
    recordMcpServerEvent('tie-b', 'connected', { message: 'Connected', durationMs: 3, pid: 2 });
    recordMcpServerEvent('tie-b', 'connect_failed', { level: 'error', message: 'Connect failed: ECONNREFUSED' });
  });
  // Success, then a failing exit: failing.
  sameMillisecond(() => {
    recordMcpServerEvent('tie-c', 'connected', { message: 'Connected', durationMs: 3, pid: 3 });
    recordMcpServerEvent('tie-c', 'exit', { level: 'error', message: 'Process 3 exited with status 1', code: 1, pid: 3 });
  });
  // A failing exit, then a reconnect: healthy.
  sameMillisecond(() => {
    recordMcpServerEvent('tie-d', 'exit', { level: 'error', message: 'Process 4 exited with status 1', code: 1, pid: 4 });
    recordMcpServerEvent('tie-d', 'connected', { message: 'Connected', durationMs: 3, pid: 5 });
  });
  const expected = { 'tie-a': 'ok', 'tie-b': 'connect_failed', 'tie-c': 'process_exited', 'tie-d': 'ok' };
  const diagnose = (id) => diagnoseMcpServer(def(id), { runtime: getMcpServerRuntimeState(id) }).code;
  for (const [id, code] of Object.entries(expected)) assert.equal(diagnose(id), code, `live ${id}`);
  resetMcpServerLogForTests(); // restart: the state is replayed from disk in file order
  for (const [id, code] of Object.entries(expected)) assert.equal(diagnose(id), code, `after restart ${id}`);
});

test('F3-window: a partial secret cut at the mask window never shifts into the stored text', async () => {
  resetMcpServerLogForTests();
  const secretA = `A-window-secret-${'q'.repeat(1024 - 16)}`;
  const secretB = 'boundary-secret-ABCDEFGHIJ';
  assert.equal(secretA.length, 1024);
  await createMcpServer({
    name: 'Window',
    transport: 'stdio',
    harnesses: ['claude'],
    connection: { command: 'node' },
    secrets: { WINDOW_A: secretA, WINDOW_B: secretB },
  }, loadMcpDocument().revision);
  // The reviewer's case: A x63, then 1014 'x', so B starts at 65526 and the window keeps only "boundary-s".
  const line = `${secretA.repeat(63)}${'x'.repeat(1014)}${secretB} tail`;
  assert.equal(line.indexOf(secretB), 65526);

  const direct = appendMcpServerLog('window-direct', { message: line });
  assert.ok(direct);
  assert.doesNotMatch(direct.message, /boundary|A-window-secret|qqqq/);
  assert.ok(direct.message.endsWith('[…]'));
  assert.ok(direct.message.length <= 2000 + 4);

  const stream = new PassThrough();
  attachMcpStderr('window-stderr', stream);
  stream.write(line);
  stream.write('\nnext\n');
  await tick();
  const stored = readMcpServerLog('window-stderr').entries.map((row) => row.message);
  assert.equal(stored.length, 2);
  assert.ok(stored.every((m) => !/boundary|A-window-secret|qqqq/.test(m)));
  assert.equal(stored[1], 'next');
  for (const id of ['window-direct', 'window-stderr']) {
    assert.doesNotMatch(fs.readFileSync(mcpServerLogPath(id), 'utf8'), /boundary|A-window-secret/);
  }
});

test('masking keeps text outside redaction ranges intact and merges overlapping matches', () => {
  assert.equal(maskMcpLogText('{"Authorization": "Bearer abc.def"} ok'), '{"Authorization": "***"} ok');
  assert.equal(maskMcpLogText('plain text, no secrets'), 'plain text, no secrets');
});

test('deleted-server tombstones are bounded', () => {
  resetMcpServerLogForTests();
  for (let i = 0; i < 1100; i += 1) clearMcpServerLog(`tomb-${i}`);
  // The oldest ids were evicted and may log again; the newest are still suppressed.
  assert.ok(appendMcpServerLog('tomb-0', { message: 'old id logs again' }));
  assert.equal(appendMcpServerLog('tomb-1099', { message: 'still deleted' }), null);
});
