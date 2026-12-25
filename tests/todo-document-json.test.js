import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTodoDocumentSerializer, freezeJsonValue, freezeTodoRowValues, isFrozenJsonValue } from '../lib/persist/todo-document-json.js';

const FILE = '/data/todos/a.json';
const row = (id, extra = {}) => ({ id, title: `Zażółć ${id}`, status: 'idea', review: { code: { state: 'none' } }, ...extra });
const doc = (items) => ({ version: 3, updatedAt: '2026-01-01T00:00:00.000Z', items, idempotency: { k: { hash: 'h', todoId: 'a' } } });

/** @param {ReturnType<typeof createTodoDocumentSerializer>} serializer @param {any} value */
const check = (serializer, value) => assert.equal(serializer.serialize(FILE, value).toString('utf8'), JSON.stringify(value));

test('the bytes always equal JSON.stringify of the document', () => {
  const serializer = createTodoDocumentSerializer();
  const a = row('a');
  const b = row('b', { plan: { markdown: 'x\n"y" 😀' }, skipped: undefined });
  check(serializer, doc([]));
  check(serializer, doc([a, b]));
  check(serializer, doc([{ ...b }, { ...a }]));
  check(serializer, doc([{ ...a, title: 'new' }, { ...b, review: { code: { state: 'passed' } } }]));
  check(serializer, doc([{ ...b, extra: 1 }]));
  const { title, ...rest } = b;
  check(serializer, doc([rest]));
  check(serializer, doc([{ title, ...rest }]));
  check(serializer, doc([a, { ...a, status: 'done' }]));
});

test('unchanged rows are not serialized again', () => {
  const serializer = createTodoDocumentSerializer();
  let reads = 0;
  const original = JSON.stringify;
  const items = [row('a'), row('b')];
  serializer.serialize(FILE, doc(items));
  JSON.stringify = /** @type {any} */ ((value, ...rest) => {
    if (value && value.title) reads += 1;
    return original(value, ...rest);
  });
  try {
    serializer.serialize(FILE, doc([{ ...items[0] }, { ...items[1], status: 'done' }]));
  } finally {
    JSON.stringify = original;
  }
  assert.equal(reads, 1);
});

test('an in-place edit of a saved nested value throws instead of being lost', () => {
  const serializer = createTodoDocumentSerializer();
  const a = row('a');
  serializer.serialize(FILE, doc([a]));
  assert.throws(() => { a.review.code.state = 'passed'; }, TypeError);
  a.review = { code: { state: 'passed' } };
  check(serializer, doc([a]));
});

test('new material references with the same content reuse the row, other references do not', () => {
  const serializer = createTodoDocumentSerializer();
  const ref = (hash) => ({ $ref: `sha256:${hash}`, bytes: 10 });
  check(serializer, doc([row('a', { leafMaterial: ref('1') })]));
  check(serializer, doc([row('a', { leafMaterial: ref('1') })]));
  check(serializer, doc([row('a', { leafMaterial: ref('2') })]));
});

test('a freshly read row keeps its fields editable, its nested values read-only and its accessors unread', () => {
  let read = 0;
  const a = row('a', { operationReceipts: { one: {} } });
  Object.defineProperty(a, 'leafMaterial', { enumerable: true, get() { read += 1; return {}; } });
  freezeTodoRowValues(a);
  assert.equal(read, 0);
  a.title = 'new';
  a.operationReceipts.one.resultRevision = 'r';
  assert.throws(() => { a.review.code.state = 'passed'; }, TypeError);
});

test('only plain data counts as frozen', () => {
  const dated = { at: new Date() };
  assert.equal(freezeJsonValue(dated), false);
  assert.equal(isFrozenJsonValue(dated), false);
  const getter = { get x() { return 1; } };
  assert.equal(freezeJsonValue(getter), false);
  const plain = { list: [{ a: 1 }] };
  assert.equal(freezeJsonValue(plain), true);
  assert.ok(isFrozenJsonValue(plain) && Object.isFrozen(plain.list[0]));
});
