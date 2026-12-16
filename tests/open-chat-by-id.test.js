import test from 'node:test';
import assert from 'node:assert/strict';

import { createChatByIdOpener } from '../app_front/features/chat/openChatById.js';

function setup({ live = [], archive = [], liveOnServer = [] } = {}) {
  const state = { chats: live.map((id) => ({ id })), active: 'current', missing: [], catalog: [] };
  const open = createChatByIdOpener({
    getChats: () => state.chats,
    getActiveChatId: () => state.active,
    adoptArchived: (id) => {
      if (!state.catalog.includes(id)) return null;
      state.chats.push({ id });
      return { id };
    },
    refreshArchive: async () => { state.catalog = archive; },
    loadLiveChats: async (id) => { if (liveOnServer.includes(id)) state.chats.push({ id }); },
    onMissing: (id) => state.missing.push(id),
  });
  const run = (id) => open(id, () => { state.active = id; });
  return { state, run };
}

test('a listed chat is selected synchronously', () => {
  const { state, run } = setup({ live: ['a'] });
  assert.equal(run('a'), true);
  assert.equal(state.active, 'a');
});

test('an archived chat is loaded and selected', async () => {
  const { state, run } = setup({ archive: ['old'] });
  assert.equal(await run('old'), true);
  assert.equal(state.active, 'old');
  assert.deepEqual(state.missing, []);
});

test('a live chat absent from the list comes from the server list', async () => {
  const { state, run } = setup({ liveOnServer: ['new'] });
  assert.equal(await run('new'), true);
  assert.equal(state.active, 'new');
});

test('an unknown chat is reported and the view stays', async () => {
  const { state, run } = setup();
  assert.equal(await run('gone'), false);
  assert.equal(state.active, 'current');
  assert.deepEqual(state.missing, ['gone']);
});

test('a slow load does not steal the view from a newer choice', async () => {
  const { state, run } = setup({ archive: ['old'] });
  const pending = run('old');
  state.active = 'other';
  assert.equal(await pending, false);
  assert.equal(state.active, 'other');
});

test('only the latest of two requests is selected', async () => {
  const { state, run } = setup({ archive: ['one', 'two'] });
  const first = run('one');
  const second = run('two');
  assert.equal(await first, false);
  assert.equal(await second, true);
  assert.equal(state.active, 'two');
});
