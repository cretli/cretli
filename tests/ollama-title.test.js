import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { listLocalOllamaModels } from '../lib/ollama-title.js';
import { resolveTitleProvider } from '../lib/chat-title-providers.js';
import { createQuickReplySuggestionService, resolveQuickReplyProvider } from '../lib/chat-quick-reply-suggestions.js';

test('Ollama accepts installed local models only and shares the selected model with replies', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.redirect, 'error');
    assert.equal(url.startsWith('http://127.0.0.1:11434/api/'), true);
    if (url.endsWith('/tags')) return Response.json({ models: [
      { name: 'local:7b' }, { name: 'vectors' }, { name: 'remote:cloud' }, { name: 'alias', remote_host: 'example.com' },
    ] });
    if (url.endsWith('/show')) {
      const { model } = JSON.parse(options.body);
      return Response.json({ capabilities: [model === 'vectors' ? 'embedding' : 'completion'] });
    }
    assert.equal(url.endsWith('/chat'), true);
    assert.equal(options.headers.Authorization, undefined);
    calls.push(JSON.parse(options.body));
    return Response.json({ message: { content: 'Local title' } });
  });
  assert.deepEqual(await listLocalOllamaModels(), [{ id: 'local:7b', label: 'local:7b' }]);
  const settings = { autoTitle: { provider: 'ollama', model: 'local:7b' },
    chatQuickReplies: { aiSuggestions: { provider: 'inherit' } } };
  for (const picked of [resolveTitleProvider(null, settings), resolveQuickReplyProvider(settings)]) {
    assert.equal(picked.model, 'local:7b');
    assert.equal(picked.adapter.autoPick, false);
    assert.equal(await picked.adapter.generate({ model: picked.model, prompt: 'test', feature: 'quick-replies', maxOutputTokens: 321 }), 'Local title');
    await assert.rejects(picked.adapter.generate({ model: 'alias', prompt: 'private' }), /unavailable/);
  }
  assert.equal(calls.length, 2);
  assert.equal(calls[0].format, 'json');
  assert.equal(calls[0].options.num_predict, 321);
  assert.equal(calls[0].stream, false);
  const { adapter, model } = resolveTitleProvider(null, settings);
  for (const feature of ['auto-title', 'archive-local']) {
    await adapter.generate({ model, prompt: 'test', feature, maxOutputTokens: 321 });
  }
  assert.deepEqual(calls.map(call => call.options.num_ctx), [16384, 16384, 16384, 16384]);
  assert.deepEqual(calls[2].format.required, ['title']);
  assert.equal(calls[2].format.properties.title.type, 'string');
  assert.equal(calls[2].options.temperature, 0);
  assert.equal(calls[3].options.temperature, 0);
  assert.equal(calls[0].options.temperature, undefined);
});

test('429 on shared analysis only triggers a separate title for Auto and default titles', async () => {
  const jobs = [];
  for (const [provider, titleSource, status] of [
    ['auto', 'default', 429], ['auto', 'manual', 429], ['auto', 'auto', 429],
    ['auto', 'default', 400], ['ollama', 'default', 429], ['inherit', 'default', 429],
  ]) {
    const service = createQuickReplySuggestionService({
      loadSettings: () => ({
        autoTitle: { mode: 'continuous', source: 'quick_replies', provider: 'ollama', model: 'local:7b' },
        chatQuickReplies: { enabled: true, aiSuggestions: { enabled: true, provider, tone: 'neutral' } },
      }),
      loadChat: async (id) => ({ id, titleSource }),
      loadChats: async () => [],
      readHistoryPage: async () => ({ events: [
        { seq: 1, rec: { kind: 'localUser', text: 'Fix login' } },
        { seq: 2, rec: { kind: 'assistantText', text: 'Done' } },
      ] }),
      resolveProvider: () => ({ ok: true, provider: 'gemini', model: 'test', adapter: {
        models: () => [], defaultModel: () => 'test',
        generate: async () => { throw Object.assign(new Error('HTTP error'), { status }); },
      } }),
      requestFallbackTitle: async (id) => jobs.push(id),
      log: () => {},
    });
    assert.equal((await service.getSuggestions(`${provider}-${titleSource}-${status}`)).source, 'error');
  }
  assert.deepEqual(jobs, ['auto-default-429']);
});
