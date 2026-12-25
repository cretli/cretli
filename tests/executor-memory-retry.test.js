import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { openWithMemoryRetry } from '../lib/executor-memory-retry.ts';
import { ExecutorLaunchDeniedError } from '../lib/executor-launch-gate.js';

const denied = new ExecutorLaunchDeniedError({ hostAvailableBytes: 4 * 2 ** 30, label: 'private-cli' });
const running = () => false;

test('launches once after memory recovers', async () => {
  let tries = 0;
  const client = await openWithMemoryRetry(() => {
    if (++tries < 3) throw denied;
    return 'ready';
  }, new AbortController().signal, running, 'Codex', [1, 1]);
  assert.equal(tries, 3);
  assert.equal(client, 'ready');
});

test('exhaustion reports available memory without the command', async () => {
  let tries = 0;
  await assert.rejects(openWithMemoryRetry(() => {
    tries++;
    throw denied;
  }, new AbortController().signal, running, 'Codex', [1]), error =>
    error.code === denied.code && error.message.includes('4 GiB') && error.message.includes('Codex') && !error.message.includes('private-cli'));
  assert.equal(tries, 2);
});

test('abort interrupts memory backoff and other failures are never retried', async () => {
  const controller = new AbortController();
  let tries = 0;
  const waiting = openWithMemoryRetry(() => { tries++; throw denied; }, controller.signal, running, 'Codex');
  controller.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  assert.equal(tries, 1);
  await assert.rejects(openWithMemoryRetry(() => { tries++; throw new Error('other'); },
    new AbortController().signal, running, 'Codex', [1]), /other/);
  assert.equal(tries, 2);
});
