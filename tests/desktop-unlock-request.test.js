import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDesktopUnlockRequests } from '../lib/desktop/unlock-request.js';

function fakeAdmin(calls, { error = false } = {}) {
  let n = 0;
  return {
    admin: {
      tools: [{
        name: 'admin_shell',
        async handler(args, ctx) {
          calls.push({ args, chatId: ctx.session.chatId });
          n += 1;
          return error ? { isError: true } : { structuredContent: { id: `consent-${n}` } };
        },
      }],
    },
  };
}

function fakeStore(rows) {
  return { list: (chatId) => rows.filter((row) => row.chatId === chatId) };
}

test('unlock request signs the exact loginctl command for the verified display in the given chat', async () => {
  const calls = [];
  const rows = [];
  const requests = createDesktopUnlockRequests({
    probe: async () => ({ uid: 1000, id: 'c2' }),
    registry: fakeAdmin(calls),
    widgets: () => fakeStore(rows),
    now: () => 1_700_000_000_000,
  });
  rows.push({ id: 'w1', chatId: 'chat-1', type: 'consent', state: 'live', props: { kind: 'admin_run', consent_id: 'consent-1' } });
  const result = await requests.request('chat-1');
  assert.deepEqual(result, { id: 'consent-1', widgetId: 'w1', chatId: 'chat-1' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].chatId, 'chat-1');
  assert.equal(calls[0].args.cwd, '/');
  assert.match(calls[0].args.command, /\/usr\/bin\/loginctl unlock-session c2$/);
  assert.match(calls[0].args.command, /-lt 1700000300\n/);

  // A second tap while the card still waits shows the same card instead of a new request.
  const again = await requests.request('chat-1');
  assert.equal(again.reused, true);
  assert.equal(calls.length, 1);

  rows[0].state = 'done';
  await requests.request('chat-1');
  assert.equal(calls.length, 2);
});

test('unlock request refuses a bad chat, an unlocked screen and a failed Admin ticket', async () => {
  const calls = [];
  const unlocked = createDesktopUnlockRequests({ probe: async () => null, registry: fakeAdmin(calls), widgets: () => fakeStore([]) });
  await assert.rejects(unlocked.request('../x'), { code: 'unlock-chat-required', status: 400 });
  await assert.rejects(unlocked.request('chat-1'), { code: 'unlock-unavailable', status: 409 });
  assert.equal(calls.length, 0);

  const failing = createDesktopUnlockRequests({ probe: async () => ({ uid: 1000, id: 'c2' }), registry: fakeAdmin(calls, { error: true }), widgets: () => fakeStore([]) });
  await assert.rejects(failing.request('chat-1'), { code: 'admin-unavailable', status: 503 });
});
