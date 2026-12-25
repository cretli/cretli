import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../app_front/features/chat/services/chatOpenHydration.js', import.meta.url), 'utf8')
  .replace(/^import\b[\s\S]*?;\s*/gm, '').replace(/^export /gm, '');

for (const transport of ['sdk', 'codex', 'claude', 'opencode', 'openrouter']) {
  test(`empty ${transport} history uses only a supported API fallback`, async () => {
    let apiCalls = 0;
    let completed = false;
    const steps = [];
    const context = vm.createContext({
      api: { getChatSdkMessages: async () => { apiCalls++; return { ok: true, formatted: '' }; } },
      readSdkChatHistoryStateAsync: async () => { steps.push('local'); return null; },
      preloadMarkdownEngine: () => { steps.push('markdown'); return new Promise(() => {}); },
      setTimeout: () => assert.fail('an empty cache must not wait for markdown'),
      hydrateSdkRichViewFromLocalCache: async () => ({ hydratedRecords: [], structuredReplayDone: false }),
      shouldArmCachedHistorySyncIndicator: () => false,
      shouldLogColdBootCachedRender: () => false,
      chatShell: {},
      captureHydrationHttpBoundary: () => ({}),
      pullChatHistoryFromServer: async () => { steps.push('server'); return { headSeq: 0, events: [] }; },
      isHydrationHttpBoundaryCurrent: () => true,
      CHAT_HISTORY_INITIAL_TAIL: 100,
      waitForHistoryReplaySettled: async () => {},
      clearSdkOpenTerminalHydrating: () => {},
      chatHost: {
        chatTransport: { completeSdkHistoryHydration: () => { completed = true; } },
        ensureChatConnection: () => {},
      },
      updateAwaitingInput: () => {},
      renderChatTerminalState: () => {},
      armOlderSdkHistory: () => {},
      refreshRelatedChatHistoryLinks: () => {},
    });
    vm.runInContext(source, context);
    await context.hydrateOpenedChat({ id: 'empty-chat', agentTransport: transport });
    assert.deepEqual(steps, ['markdown', 'local', 'server']);
    assert.equal(apiCalls, transport === 'sdk' ? 1 : 0);
    assert.equal(completed, true, 'empty history still finishes hydration');
  });
}

test('live prompt sent during empty-chat hydration is not duplicated by plain-buffer fallback', async () => {
  const restored = [];
  let idbReads = 0;
  const chat = {
    id: 'new-chat-1',
    agentTransport: 'antigravity',
    _buffer: '',
    _sdkRichView: {
      setHistoryLoading: () => {},
      appendRestoredPlainBuffer: (text) => { restored.push(text); },
    },
  };
  const context = vm.createContext({
    api: { getChatSdkMessages: async () => ({ ok: true, formatted: '' }) },
    readSdkChatHistoryStateAsync: async () => null,
    preloadMarkdownEngine: async () => null,
    setTimeout,
    hydrateSdkRichViewFromLocalCache: async () => ({ hydratedRecords: [], structuredReplayDone: false }),
    shouldArmCachedHistorySyncIndicator: () => false,
    shouldLogColdBootCachedRender: () => false,
    chatShell: {},
    captureHydrationHttpBoundary: () => ({}),
    pullChatHistoryFromServer: async () => {
      // Simulate sendPromptWhenChatReady appending an optimistic prompt while HTTP history is in flight.
      chat._sdkLiveDuringHydration = true;
      chat._buffer = '\n> Hello from new chat modal\n[Screenshot: /tmp/shot.jpg]\n';
      return { headSeq: 0, events: [] };
    },
    isHydrationHttpBoundaryCurrent: () => true,
    CHAT_HISTORY_INITIAL_TAIL: 100,
    CHAT_BUFFER_MAX: 200000,
    CHAT_BUFFER_LOCALSTORAGE_PREFIX: 'cretli:',
    hydrateChatBuffer: async () => {
      idbReads += 1;
      return chat._buffer;
    },
    stripAnsi: (s) => String(s || ''),
    t: (k) => k,
    waitForHistoryReplaySettled: async () => {},
    clearSdkOpenTerminalHydrating: () => {},
    chatHost: {
      chatTransport: { completeSdkHistoryHydration: () => {} },
      ensureChatConnection: () => {},
    },
    updateAwaitingInput: () => {},
    renderChatTerminalState: () => {},
    armOlderSdkHistory: () => {},
    refreshRelatedChatHistoryLinks: () => {},
  });
  vm.runInContext(source, context);
  await context.hydrateOpenedChat(chat);
  assert.equal(restored.length, 0, 'must not replay live prompt through appendRestoredPlainBuffer');
  assert.equal(idbReads, 0, 'must not read IDB plain buffer after live activity started');
});

test('pre-existing plain buffer still restores when no live prompt arrived during hydration', async () => {
  const restored = [];
  const chat = {
    id: 'legacy-plain-chat',
    agentTransport: 'antigravity',
    _buffer: '\n> Saved question\nSaved answer\n',
    _sdkRichView: {
      setHistoryLoading: () => {},
      appendRestoredPlainBuffer: (text) => { restored.push(text); },
    },
  };
  const context = vm.createContext({
    api: { getChatSdkMessages: async () => ({ ok: true, formatted: '' }) },
    readSdkChatHistoryStateAsync: async () => null,
    preloadMarkdownEngine: async () => null,
    setTimeout,
    hydrateSdkRichViewFromLocalCache: async () => ({ hydratedRecords: [], structuredReplayDone: false }),
    shouldArmCachedHistorySyncIndicator: () => false,
    shouldLogColdBootCachedRender: () => false,
    chatShell: {},
    captureHydrationHttpBoundary: () => ({}),
    pullChatHistoryFromServer: async () => ({ headSeq: 0, events: [] }),
    isHydrationHttpBoundaryCurrent: () => true,
    CHAT_HISTORY_INITIAL_TAIL: 100,
    CHAT_BUFFER_MAX: 200000,
    CHAT_BUFFER_LOCALSTORAGE_PREFIX: 'cretli:',
    hydrateChatBuffer: async () => '',
    stripAnsi: (s) => String(s || ''),
    t: (k) => k,
    waitForHistoryReplaySettled: async () => {},
    clearSdkOpenTerminalHydrating: () => {},
    chatHost: {
      chatTransport: { completeSdkHistoryHydration: () => {} },
      ensureChatConnection: () => {},
    },
    updateAwaitingInput: () => {},
    renderChatTerminalState: () => {},
    armOlderSdkHistory: () => {},
    refreshRelatedChatHistoryLinks: () => {},
  });
  vm.runInContext(source, context);
  await context.hydrateOpenedChat(chat);
  assert.deepEqual(restored, ['\n> Saved question\nSaved answer\n']);
});
