import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { listHarnessUiMeta } from '../app_front/core/harness/harnessUiRegistry.js';
import {
  buildHarnessContext,
  harnessStateText,
  resolveHarnessState,
} from '../app_front/features/settings/settingsHarnessState.js';
import { initSettingsHarnessPicker } from '../app_front/features/settings/settingsHarnessPicker.js';
import { setSharedSpaNavigation } from '../app_front/app/appShell/spaNavigationBridge.js';
import { setLang, t } from '../app_front/i18n/index.js';

const HARNESSES = ['sdk', 'claude', 'codex', 'opencode', 'openrouter', 'codebuddy', 'deepseek', 'mistral', 'zai', 'mimo', 'qwen', 'antigravity'];

test('covers the 12 harnesses of report table C', () => {
  assert.deepEqual(listHarnessUiMeta().map((meta) => meta.id).sort(), [...HARNESSES].sort());
});

test('maps the status payload onto each state for every harness', () => {
  for (const meta of listHarnessUiMeta()) {
    const state = (entry) => resolveHarnessState({ [meta.id]: entry }, meta.id);
    assert.equal(state({ available: true, configured: true }), meta.id === 'antigravity' ? 'unverified' : 'ready');
    assert.equal(state({ available: true, configured: false }), 'missing-key');
    assert.equal(state({ available: false, configured: false }), 'missing-install');
    assert.equal(state(null), 'no-data');
    assert.equal(resolveHarnessState(null, meta.id), 'no-data');
    assert.equal(resolveHarnessState({ anyConfigured: false }, meta.id), 'unsupported');
    for (const name of ['ready', 'unverified', 'missing-key', 'missing-install', 'no-data', 'unsupported', 'checking']) {
      const text = harnessStateText(name, meta, t);
      assert.ok(text && !text.startsWith('settings.'), `${meta.id} ${name}: ${text}`);
    }
  }
});

// `harnesses/antigravity/light.js` reports configured=available without checking the OAuth login.
test('an installed Antigravity CLI is never reported as ready', async () => {
  const meta = listHarnessUiMeta().find((entry) => entry.id === 'antigravity');
  const status = { antigravity: { available: true, configured: true } };
  for (const [lang, expected] of [['en', /sign-in is checked/], ['pl', /logowanie sprawdzane/]]) {
    await setLang(lang);
    const view = buildHarnessContext({ tab: 'harness-antigravity-keys', harness: meta, status, scopeLabel: 'Global', t });
    assert.equal(view.state, 'unverified');
    assert.match(view.stateText, expected);
    assert.ok(!view.stateText.includes(t('settings.harnessStatusReady')));
  }
  await setLang('en');
});

test('the shared model list warning shows on model pages only, in both languages', async () => {
  const build = (tab) => buildHarnessContext({
    tab, harness: { id: 'claude', label: 'Claude' }, status: undefined, scopeLabel: 'Global', t,
  });
  for (const lang of ['en', 'pl']) {
    await setLang(lang);
    assert.match(build('harness-claude-models').warning, lang === 'pl' ? /delegacji/ : /delegations/);
    assert.equal(build('harness-claude-keys').warning, '');
    assert.match(build('harness-claude-keys').title, /Claude · Global$/);
    assert.equal(build('harness-claude-keys').state, 'checking');
  }
  await setLang('en');
});

/** Just enough DOM for the picker and its header. */
function installFakeDom() {
  const makeNode = () => {
    const listeners = {};
    const attributes = {};
    return {
      children: [],
      dataset: {},
      classList: { add() {} },
      replaceChildren(...children) { this.children = children; },
      hidden: false,
      textContent: '',
      attributes,
      append(child) { this.children.push(child); },
      prepend(child) { this.children.unshift(child); },
      setAttribute(name, value) { attributes[name] = value; },
      addEventListener(name, handler) { listeners[name] = handler; },
      emit(name, detail) { listeners[name]?.({ detail }); },
    };
  };
  const sections = makeNode();
  const content = makeNode();
  content.querySelector = (selector) => (selector.includes('settings-sections') ? sections : null);
  const stored = [];
  const win = makeNode();
  win.dispatchEvent = () => true;
  globalThis.window = win;
  globalThis.localStorage = { getItem: () => null, setItem: (key, value) => stored.push([key, value]) };
  globalThis.document = {
    body: { classList: { contains: () => false } },
    createElement: makeNode,
    getElementById: () => null,
    querySelector: () => content,
  };
  return { content, sections, stored, win };
}

const settled = () => new Promise((resolve) => setImmediate(resolve));

test('picker only browses and the header follows the page', async () => {
  const { content, sections, stored, win } = installFakeDom();
  const navigations = [];
  setSharedSpaNavigation({ navigate: (...args) => navigations.push(args) });
  let answer = { claude: { available: true, configured: true }, codex: { available: false, configured: false } };
  initSettingsHarnessPicker({ loadStatus: async () => {
    if (!answer) throw new Error('offline');
    return answer;
  } });
  const picker = content.children[0];
  const header = sections.children[0];
  const [title, pages, state, , warning] = header.children;
  assert.equal(header.hidden, true);

  win.emit('cr-settings-tab-changed', { tabId: 'harness-claude-models' });
  await settled();
  assert.equal(header.hidden, false);
  assert.match(title.textContent, /Claude · Global$/);
  assert.equal(state.attributes['data-state'], 'ready');
  assert.equal(warning.hidden, false);
  assert.equal(navigations.length, 0);

  // Choosing another harness opens the same page of it and stores only the browsing choice.
  picker.emit('cr-change', { value: 'codex' });
  assert.deepEqual(navigations, [[{ panel: 'settings', settingsTab: 'harness-codex-models' }, { explicit: true }]]);
  assert.deepEqual([...new Set(stored.map(([key]) => key).filter((key) => key !== 'cretli-lang'))], ['cretli-settings-harness']);

  win.emit('cr-settings-tab-changed', { tabId: 'harness-codex-keys' });
  await settled();
  assert.equal(state.attributes['data-state'], 'missing-install');
  assert.equal(pages.children.length, 4);
  assert.equal(pages.children[0].attributes['aria-current'], 'page');
  pages.children[1].emit('click');
  assert.deepEqual(navigations.at(-1), [{ panel: 'settings', settingsTab: 'harness-codex-models' }, { explicit: true }]);
  assert.equal(warning.hidden, true);

  win.emit('cretli-harness-status', { codex: { available: true, configured: true } });
  assert.equal(state.attributes['data-state'], 'ready');

  answer = null;
  win.emit('cr-settings-tab-changed', { tabId: 'harness-codex-keys' });
  await settled();
  assert.equal(state.attributes['data-state'], 'no-data');

  await setLang('pl');
  win.emit('cr-lang-changed');
  assert.match(title.textContent, /^Konfigurujesz: Codex/);
  await setLang('en');

  win.emit('cr-settings-tab-changed', { tabId: 'harness' });
  assert.equal(header.hidden, true);
  win.emit('cr-settings-tab-changed', { tabId: 'harness-overview-plugins' });
  assert.equal(header.hidden, true);
  assert.equal(picker.hidden, true);
});
