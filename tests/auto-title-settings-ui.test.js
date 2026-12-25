/**
 * The global provider and title preferences share a single PATCH path.
 */
import './helpers/isolated-data-dir.js';
import './helpers/default-optional-harnesses.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';

for (const name of [
  'OPENROUTER_API_KEY', 'DEEPSEEK_API_KEY', 'QWEN_API_KEY', 'DASHSCOPE_API_KEY', 'CODEX_API_KEY', 'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'OPENAI_API_KEY',
]) delete process.env[name];

const { loadSettings, saveSettings } = await import('../lib/persist/settings.js');
const { registerSettingsRoutes } = await import('../lib/routes/settings-routes.js');
const { removeIsolatedDataDir } = await import('./helpers/isolated-data-dir.js');

// --- the real settings routes behind a fake express app and fetch ---
const handlers = new Map();
const app = {};
for (const verb of ['get', 'post', 'patch', 'delete', 'put']) {
  app[verb] = (p, fn) => handlers.set(`${verb.toUpperCase()} ${p}`, fn);
}
registerSettingsRoutes(app, {
  getLanHost: () => null,
  getConfiguredWorkspaceSelection: () => ({}),
  isSessionSyncEnabled: () => false,
});
const writes = [];
let openRequests = 0;
globalThis.fetch = async (url, init = {}) => {
  openRequests += 1;
  try { return await respond(url, init); } finally { openRequests -= 1; }
};
async function respond(url, init) {
  const parsed = new URL(String(url), 'http://localhost');
  const method = init.method || 'GET';
  const body = init.body ? JSON.parse(init.body) : {};
  if (method !== 'GET') writes.push({ method, path: parsed.pathname, body });
  const fn = handlers.get(`${method} ${parsed.pathname}`);
  const answer = await new Promise((resolve) => {
    if (!fn) { resolve({ status: 404, payload: { ok: false } }); return; }
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(payload) { resolve({ status: this.statusCode, payload }); },
    };
    fn({ params: {}, query: Object.fromEntries(parsed.searchParams), body, headers: {} }, res);
  });
  return { ok: answer.status < 400, status: answer.status, json: async () => answer.payload };
}

// --- minimal DOM ---
const elements = new Map();
function element(id) {
  const listeners = new Map();
  return {
    id, value: '', textContent: '', hidden: false, disabled: false, options: [],
    append() {}, replaceChildren() {}, classList: { toggle() {} },
    addEventListener(type, fn) { listeners.set(type, fn); },
    emit(type) { listeners.get(type)?.({}); },
  };
}
const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
globalThis.document = {
  createElement: element,
  getElementById(id) {
    if (!elements.has(id)) {
      if (!html.includes(`id="${id}"`)) return null;
      elements.set(id, element(id));
    }
    return elements.get(id);
  },
};
globalThis.window = new EventTarget();
const el = (id) => globalThis.document.getElementById(id);
/** Wait until every request is answered (the editor ignores changes while it saves) and its handlers ran. */
const settle = async () => {
  do { await new Promise((resolve) => setTimeout(resolve, 30)); } while (openRequests > 0);
};

try {
  saveSettings({ openrouterApiKey: 'sk-or-v1-' + 'a'.repeat(32), deepseekApiKey: 'ds-' + 'b'.repeat(32) }, { allowEmpty: true });
  const { initAutoTitleSettings } = await import('../app_front/features/settings/autoTitleSettings.js');
  initAutoTitleSettings();
  await settle();
  assert.equal(el('auto-title-provider').value, 'auto');
  for (let i = 0; i < 100 && el('ollama-diag-refresh').disabled; i++) await settle();
  const { t } = await import('../app_front/i18n/index.js');
  assert.equal(el('ollama-diag-status').textContent, t('settings.ollamaDiagOffline'));
  assert.equal(el('ollama-diag-last').textContent, '—');

  // --- save from the editor ---
  el('auto-title-provider').value = 'deepseek';
  el('auto-title-provider').emit('change');
  await settle();
  assert.equal(loadSettings().autoTitle.provider, 'deepseek');
  assert.ok(loadSettings().autoTitle.model, 'a provider pick stores its default model');
  el('auto-title-mode').value = 'continuous';
  el('auto-title-mode').emit('change');
  await settle();
  assert.equal(loadSettings().autoTitle.mode, 'continuous');

  // The read-only cards follow the editor.
  for (const prefix of ['archive-provider', 'aux-ai']) {
    assert.equal(el(`${prefix}-provider`).textContent, 'DeepSeek', prefix);
    assert.equal(el(`${prefix}-model`).textContent, loadSettings().autoTitle.model, prefix);
    assert.equal(el(`${prefix}-warning`).hidden, true, prefix);
  }

  // --- reset: back to Auto drops both the provider and the pinned model ---
  el('auto-title-provider').value = 'auto';
  el('auto-title-provider').emit('change');
  await settle();
  assert.deepEqual(loadSettings().autoTitle, { mode: 'continuous' });
  assert.deepEqual(writes.at(-1).body, { autoTitle: { provider: 'auto', model: '' } });
  assert.match(el('aux-ai-provider').textContent, /OpenRouter/);

  // --- one owner: only the editor writes autoTitle ---
  const count = writes.length;
  for (const prefix of ['archive-provider', 'aux-ai']) {
    for (const id of [`${prefix}-provider`, `${prefix}-model`]) el(id).emit('change');
    el(`${prefix}-edit`).emit('click');
    el(`${prefix}-keys`).emit('click');
    assert.equal(el(`${prefix}-test`), null, `${prefix} has no test button`);
    assert.doesNotMatch(html, new RegExp(`<cr-bar-select id="${prefix}-`), `${prefix} has no selects`);
  }
  await settle();
  assert.equal(writes.length, count);

  const src = fs.readFileSync(new URL('../app_front/features/settings/autoTitleSettings.js', import.meta.url), 'utf8');
  assert.equal(src.match(/body: \{ autoTitle:/g)?.length, 1, 'a single autoTitle save call');
  assert.match(src, /settingsTab: 'chat-titles'/);

  assert.ok(html.indexOf('id="auto-title-provider"') < html.indexOf('id="auto-title-settings"'));
  assert.equal(el('admin-ai-enabled').checked, true);
  el('admin-ai-enabled').checked = false;
  el('admin-ai-enabled').emit('cr-change');
  el('admin-ai-save').emit('click');
  await settle();
  assert.equal(loadSettings().adminAi.enabled, false);
  assert.deepEqual(loadSettings().autoTitle, { mode: 'continuous' });
  console.log('auto-title-settings-ui: ok');
} finally {
  removeIsolatedDataDir();
}
