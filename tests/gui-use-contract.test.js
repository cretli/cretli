import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import {
  GUI_ERRORS, MAX_RETRY_AFTER_MS, assertGuiUseEnabled, createGuiRefRegistry, guiError, guiUseEnabled, mayRetry, selectUniqueElement,
  validateAction, validateBounds, validateResult, validateSnapshot,
} from '../lib/gui-use/index.js';
import { ADAPTERS, createDesktopAdapter, createMobileAdapter, createWebAdapter } from './fixtures/gui-use/adapters.mjs';
import { describeAdapterConformance } from './fixtures/gui-use/conformance.mjs';

for (const [name, create] of Object.entries(ADAPTERS)) describeAdapterConformance(name, create);

test('the gate is off unless the variable is exactly "1"', () => {
  for (const env of [{}, { CRETLI_GUI_USE_ENABLED: '0' }, { CRETLI_GUI_USE_ENABLED: 'true' }, { CRETLI_GUI_USE_ENABLED: '' }]) {
    assert.equal(guiUseEnabled(env), false);
    assert.throws(() => assertGuiUseEnabled(env), { code: 'feature-disabled', status: 403, retry: 'never' });
  }
  assert.equal(guiUseEnabled({ CRETLI_GUI_USE_ENABLED: '1' }), true);
  assert.doesNotThrow(() => assertGuiUseEnabled({ CRETLI_GUI_USE_ENABLED: '1' }));
});

test('the contract has no DOM, ADB or platform dependency', () => {
  const directory = new URL('../lib/gui-use/', import.meta.url);
  for (const file of readdirSync(directory)) {
    const imports = [...readFileSync(new URL(file, directory), 'utf8').matchAll(/from '([^']+)'/g)].map((match) => match[1]);
    for (const source of imports) assert.ok(source === 'node:crypto' || source.startsWith('./'), `${file} imports ${source}`);
  }
});

test('mobile duplicates are refused as ambiguous, disabled and unavailable elements too', () => {
  const adapter = createMobileAdapter();
  const registry = createGuiRefRegistry();
  const { scope, snapshot, keys } = adapter.read();
  const [first, , save, disabled] = registry.publish(scope, snapshot, keys).elements;
  const resolve = (ref, action = 'click') => registry.resolve(ref, { scope, action, elements: adapter.candidates() });
  assert.throws(() => resolve(first.id), { code: 'ambiguous-element' });
  assert.throws(() => resolve(disabled.id), { code: 'element-disabled' });
  assert.throws(() => resolve(save.id, 'fill'), { code: 'action-unavailable' });
  assert.throws(() => registry.resolve(save.id, { scope, action: 'click', elements: [] }), { code: 'element-not-found' });
  assert.throws(() => selectUniqueElement(adapter.candidates(), { label: 'Archive' }), { code: 'ambiguous-element' });
  assert.equal(selectUniqueElement(adapter.candidates(), { role: 'button', label: 'Save' }).id, 'save');
});

test('a native key separates duplicates and a relabelled element no longer matches', () => {
  const registry = createGuiRefRegistry();
  const { scope, snapshot } = createMobileAdapter().read();
  const keys = new Map([['a', 'n1'], ['b', 'n2']]);
  const [first] = registry.publish(scope, snapshot, keys).elements;
  const current = [{ ...snapshot.elements[0], key: 'n1' }, { ...snapshot.elements[1], key: 'n2' }];
  assert.equal(registry.resolve(first.id, { scope, action: 'click', elements: current }).key, 'n1');
  assert.throws(() => registry.resolve(first.id, { scope, action: 'click', elements: [{ ...current[0], label: 'Delete' }] }), { code: 'element-not-found' });
});

test('refs expire, are bounded and published parents stay linked', () => {
  let time = 0;
  const registry = createGuiRefRegistry({ now: () => time, ttlMs: 10, maxRefs: 4 });
  const adapter = createWebAdapter();
  const { scope, snapshot, keys } = adapter.read();
  const published = registry.publish(scope, snapshot, keys);
  assert.equal(published.elements[1].parentId, published.elements[0].id);
  assert.ok(!('parentId' in published.elements[0]));
  time = 10;
  assert.throws(() => registry.resolve(published.elements[1].id, { scope, action: 'click', elements: adapter.candidates() }), { code: 'stale-view' });
  const other = createDesktopAdapter().read();
  registry.publish(other.scope, other.snapshot, other.keys);
  assert.equal(registry.size(), 4);
  assert.throws(() => registry.resolve(published.elements[0].id, { scope, action: 'click', elements: [] }), { code: 'unknown-ref' });
});

test('a snapshot must match its scope', () => {
  const { scope, snapshot } = createWebAdapter().read();
  assert.throws(() => createGuiRefRegistry().publish({ ...scope, viewId: 'other' }, snapshot), { code: 'invalid-contract' });
  assert.throws(() => createGuiRefRegistry().publish({ ...scope, chatId: '' }, snapshot), { code: 'invalid-contract' });
});

test('versions, capabilities and relations are enforced', () => {
  const base = createWebAdapter().read().snapshot;
  const broken = (mutate) => { const copy = structuredClone(base); mutate(copy); return () => validateSnapshot(copy); };
  assert.throws(broken((s) => { s.schemaVersion = 2; }), { code: 'unsupported-schema-version' });
  assert.throws(broken((s) => { delete s.schemaVersion; }), { code: 'unsupported-schema-version' });
  assert.throws(broken((s) => { delete s.capabilities.fill; }), { code: 'invalid-contract' });
  assert.throws(broken((s) => { s.capabilities.fill = false; }), { code: 'invalid-contract' });
  assert.throws(broken((s) => { s.capabilities.relations = false; }), { code: 'invalid-contract' });
  assert.throws(broken((s) => { s.capabilities.read = false; s.capabilities.elements = false; }), { code: 'capability-unavailable' });
  assert.throws(broken((s) => { s.view.target = 'tab-8'; }), { code: 'invalid-contract' });
  assert.throws(broken((s) => { s.elements[1].id = s.elements[0].id; }), { code: 'invalid-contract' });
  assert.throws(broken((s) => { s.elements[1].parentId = 'missing'; }), { code: 'invalid-contract' });
  assert.throws(broken((s) => { s.elements[0].parentId = s.elements[1].id; }), { code: 'invalid-contract' });
  assert.doesNotThrow(broken((s) => { s.view.partial = true; s.elements[1].parentId = 'cut-off'; }));
});

test('field values are rejected without echoing them', () => {
  const base = createWebAdapter().read().snapshot;
  for (const mutate of [(s) => { s.elements[3].value = 'fictional-secret'; }, (s) => { s.elements[3].state.value = 'fictional-secret'; }, (s) => { s.elements[3].state.checked = 'fictional-secret'; }]) {
    const copy = structuredClone(base);
    mutate(copy);
    assert.throws(() => validateSnapshot(copy), (error) => error.code === 'invalid-contract' && !error.message.includes('fictional-secret'));
  }
});

test('bounds keep negative origins and need a unit and coordinate space', () => {
  const { bounds } = createDesktopAdapter().read().snapshot.elements[0];
  assert.equal(validateBounds(bounds).x, -1920);
  assert.equal(bounds.scale, 2);
  for (const bad of [{ ...bounds, width: -1 }, { ...bounds, x: NaN }, { ...bounds, unit: 'em' }, { ...bounds, coordinateSpace: undefined }, { ...bounds, scale: 0 }]) {
    assert.throws(() => validateBounds(bad), { code: 'invalid-contract' });
  }
});

test('actions and results are strict', () => {
  validateAction({ schemaVersion: 1, type: 'click', ref: 'gui_x' });
  validateAction({ schemaVersion: 1, type: 'fill', ref: 'gui_x', text: '' });
  assert.throws(() => validateAction({ schemaVersion: 1, type: 'click', ref: 'gui_x', text: 'a' }), { code: 'invalid-contract' });
  assert.throws(() => validateAction({ schemaVersion: 1, type: 'click', ref: 'gui_x', x: 1 }), { code: 'invalid-contract' });
  assert.throws(() => validateAction({ schemaVersion: 2, type: 'click', ref: 'gui_x' }), { code: 'unsupported-schema-version' });
  validateResult({ schemaVersion: 1, status: 'unknown', code: 'timeout', retryAfterMs: 100 });
  assert.throws(() => validateResult({ schemaVersion: 1, status: 'ok' }), { code: 'invalid-contract' });
  assert.throws(() => validateResult({ schemaVersion: 1, status: 'confirmed', text: 'a' }), { code: 'invalid-contract' });
  assert.throws(() => validateResult({ schemaVersion: 1, status: 'unknown', retryAfterMs: -1 }), { code: 'invalid-contract' });
});

test('results and errors accept only catalogue codes and a bounded retry delay', () => {
  const result = (extra) => () => validateResult({ schemaVersion: 1, status: 'unknown', ...extra });
  for (const code of Object.keys(GUI_ERRORS)) assert.doesNotThrow(result({ code }));
  for (const code of ['made-up-code', 'constructor', 'toString', '', 5]) assert.throws(result({ code }), { code: 'invalid-contract' });
  assert.throws(() => guiError('constructor'), TypeError);
  for (const retryAfterMs of [0, MAX_RETRY_AFTER_MS]) {
    assert.equal(guiError('target-busy', { retryAfterMs }).retryAfterMs, retryAfterMs);
    assert.doesNotThrow(result({ retryAfterMs }));
  }
  for (const retryAfterMs of [-1, 1.5, NaN, Infinity, '100', null, MAX_RETRY_AFTER_MS + 1]) {
    assert.throws(() => guiError('target-busy', { retryAfterMs }), TypeError);
    assert.throws(result({ retryAfterMs }), { code: 'invalid-contract' });
  }
});

test('elements and text need their capability', () => {
  const base = createWebAdapter().read().snapshot;
  const snapshot = (capabilities, extra) => () => validateSnapshot({
    ...structuredClone(base), ...extra, capabilities: { ...base.capabilities, ...capabilities },
  });
  assert.throws(snapshot({ elements: false }), { code: 'invalid-contract' });
  assert.doesNotThrow(snapshot({ elements: false }, { elements: [], text: 'fictional' }));
  assert.throws(snapshot({ read: false }, { text: 'fictional' }), { code: 'invalid-contract' });
  assert.throws(snapshot({ read: false }, { text: '' }), { code: 'invalid-contract' });
  assert.doesNotThrow(snapshot({ read: false }));
});

test('retry rules never repeat a mutation that may have reached the target', () => {
  for (const status of ['dispatched', 'confirmed', 'unknown']) {
    for (const code of Object.keys(GUI_ERRORS)) assert.equal(mayRetry({ mutation: true, status, code }), false);
  }
  assert.equal(mayRetry({ mutation: true, code: 'target-busy' }), true);
  assert.equal(mayRetry({ mutation: true, code: 'stale-view' }), false);
  assert.equal(mayRetry({ mutation: false, code: 'stale-view' }), true);
  assert.equal(mayRetry({ mutation: false, code: 'access-denied' }), false);
  assert.equal(guiError('target-busy', { retryAfterMs: 500 }).retryAfterMs, 500);
  assert.throws(() => guiError('nope'), TypeError);
});
