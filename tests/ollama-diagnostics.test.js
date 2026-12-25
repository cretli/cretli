import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { ollamaResponseStats, recordOllamaCall, ollamaDiagnostics, parseGpuUsage } from '../lib/ollama-diagnostics.js';
import { generateOllamaTitle } from '../lib/ollama-title.js';

test('server response average ignores failures across models', () => {
  assert.deepEqual(ollamaResponseStats(), { successful: 0, averageMs: null });
  recordOllamaCall('first', 100);
  recordOllamaCall('second', 200);
  recordOllamaCall('first', 600, 'timeout');
  assert.deepEqual(ollamaResponseStats(), { successful: 2, averageMs: 150 });
});

test('GPU readings ignore invalid rows and missing readings', () => {
  assert.deepEqual(parseGpuUsage('32, 500, 8192\nN/A, 0, 0\n101, 2, 1'), [
    { percent: 32, usedMiB: 500, totalMiB: 8192 },
  ]);
  assert.deepEqual(parseGpuUsage(''), []);
});

test('diagnostics isolate model statistics and retain no error or prompt text', async (t) => {
  const model = 'local:7b';
  let offline = false;
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (offline) throw new Error('private');
    if (url.endsWith('/show')) return Response.json({ capabilities: ['completion'] });
    if (url.endsWith('/chat')) return Response.json({ message: { content: 'private' } });
    return Response.json({ models: [{ name: model }] });
  });
  const input = { model, prompt: 'private' };
  await generateOllamaTitle(input);
  assert.equal((await ollamaDiagnostics(model)).loaded, true);
  offline = true;
  await assert.rejects(generateOllamaTitle(input), /private/);
  const result = await ollamaDiagnostics(model);
  assert.equal(result.online, false);
  assert.equal(result.stats.calls, 2);
  assert.equal(result.stats.failures, 1);
  assert.equal(result.stats.lastError, 'connection');
  assert.ok(result.stats.lastMs >= 0);
  assert.equal(JSON.stringify(result).includes('private'), false);
  assert.equal((await ollamaDiagnostics('other')).stats, null);
});

test('slowdown uses only successful reply calls on the same model', () => {
  for (let i = 0; i < 10; i++) recordOllamaCall('sample', 2000, '', 'quick-replies');
  recordOllamaCall('sample', 50000, 'timeout', 'quick-replies');
  recordOllamaCall('sample', 50000, '', 'archive-local');
  for (let i = 0; i < 10; i++) recordOllamaCall('sample', 3100, '', 'quick-replies');
  assert.deepEqual(ollamaResponseStats().slowdown, { before: 2000, after: 3100 });
  recordOllamaCall('another', 6000, '', 'quick-replies');
  assert.equal(ollamaResponseStats().slowdown, undefined);
});

test('only quick replies retry a token loop once within the same deadline', async t => {
  const model = 'loop:4b';
  const signal = AbortSignal.timeout(5000);
  const input = { model, signal, feature: 'quick-replies', prompt: 'example' };
  const loop = 'prediction aborted, token repeat limit reached';
  const calls = [];
  let failures = [loop];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.endsWith('/show')) return Response.json({ capabilities: ['completion'] });
    if (!url.endsWith('/chat')) return Response.json({ models: [{ name: model }] });
    assert.equal(init.signal, signal);
    calls.push(JSON.parse(init.body));
    return failures.length ? Response.json({ error: failures.shift() }, { status: 500 })
      : Response.json({ message: { content: '["Check"]' } });
  });
  assert.equal(await generateOllamaTitle(input), '["Check"]');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].options.repeat_penalty, undefined);
  assert.equal(calls[1].options.repeat_penalty, 1.3);
  assert.equal(calls[1].model, model);
  failures = [loop, loop];
  await assert.rejects(generateOllamaTitle(input), /HTTP 500/);
  assert.equal(calls.length, 4);
  failures = ['other'];
  await assert.rejects(generateOllamaTitle(input), /HTTP 500/);
  assert.equal(calls.length, 5);
  failures = [loop];
  await assert.rejects(generateOllamaTitle({ ...input, feature: 'archive-local' }), /HTTP 500/);
  assert.equal(calls.length, 6);
  assert.equal(calls[5].options.repeat_penalty, undefined);
});
