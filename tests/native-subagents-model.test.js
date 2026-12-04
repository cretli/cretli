import assert from 'node:assert/strict';
import test from 'node:test';
import { en } from '../app_front/i18n/en.js';
import { pl } from '../app_front/i18n/pl.js';
import {
  NATIVE_SUBAGENT_ACTIONS, buildSubagentHref, describeSubagent, isGroupVisible, mergeEntries, orderSubagentTree, parseSubagentRoute, statusKey,
} from '../app_front/features/native-subagents/nativeSubagentModel.js';

const lookup = (dict) => (key, vars = {}) => String(key.split('.').reduce((o, k) => o?.[k], dict) ?? key).replace(/\{(\w+)\}/g, (_, k) => String(vars[k]));
const id = (c) => `nsa_${c.repeat(32)}`;

test('row text states the kind, task and status without colour or tooltip', () => {
  for (const [lang, dict, kind] of [['en', en, 'Native subagent'], ['pl', pl, 'Natywny subagent']]) {
    const d = describeSubagent({ task: 'T', harness: 'claude', model: 'm', status: 'unknown' }, lookup(dict));
    assert.equal(d.kindLabel, kind, lang);
    assert.match(d.ariaLabel, new RegExp(kind));
    assert.equal(d.meta, 'claude · m');
    assert.notEqual(d.statusText, 'nativeSubagents.status.unknown');
  }
  assert.equal(statusKey('weird'), 'nativeSubagents.status.unknown');
});

test('i18n: en and pl define the same keys', () => {
  const flat = (o, p = '') => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' ? flat(v, `${p}${k}.`) : [`${p}${k}`])).sort();
  assert.deepEqual(flat(pl.nativeSubagents), flat(en.nativeSubagents));
});

test('navigation prefers the short title while retaining the task prompt', () => {
  const task = 'Inspect the application.\nVerify the requested behavior.';
  const d = describeSubagent({ title: ' Inspect behavior ', task }, lookup(en));
  assert.equal(d.title, 'Inspect behavior');
  assert.equal(d.task, task);
  assert.equal(describeSubagent({ task }, lookup(en)).title, 'Inspect the application. Verify the requested behavior.');
});

test('empty group invisible; nested order; closed action set is read-only', () => {
  assert.equal(isGroupVisible([]), false);
  assert.equal(isGroupVisible([{}]), true);
  const order = orderSubagentTree([{ id: 'c', parentSubagentId: 'a' }, { id: 'a' }, { id: 'b' }, { id: 'orphan', parentSubagentId: 'gone' }]);
  assert.deepEqual(order.map((o) => `${o.agent.id}:${o.depth}`), ['a:0', 'c:1', 'b:0', 'orphan:0']);
  for (const forbidden of ['send', 'fork', 'drag', 'reparent', 'archive', 'pin', 'stop', 'resume']) assert.equal(NATIVE_SUBAGENT_ACTIONS.includes(forbidden), false);
});

test('deep link round trip carries parent and projection id only', () => {
  const href = buildSubagentHref('/app?x=1', 'p1', id('a'));
  assert.equal(href, `/chat?x=1&chat=p1&subagent=${id('a')}`);
  assert.deepEqual(parseSubagentRoute(href.split('?')[1]), { parentId: 'p1', subagentId: id('a') });
  assert.equal(buildSubagentHref(href, 'p1', ''), '/chat?x=1&chat=p1');
  assert.deepEqual(parseSubagentRoute('subagent=../../etc'), { parentId: '', subagentId: '' });
});

test('merging pages never duplicates and keeps order', () => {
  assert.deepEqual(mergeEntries([{ seq: 3 }, { seq: 4 }], [{ seq: 1 }, { seq: 4 }, { seq: 5 }]).map((e) => e.seq), [1, 3, 4, 5]);
});


test('preview routes and passive parents suppress automatic runtime connections', async () => {
  const { isNativePreviewChat } = await import('../app_front/features/native-subagents/nativeSubagentModel.js');
  assert.equal(isNativePreviewChat({ id: 'p1' }, `?chat=p1&subagent=${id('a')}`), true);
  assert.equal(isNativePreviewChat({ id: 'p2' }, `?chat=p1&subagent=${id('a')}`), false);
  assert.equal(isNativePreviewChat({ id: 'p1', _nativePreviewOnly: true }, ''), true);
  assert.equal(isNativePreviewChat({ id: 'p1' }, '?chat=p1'), false);
});
