import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { removeIsolatedDataDir } from './helpers/isolated-data-dir.js';
import { registerSettingsRoutes } from '../lib/routes/settings-routes.js';

test.after(removeIsolatedDataDir);

const DEFAULT_AI = {
  enabled: false,
  provider: 'inherit',
  model: '',
  learnFromHistory: true,
  summaryMode: 'on_title_change',
  layout: 'rows',
  modes: 'auto',
  count: 4,
  form: 'chip',
  tone: 'mine',
  fixTypos: true,
  context: 'tail',
  customInstructions: '',
  actions: {
    enabled: false,
    types: ['run_skill', 'open_skill', 'update_docs', 'update_skill', 'create_todo', 'archive_chat', 'restart_server', 'integrate_todo'],
    includeSkillCatalog: true,
  },
  workspaceAi: {},
};

function createClient() {
  const handlers = new Map();
  const app = Object.fromEntries(['get', 'patch', 'post', 'put'].map((method) => [method, (path, handler) => handlers.set(`${method} ${path}`, handler)]));
  registerSettingsRoutes(app, {
    port: 0, useHttps: false, serverInstanceToken: 'test', frontHotFallbackEnabled: false,
    getLanHost: () => null,
    getConfiguredWorkspaceSelection: () => ({ workspaceFile: '', workspaceFolder: '' }),
    isSessionSyncEnabled: () => false,
  });
  return (method, body = {}) => new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(value) { resolve({ status: this.statusCode, body: value }); },
    };
    Promise.resolve(handlers.get(`${method} /api/settings`)({ body, headers: {} }, res)).catch(reject);
  });
}

test('quick replies round-trip through settings, preserve empty lists, workspace overrides and AI options', async () => {
  const call = createClient();
  assert.deepEqual((await call('get')).body.chatQuickReplies, {
    enabled: true,
    sendImmediately: false,
    replies: null,
    workspaceReplies: {},
    aiSuggestions: DEFAULT_AI,
  });
  const custom = {
    enabled: true,
    sendImmediately: true,
    replies: ['Continue', 'Check the changes', '<b>literal text</b>'],
    workspaceReplies: { 'ws-alpha': ['Run tests', 'Deploy'] },
    aiSuggestions: {
      enabled: true,
      provider: 'openrouter',
      model: 'google/gemini-2.0-flash-001',
      learnFromHistory: false,
      summaryMode: 'every_turn',
      layout: 'single',
      modes: ['verify', 'next'],
      count: 6,
      form: 'prompt',
      tone: 'concise',
      fixTypos: false,
      context: 'tailSummary',
      customInstructions: 'Prefer short answers.',
      actions: { enabled: true, types: ['run_skill', 'create_todo'], includeSkillCatalog: false },
      workspaceAi: { 'ws-alpha': { modes: ['idea'], customInstructions: 'Alpha only' } },
    },
  };
  assert.equal((await call('patch', { chatQuickReplies: custom })).status, 200);
  assert.deepEqual((await call('get')).body.chatQuickReplies, custom);

  assert.equal((await call('patch', { autoTitle: { source: 'quick_replies', mode: 'continuous' } })).status, 200);
  assert.equal((await call('get')).body.autoTitle.source, 'quick_replies');
  assert.equal((await call('get')).body.autoTitle.mode, 'continuous');

  await call('patch', { chatQuickReplies: { enabled: false } });
  assert.deepEqual((await call('get')).body.chatQuickReplies, { ...custom, enabled: false });

  await call('patch', { chatQuickReplies: { replies: [] } });
  assert.deepEqual((await call('get')).body.chatQuickReplies, { ...custom, enabled: false, replies: [] });

  await call('patch', { chatQuickReplies: { workspaceReplies: { 'ws-alpha': null } } });
  assert.deepEqual((await call('get')).body.chatQuickReplies.workspaceReplies, {});

  await call('patch', { chatQuickReplies: { enabled: true, replies: null, sendImmediately: false, aiSuggestions: { enabled: false } } });
  assert.deepEqual((await call('get')).body.chatQuickReplies, {
    enabled: true,
    sendImmediately: false,
    replies: null,
    workspaceReplies: {},
    aiSuggestions: { ...custom.aiSuggestions, enabled: false },
  });
});

test('invalid quick reply settings are rejected without altering saved replies', async () => {
  const call = createClient();
  const saved = {
    enabled: true,
    sendImmediately: false,
    replies: ['Saved reply'],
    workspaceReplies: {},
    aiSuggestions: DEFAULT_AI,
  };
  // workspaceAi merges per key (like workspaceReplies): clear what the previous test stored.
  await call('patch', { chatQuickReplies: { ...saved, aiSuggestions: { ...DEFAULT_AI, workspaceAi: { 'ws-alpha': null } } } });
  for (const invalid of [
    null, [], 'bad', { enabled: 'yes' }, { sendImmediately: 'true' }, { sendImmediately: 1 }, { replies: 'bad' }, { replies: [42] },
    { replies: [''] }, { replies: ['   '] }, { replies: ['two\nlines'] },
    { replies: ['x'.repeat(501)] }, { replies: Array(21).fill('Too many') },
    { workspaceReplies: 'bad' }, { workspaceReplies: { '': ['ok'] } }, { workspaceReplies: { 'ws-1': [''] } },
    { aiSuggestions: 'bad' }, { aiSuggestions: { enabled: 'yes' } }, { aiSuggestions: { provider: 'bad provider!' } },
    { aiSuggestions: { learnFromHistory: 1 } }, { aiSuggestions: { fixTypos: 'no' } }, { aiSuggestions: { summaryMode: 'invalid' } }, { aiSuggestions: { summaryMode: 123 } },
    { aiSuggestions: { count: 1 } }, { aiSuggestions: { count: 7 } }, { aiSuggestions: { modes: [] } },
    { aiSuggestions: { modes: ['answer', 'unknown'] } }, { aiSuggestions: { customInstructions: 'x'.repeat(501) } },
    { aiSuggestions: { layout: 'grid' } }, { aiSuggestions: { form: 'essay' } }, { aiSuggestions: { tone: 'loud' } },
    { aiSuggestions: { context: 'all' } }, { aiSuggestions: { workspaceAi: { 'ws-1': { count: 3 } } } },
    { aiSuggestions: { actions: { types: [] } } }, { aiSuggestions: { actions: { types: ['run_command'] } } },
    { aiSuggestions: { actions: { enabled: 'yes' } } },
  ]) {
    assert.equal((await call('patch', { chatQuickReplies: invalid })).status, 400, JSON.stringify(invalid));
    assert.deepEqual((await call('get')).body.chatQuickReplies, saved);
  }
});
