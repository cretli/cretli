/**
 * Settings → Model selection: the read-only "where models are used" overview.
 * Every row states a scope or "no data", links to at most one existing editor
 * route, and the overview only ever reads.
 */
import './helpers/isolated-data-dir.js';
import './helpers/default-optional-harnesses.js';
import './helpers/stub-style-imports.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

// Dynamic imports: the style stub above has to be registered before these load.
const { setSharedViewContextStore } = await import('../app_front/app/appShell/viewContextBridge.js');
const { setSharedSpaNavigation } = await import('../app_front/app/appShell/spaNavigationBridge.js');
const { parseSpaPath } = await import('../lib/spa-routes.js');
const { buildModelExceptions, buildModelUsageRows } = await import('../app_front/features/settings/models/modelUsageModel.js');
const { loadModelUsageData, modelUsageTemplate } = await import('../app_front/features/settings/models/modelUsageOverview.js');

const NOW = Date.parse('2026-12-11T00:00:00Z');
const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

const EMPTY = Object.freeze({
  folder: '', settings: null, titles: null, delegation: null, watcher: null, scouts: null,
  globalOverrides: null, folderOverrides: null, device: {},
});

const override = (patch) => ({
  action: 'exclude', targetHarness: 'codex', targetModel: 'beta', reason: 'flaky',
  expiresAt: '2026-12-12T00:00:00Z', revokedAt: '', ...patch,
});

const FULL = {
  folder: '/home/dev/my-app',
  settings: {
    defaultNewChatHarness: 'claude',
    dictationEngine: 'browser',
    chatQuickReplies: { aiSuggestions: { enabled: true, provider: 'inherit' } },
    approvalBroker: { mode: 'off' },
  },
  titles: { selected: { provider: 'auto' }, effective: { provider: 'openrouter', model: 'mini' } },
  delegation: {
    scope: { reviewer_policy: 'workspace' },
    reviewerPolicy: {
      plan: { selection: 'auto', session: 'fresh', source: 'policy', members: [] },
      code: {
        selection: 'fixed_pair', members_source: 'configured', session: 'leaf', source: 'policy',
        members: [{ harness: 'claude', model: 'large' }, { harness: 'codex', model: 'code' }],
      },
    },
  },
  watcher: { policy: { orchestrator: { harness: '', model: '' } } },
  scouts: [{ name: 'Bugs', executor: { harness: 'qwen', model: 'q1' } }, { name: 'Old', archivedAt: '2026-01-01' }],
  globalOverrides: [override(), override({ expiresAt: '2026-12-01T00:00:00Z' }), override({ revokedAt: '2026-12-10' })],
  folderOverrides: [],
  device: { lastExecutor: { harness: 'claude', model: 'large' }, ttsEngine: 'browser', ttsVoice: '', realtimeProvider: 'openai-mini', realtimeVoice: 'marin', dictation: null },
};

const byId = (rows) => Object.fromEntries(rows.map((row) => [row.id, row]));

/** Lit TemplateResult → markup, enough to inspect rows and links without a DOM. */
function markup(value) {
  if (Array.isArray(value)) return value.map(markup).join('');
  if (value && Array.isArray(value.strings)) {
    return value.strings.reduce((out, part, index) => out + part + (index < value.values.length ? markup(value.values[index]) : ''), '');
  }
  return typeof value === 'function' || value == null ? '' : String(value);
}

test('missing responses show "no data" instead of a guessed model or scope', () => {
  const rows = byId(buildModelUsageRows(EMPTY, { now: NOW }));
  for (const id of ['newChats', 'folderExceptions', 'reviewPlan', 'reviewCode', 'reviewSessions', 'orchestrator', 'scout', 'titles', 'quickReplies', 'approvalAdvisor', 'dictation']) {
    assert.equal(rows[id].value, 'no data', id);
  }
  for (const id of ['newChats', 'reviewPlan', 'reviewCode', 'reviewSessions', 'dictation']) assert.equal(rows[id].scope, null, id);
  for (const id of ['folderExceptions', 'orchestrator', 'scout', 'operator']) {
    assert.deepEqual(rows[id].scope, { kind: 'folder', name: 'no data' }, id);
  }
  const view = markup(modelUsageTemplate(EMPTY));
  const reviewRow = view.slice(view.indexOf('data-model-usage="reviewPlan"'), view.indexOf('data-model-usage="reviewCode"'));
  assert.match(reviewRow, /data-scope=none>no data/);
});

test('rows report the effective values with their scope', () => {
  const rows = byId(buildModelUsageRows(FULL, { now: NOW }));
  assert.equal(rows.newChats.value, 'Last choice on this device: claude · large');
  assert.deepEqual(rows.newChats.scope, { kind: 'local', name: '' });
  assert.match(rows.roleRules.value, /1 active$/);
  assert.equal(rows.folderExceptions.value, 'No active exceptions');
  assert.deepEqual(rows.reviewCode.scope, { kind: 'folder', name: 'my-app' });
  assert.match(rows.reviewCode.value, /claude · large \+ codex · code/);
  assert.equal(rows.orchestrator.value, 'Empty = automatic (implement role)');
  assert.equal(rows.scout.value, 'Bugs: qwen · q1');
  assert.equal(rows.titles.value, 'automatic → openrouter · mini');
  assert.equal(rows.quickReplies.value, 'Inherits from titles');
  assert.equal(rows.approvalAdvisor.value, 'Off');
  assert.deepEqual(rows.dictation.scope, { kind: 'global', name: '' });
});

test('exceptions list only active entries and names the lists that could not be read', () => {
  const full = buildModelExceptions(FULL, { now: NOW });
  assert.equal(full.items.length, 1);
  assert.equal(full.items[0].target, 'codex · beta');
  assert.deepEqual(full.missing, []);
  assert.equal(buildModelExceptions(EMPTY, { now: NOW }).missing.length, 2);
});

test('each row has one editor link to an existing route, or says where to change it', () => {
  const rows = buildModelUsageRows(FULL, { now: NOW });
  const view = markup(modelUsageTemplate(FULL));
  const rowMarkup = view.slice(view.indexOf('<tbody>'), view.indexOf('</tbody>')).split('<tr ').slice(1);
  assert.equal(rowMarkup.length, rows.length);
  for (const [index, row] of rows.entries()) {
    const hrefs = [...rowMarkup[index].matchAll(/href="([^"]+)"/g)].map((match) => match[1]);
    assert.equal(hrefs.length, row.editor ? 1 : 0, row.id);
    if (!row.editor) {
      assert.ok(row.note && !row.note.startsWith('settings.'), row.id);
      continue;
    }
    assert.deepEqual(parseSpaPath(hrefs[0]), { panel: 'settings', settingsTab: row.editor.tab }, row.id);
    assert.ok(html.includes(`data-settings-tab="${row.editor.tab}"`), `${row.id}: ${row.editor.tab} exists`);
  }
  assert.doesNotMatch(view, /settings\.aiUsage\./, 'every label is translated');
  assert.doesNotMatch(view, /<(input|select|textarea|button|cr-bar)/, 'the overview has no controls');
});

test('a link click navigates through the SPA router to the owning editor', () => {
  const intents = [];
  setSharedSpaNavigation({ navigate: (intent) => { intents.push(intent); return Promise.resolve(); } });
  const find = (value) => {
    if (Array.isArray(value)) return value.map(find).find(Boolean);
    if (!value?.strings) return null;
    if (value.values.includes('chat-titles') && value.strings[0].startsWith('<a ')) return value.values.find((part) => typeof part === 'function');
    return value.values.map(find).find(Boolean);
  };
  let prevented = false;
  find(modelUsageTemplate(FULL))({ button: 0, preventDefault: () => { prevented = true; } });
  setSharedSpaNavigation(null);
  assert.equal(prevented, true);
  assert.deepEqual(intents, [{ panel: 'settings', settingsTab: 'chat-titles' }]);
});

test('loading only sends GET requests, scoped to the tab folder where needed', async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: new URL(String(url), 'http://localhost'), method: init.method || 'GET', body: init.body });
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  setSharedViewContextStore({ getState: () => ({ runtime: { workspaceFolder: '/home/dev/my-app' } }) });
  try {
    const data = await loadModelUsageData();
    assert.equal(data.folder, '/home/dev/my-app');
    assert.equal(data.watcher, null);
  } finally {
    setSharedViewContextStore(null);
    globalThis.fetch = originalFetch;
  }
  assert.equal(calls.length, 7);
  assert.ok(calls.every((call) => call.method === 'GET' && call.body === undefined));
  const scoped = calls.filter((call) => call.url.searchParams.get('workspaceFolder') === '/home/dev/my-app');
  assert.deepEqual(scoped.map((call) => call.url.pathname).sort(), [
    '/api/delegation-settings', '/api/workspace-watcher', '/api/workspace-watcher/overrides', '/api/workspace-watcher/scout/profiles',
  ]);
});
