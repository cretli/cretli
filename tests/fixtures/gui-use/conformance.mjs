/**
 * Conformance suite every GUI Use adapter (or simulation) must pass. Register it
 * from a test file with `describeAdapterConformance(name, create)`.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createGuiRefRegistry, mayRetry, validateCapabilities, validateSnapshot, GUI_SCHEMA_VERSION,
} from '../../../lib/gui-use/index.js';
import { SECRET } from './desktop-sims.mjs';

export function describeAdapterConformance(name, create) {
  const setup = () => {
    const adapter = create();
    const registry = createGuiRefRegistry();
    const read = (options) => {
      const { scope, snapshot, keys } = adapter.read(options);
      return { scope, snapshot: registry.publish(scope, snapshot, keys) };
    };
    const first = read();
    // An element with a unique role and label is always resolvable.
    const index = adapter.candidates().findIndex((entry, _i, all) => entry.actions.includes('click') && entry.state.enabled !== false
      && all.filter((other) => other.role === entry.role && other.label === entry.label).length === 1);
    const ref = first.snapshot.elements[index].id;
    const resolve = (scope, targetRef = ref, action = 'click') => registry.resolve(targetRef, { scope, action, elements: adapter.candidates() });
    return { adapter, registry, read, first, ref, resolve };
  };

  test(`${name}: declares capabilities and a versioned snapshot`, () => {
    const { adapter, first } = setup();
    validateCapabilities(adapter.capabilities);
    validateSnapshot(first.snapshot);
    assert.equal(first.snapshot.schemaVersion, GUI_SCHEMA_VERSION);
    for (const element of first.snapshot.elements) {
      assert.match(element.id, /^gui_[A-Za-z0-9_-]{24}$/);
      assert.ok(!('value' in element) && !('text' in element), 'no field values');
    }
  });

  test(`${name}: resolves a fresh ref`, () => {
    const { first, resolve } = setup();
    assert.equal(resolve(first.scope).actions.includes('click'), true);
  });

  test(`${name}: refuses another chat, workspace or target`, () => {
    const { first, resolve } = setup();
    const { scope } = first;
    for (const foreign of [{ ...scope, chatId: 'chat-b' }, { ...scope, workspace: '/other' }, { ...scope, target: { ...scope.target, id: 'other' } }]) {
      assert.throws(() => resolve(foreign), { code: 'foreign-scope' });
    }
    assert.throws(() => resolve(scope, 'gui_unknown'), { code: 'unknown-ref' });
    assert.throws(() => resolve({ ...scope, windowId: 'other' }), { code: 'stale-view' });
    assert.throws(() => resolve({ ...scope, context: 'other' }), { code: 'stale-view' });
  });

  test(`${name}: refuses a stale ref after navigation, restart, re-read and lost access`, () => {
    const navigated = setup();
    navigated.adapter.navigate();
    assert.throws(() => navigated.resolve(navigated.adapter.read().scope), { code: 'stale-view' });

    const restarted = setup();
    restarted.adapter.restart();
    assert.throws(() => restarted.resolve(restarted.adapter.read().scope), { code: 'stale-generation' });

    const reread = setup();
    const next = reread.read();
    // A newer read invalidates the old ref even when the view ID is unchanged.
    assert.throws(() => reread.resolve(next.scope), { code: 'stale-view' });

    const revoked = setup();
    revoked.registry.invalidate({ chatId: revoked.first.scope.chatId });
    assert.throws(() => revoked.resolve(revoked.first.scope), { code: 'stale-view' });
  });
}

/**
 * Additional cases for adapters of windowed systems. Besides the base shape the
 * simulation provides `windows()`, `read({ windowId })`,
 * `candidates({ windowId })` and the controls `focus`, `closeWindow`,
 * `revoke`/`grant` and `suspend`/`resume`; see `desktop-sims.mjs` for the
 * session every simulation has to offer.
 */
export function describeDesktopConformance(name, create) {
  const setup = () => {
    const adapter = create();
    const registry = createGuiRefRegistry();
    const read = (windowId) => {
      const { scope, snapshot, keys } = adapter.read({ windowId });
      return { scope, snapshot: registry.publish(scope, snapshot, keys) };
    };
    const resolve = (scope, ref, action = 'click') => registry.resolve(ref, {
      scope, action, elements: adapter.candidates({ windowId: scope.windowId }),
    });
    const refOf = (view, label) => view.snapshot.elements.find((element) => element.label === label).id;
    return { adapter, registry, read, resolve, refOf };
  };
  const focusedLabels = (adapter, windowId) => adapter.candidates({ windowId }).filter((element) => element.state.focused).map((element) => element.label);

  test(`${name}: keeps windows apart`, () => {
    const { adapter, read, resolve, refOf } = setup();
    assert.deepEqual(adapter.windows(), ['editor', 'tools', 'protected']);
    const editor = read('editor');
    const tools = read('tools');
    assert.equal(tools.snapshot.capabilities.multiWindow, true);
    // Reading another window keeps the refs of the first one.
    assert.equal(resolve(editor.scope, refOf(editor, 'Save')).label, 'Save');
    assert.equal(resolve(tools.scope, refOf(tools, 'Pin')).label, 'Pin');
    assert.throws(() => resolve(tools.scope, refOf(editor, 'Save')), { code: 'stale-view' });
  });

  test(`${name}: keeps negative coordinates, units and a scale per monitor`, () => {
    const { read } = setup();
    const bounds = (windowId, label) => read(windowId).snapshot.elements.find((element) => element.label === label).bounds;
    const primary = bounds('editor', 'Save');
    const secondary = bounds('tools', 'Pin');
    assert.ok(primary.x > 0 && primary.y > 0);
    assert.ok(secondary.x < 0 && secondary.y < 0, 'a monitor left of and above the primary one');
    assert.notEqual(primary.scale, secondary.scale);
    assert.equal(primary.unit, secondary.unit);
    assert.deepEqual([primary.coordinateSpace, secondary.coordinateSpace], ['screen', 'screen']);
  });

  test(`${name}: reports focus in one window only and follows it`, () => {
    const { adapter, read, resolve, refOf } = setup();
    const editor = read('editor');
    assert.deepEqual([focusedLabels(adapter, 'editor'), focusedLabels(adapter, 'tools')], [['Save'], []]);
    adapter.focus('tools');
    assert.deepEqual([focusedLabels(adapter, 'editor'), focusedLabels(adapter, 'tools')], [[], ['Pin']]);
    // Focus is state, not identity: the ref stays valid and shows the new state.
    assert.equal(resolve(editor.scope, refOf(editor, 'Save')).state.focused, false);
  });

  test(`${name}: never publishes a password, its native handle or a disabled action`, () => {
    const { adapter, read, resolve, refOf } = setup();
    const editor = read('editor');
    const password = editor.snapshot.elements.find((element) => element.label === 'Password');
    assert.equal(password.state.password, true);
    assert.equal(resolve(editor.scope, password.id, 'fill').state.editable, true);
    const published = JSON.stringify([editor.snapshot, adapter.read(), adapter.candidates()]);
    assert.ok(!published.includes(SECRET));
    for (const element of editor.snapshot.elements) assert.ok(!('key' in element));
    assert.throws(() => resolve(editor.scope, refOf(editor, 'Sync')), { code: 'element-disabled' });
    assert.throws(() => resolve(editor.scope, refOf(editor, 'Save'), 'fill'), { code: 'action-unavailable' });
  });

  test(`${name}: refuses without permission and drops refs when it returns`, () => {
    const { adapter, read, resolve, refOf } = setup();
    const editor = read('editor');
    const ref = refOf(editor, 'Save');
    adapter.revoke();
    for (const denied of [() => adapter.windows(), () => adapter.read(), () => resolve(editor.scope, ref)]) {
      assert.throws(denied, (error) => error.code === 'access-denied' && !mayRetry({ mutation: false, code: error.code }));
    }
    adapter.grant();
    assert.throws(() => resolve(adapter.read().scope, ref), { code: 'stale-generation' });
  });

  test(`${name}: reports an unavailable session as retryable and drops refs`, () => {
    const { adapter, read, resolve, refOf } = setup();
    const ref = refOf(read('editor'), 'Save');
    adapter.suspend();
    assert.throws(() => adapter.read(), (error) => error.code === 'target-unavailable' && error.retryAfterMs > 0
      && mayRetry({ mutation: true, code: error.code }));
    assert.throws(() => adapter.candidates(), { code: 'target-unavailable' });
    adapter.resume();
    assert.throws(() => resolve(adapter.read().scope, ref), { code: 'stale-generation' });
  });

  test(`${name}: refuses a closed and a protected window`, () => {
    const { adapter, read, resolve, refOf } = setup();
    const editor = read('editor');
    const tools = read('tools');
    assert.throws(() => adapter.read({ windowId: 'protected' }), { code: 'unsupported-window' });
    adapter.closeWindow('tools');
    assert.throws(() => resolve(tools.scope, refOf(tools, 'Pin')), { code: 'stale-view' });
    assert.throws(() => adapter.read({ windowId: 'tools' }), { code: 'stale-view' });
    assert.equal(resolve(editor.scope, refOf(editor, 'Save')).label, 'Save');
  });
}
