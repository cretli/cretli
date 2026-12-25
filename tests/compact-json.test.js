import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import v8 from 'node:v8';
import vm from 'node:vm';
import { cloneJsonValue, compactJsonValue } from '../lib/persist/compact-json.js';

const sample = () => ({
  id: 'row-1', empty: '', zero: 0, off: false, none: null, long: 'x'.repeat(300),
  folder: '/srv/example/project', nested: { b: 1, a: [1, 'some repeated value', null, { deep: ['some repeated value'] }] },
  list: [], shell: {},
});

test('compacting keeps values, key order and JSON text', () => {
  const text = JSON.stringify(sample());
  const compact = compactJsonValue(JSON.parse(text));
  assert.deepStrictEqual(compact, sample());
  assert.equal(JSON.stringify(compact), text);
  for (const value of [null, 0, true, 'text', []]) assert.deepStrictEqual(compactJsonValue(value), value);
});

test('a clone shares no nested object with its source', () => {
  const source = sample();
  const copy = cloneJsonValue(source);
  assert.deepStrictEqual(copy, source);
  assert.equal(JSON.stringify(copy), JSON.stringify(source));
  copy.nested.a[3].deep.push('added');
  copy.nested.b = 2;
  copy.list.push(1);
  copy.shell.key = 1;
  assert.deepStrictEqual(source, sample());
});

test('a clone of a frozen row is editable', () => {
  const source = Object.freeze({ list: Object.freeze([Object.freeze({ a: 1 })]) });
  const copy = cloneJsonValue(source);
  copy.list[0].a = 2;
  copy.list.push({});
  assert.equal(source.list[0].a, 1);
});

test('wide cached rows stay well below the size of key-by-key copies', () => {
  v8.setFlagsFromString('--expose-gc');
  const gc = vm.runInNewContext('gc');
  const used = () => { gc(); gc(); return process.memoryUsage().heapUsed; };
  const ROWS = 2000;
  // Stored rows come from many versions of the code, so their key sets differ; identical rows would not show it.
  const sources = Array.from({ length: ROWS }, (_, n) => JSON.parse(JSON.stringify(
    Object.fromEntries(Array.from({ length: 100 }, (__, i) => [`field${i}`, i]).filter(([, i]) => (Number(i) * 7 + n) % 11 !== 0)),
  )));
  const measure = (/** @type {(row: any) => any} */ make) => {
    const before = used();
    const rows = sources.map((row) => make(row));
    const bytes = used() - before;
    assert.equal(rows.length, ROWS);
    return bytes / ROWS;
  };
  const keyByKey = measure((row) => { const out = {}; for (const key in row) out[key] = row[key]; return out; });
  const cloned = measure(cloneJsonValue);
  assert.ok(cloned < keyByKey / 2, `clone ${Math.round(cloned)} B per row, key by key ${Math.round(keyByKey)} B`);
});
