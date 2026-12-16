/**
 * Unsaved settings changes: the navigation gate, the SPA navigation contract
 * around it and the write notification it relies on.
 */
import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { inCardFormOfControl } from '../app_front/features/settings/settingsInCardForms.js';
import { createSpaNavigation } from '../app_front/app/appShell/spaNavigation.js';
import { confirmSettingsLeave, guardSettingsContextSwitch, registerSettingsUnsavedForm, hasUnsavedSettings } from '../app_front/features/settings/settingsUnsavedChanges.js';
import { cretliApiFetch, onCretliApiWrite } from '../app_front/lib/cretliApiRequest.js';

/** Just enough DOM for the gate and its dialog. */
function installDom({ activeTab = 'delegations-review', panelActive = true } = {}) {
  const dialogs = [];
  const events = [];
  const element = (tag) => {
    const listeners = {};
    const node = {
      tag,
      dataset: {},
      children: [],
      shadowRoot: null,
      append(...items) { node.children.push(...items); },
      addEventListener(type, handler) { listeners[type] = handler; },
      emit(type) { listeners[type]?.(); },
      show() { dialogs.push(node); },
      hide() { node.emit('cr-dialog-close'); },
      remove() {},
    };
    return node;
  };
  const panel = { dataset: { activeSettingsTab: activeTab }, classList: { contains: () => panelActive } };
  globalThis.document = {
    body: element('body'),
    createElement: element,
    getElementById: (id) => (id === 'settings-panel' ? panel : null),
    querySelectorAll: () => [],
  };
  globalThis.window = { dispatchEvent: (event) => events.push(event), addEventListener() {}, removeEventListener() {} };
  const click = (choice) => {
    const actions = dialogs.at(-1).children.find((child) => child.slot === 'actions');
    actions.children.find((child) => child.dataset.unsaved === choice).emit('click');
  };
  return { dialogs, events, click };
}

const draft = { dirty: false, discarded: 0 };
registerSettingsUnsavedForm(['delegations-review'], {
  isDirty: () => draft.dirty,
  discard: () => { draft.discarded += 1; draft.dirty = false; },
});

test('a clean form never prompts and answers synchronously', () => {
  const dom = installDom();
  assert.equal(confirmSettingsLeave({ panel: 'chat' }), true);
  assert.equal(confirmSettingsLeave({ panel: 'settings', settingsTab: 'chat' }), true);
  assert.equal(dom.dialogs.length, 0);
});

test('a dirty form does not prompt for the same tab, the settings list or another page', () => {
  draft.dirty = true;
  const dom = installDom();
  assert.equal(confirmSettingsLeave({ panel: 'settings', settingsTab: 'delegations-review' }), true);
  assert.equal(confirmSettingsLeave({ panel: 'settings', settingsTab: '' }), true);
  installDom({ panelActive: false });
  assert.equal(confirmSettingsLeave({ panel: 'chat' }), true);
  assert.equal(dom.dialogs.length, 0);
  assert.equal(hasUnsavedSettings(), true);
});

test('Stay keeps the draft and resyncs the kept tab; Discard drops it', async () => {
  draft.dirty = true;
  draft.discarded = 0;
  const dom = installDom();
  const stay = confirmSettingsLeave({ panel: 'settings', settingsTab: 'delegations-limits' });
  // A second navigation while the dialog is open is refused without a second dialog.
  assert.equal(await confirmSettingsLeave({ panel: 'chat' }), false);
  dom.click('stay');
  assert.equal(await stay, false);
  assert.equal(draft.dirty, true);
  assert.equal(dom.events.at(-1).detail.tabId, 'delegations-review');
  const leave = confirmSettingsLeave({ panel: 'chat' });
  dom.click('discard');
  assert.equal(await leave, true);
  assert.equal(draft.discarded, 1);
  assert.equal(dom.dialogs.length, 2);
});

function fakeNavigation(answers) {
  // The shell side effects (sidebar, settings view) are not under test here.
  delete globalThis.document;
  delete globalThis.window;
  const writes = [];
  const location = { pathname: '/settings/delegations-review', search: '' };
  let popstate = null;
  const shown = [];
  const nav = createSpaNavigation({
    readLocation: () => location,
    writeHistory: (url, mode) => { writes.push([mode, url]); location.pathname = url; },
    showPanel: (panel) => shown.push(panel),
    registerPopstate: (handler) => { popstate = handler; },
    confirmLeave: () => (answers.length ? answers.shift() : true),
  });
  nav.initPopstate();
  return { nav, writes, location, shown, popstate: async () => { popstate(); await new Promise((resolve) => setTimeout(resolve, 0)); } };
}

test('a refused navigation writes no history and applies no panel', async () => {
  const fake = fakeNavigation([Promise.resolve(false)]);
  await fake.nav.navigate({ panel: 'chat' }, { explicit: true });
  assert.deepEqual(fake.writes, []);
  assert.deepEqual(fake.shown, []);
  assert.equal(fake.location.pathname, '/settings/delegations-review');
});

test('a refused back/forward puts the previous address back', async () => {
  const fake = fakeNavigation([true, Promise.resolve(false)]);
  await fake.nav.navigate({ panel: 'settings', settingsTab: 'delegations-review' }, { explicit: true });
  fake.location.pathname = '/chat';
  await fake.popstate();
  assert.equal(fake.location.pathname, '/settings/delegations-review');
  assert.deepEqual(fake.writes.at(-1), ['push', '/settings/delegations-review']);
  assert.deepEqual(fake.shown, ['settings']);
});

test('an accepted back/forward applies the destination', async () => {
  const fake = fakeNavigation([Promise.resolve(true)]);
  fake.location.pathname = '/chat';
  await fake.popstate();
  assert.deepEqual(fake.shown, ['chat']);
  assert.deepEqual(fake.writes, []);
});

test('another folder on the same tab asks too', async () => {
  draft.dirty = true;
  const dom = installDom();
  const here = { panel: 'settings', settingsTab: 'delegations-review', context: { workspaceKey: 'w1', folderKey: 'a' } };
  assert.equal(confirmSettingsLeave(here, here), true);
  const decision = confirmSettingsLeave({ ...here, context: { workspaceKey: 'w1', folderKey: 'b' } }, here);
  dom.click('stay');
  assert.equal(await decision, false);
});

test('a folder switch waits for the answer and Stay never starts it', async () => {
  draft.dirty = true;
  const dom = installDom();
  const header = { dataset: { workspaceFile: '/w.code-workspace', workspaceFolder: '/a' } };
  const panel = document.getElementById('settings-panel');
  document.getElementById = (id) => (id === 'settings-panel' ? panel : id === 'header-workspace-trigger' ? header : null);
  const switched = [];
  const guarded = guardSettingsContextSwitch(async (file, folder) => { switched.push(folder); return true; }, (file, folder) => folder);
  assert.equal(await guarded('/w.code-workspace', '/a'), true);
  assert.equal(dom.dialogs.length, 0);
  const refused = guarded('/w.code-workspace', '/b');
  assert.deepEqual(switched, ['/a']);
  dom.click('stay');
  assert.equal(await refused, false);
  assert.deepEqual(switched, ['/a']);
  const accepted = guarded('/w.code-workspace', '/b');
  dom.click('discard');
  assert.equal(await accepted, true);
  assert.deepEqual(switched, ['/a', '/b']);
});

for (const discard of [false, true]) {
  test(`a second popstate while the dialog is open: ${discard ? 'Discard follows the address' : 'Stay restores it once'}`, async () => {
    let answer;
    const fake = fakeNavigation([true, new Promise((resolve) => { answer = resolve; })]);
    await fake.nav.navigate({ panel: 'settings', settingsTab: 'delegations-review' }, { explicit: true });
    fake.writes.length = 0;
    fake.location.pathname = '/chat';
    await fake.popstate();
    fake.location.pathname = '/todo';
    await fake.popstate();
    assert.deepEqual(fake.writes, []);
    answer(discard);
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (discard) {
      assert.equal(fake.location.pathname, '/todo');
      assert.equal(fake.shown.at(-1), 'todo');
      assert.deepEqual(fake.writes, []);
    } else {
      assert.equal(fake.location.pathname, '/settings/delegations-review');
      assert.equal(fake.writes.length, 1);
      assert.deepEqual(fake.shown, ['settings']);
    }
  });
}

/** A control inside the given ancestor, matched by id and attributes. */
function control(scope, { id = '', attributes = {} } = {}) {
  return {
    id,
    closest: (selector) => (selector === scope ? { getAttribute: () => 'x' } : null),
    getAttribute: (name) => attributes[name] ?? null,
    hasAttribute: (name) => name in attributes,
  };
}

test('only saved fields belong to an in-card form, not action inputs or filters', () => {
  const watcher = (options) => inCardFormOfControl(control('#settings-watcher-root', options));
  for (const id of ['watcher-claim-chat', 'watcher-findings-hash', 'watcher-scout-history-profile']) {
    assert.equal(watcher({ id }), '', id);
  }
  assert.equal(watcher({ id: 'watcher-max-cycles' }), 'watcher-policy');
  assert.equal(watcher({ attributes: { 'data-pick-role': 'plan' } }), 'watcher-policy');

  const roles = (attributes) => inCardFormOfControl(control('#harness-model-role-config-section', { attributes }));
  assert.equal(roles({ 'data-priority': 'review:x' }), 'model-roles');
  assert.equal(roles({ 'data-override-field': 'reason' }), '');
  assert.equal(roles({ 'data-role-add-priority': '' }), '');
  assert.equal(inCardFormOfControl(control('[data-wakeup-kind]', {})), '');
});

test('every watcher control read into the policy is tracked', () => {
  const source = fs.readFileSync(new URL('../app_front/features/settings/watcher/policyForm.js', import.meta.url), 'utf8');
  const reader = source.slice(source.indexOf('export function readWatcherForm'), source.indexOf('export function showFormError'));
  const ids = [...reader.matchAll(/'#?(watcher-[a-z-]+)'/g)].map((match) => match[1]);
  const phases = ['plan', 'review', 'implement', 'integrate'].map((phase) => `watcher-phase-${phase}`);
  assert.ok(ids.length > 20);
  for (const id of [...ids, ...phases]) {
    assert.equal(inCardFormOfControl(control('#settings-watcher-root', { id })), 'watcher-policy', id);
  }
});

test('the settled write notification says whether the request succeeded', async () => {
  const originalFetch = globalThis.fetch;
  const seen = [];
  const off = onCretliApiWrite((write) => seen.push([write.phase, write.ok]));
  try {
    globalThis.fetch = async () => new Response('{}', { status: 200 });
    await cretliApiFetch('/api/settings', { method: 'PATCH', body: '{}' });
    globalThis.fetch = async () => new Response('{}', { status: 400 });
    await cretliApiFetch('/api/settings', { method: 'PATCH', body: '{}' });
    globalThis.fetch = async () => { throw new Error('offline'); };
    await assert.rejects(cretliApiFetch('/api/settings', { method: 'PATCH', body: '{}' }));
  } finally {
    off();
    globalThis.fetch = originalFetch;
  }
  assert.deepEqual(seen.filter(([phase]) => phase === 'settled').map(([, ok]) => ok), [true, false, false]);
});
