import test from 'node:test';
import assert from 'node:assert/strict';
import { pickSidebarArchiveNeighbor, readSidebarVisibleRowIds } from '../app_front/features/sidebar/sidebarArchiveNeighbor.js';

test('picks the row below the archived chat', () => {
  assert.equal(pickSidebarArchiveNeighbor(['a', 'b', 'c'], 'b', new Set(['b'])), 'c');
});

test('skips the archived subtree below the chat', () => {
  assert.equal(pickSidebarArchiveNeighbor(['a', 'b', 'b1', 'b2', 'c'], 'b', new Set(['b', 'b1', 'b2'])), 'c');
});

test('falls back to the row above for the last visible row', () => {
  assert.equal(pickSidebarArchiveNeighbor(['a', 'b', 'c'], 'c', new Set(['c'])), 'b');
});

test('returns empty when the chat is not visible or alone', () => {
  assert.equal(pickSidebarArchiveNeighbor(['a', 'b'], 'x', new Set()), '');
  assert.equal(pickSidebarArchiveNeighbor(['a'], 'a', new Set(['a'])), '');
});

function fakeRow(id, { hidden = false, archive = false, list }) {
  return {
    hidden,
    getAttribute: (name) => (name === 'data-chat-id' ? id : null),
    closest(selector) {
      if (selector === '.sidebar-archive-list') return archive ? {} : null;
      if (selector === '.sidebar-chat-list') return list;
      if (selector === '[hidden]') return hidden ? this : null;
      return null;
    },
  };
}

test('reads rendered rows of the list holding the chat, without archive and hidden rows', () => {
  const list = { rows: [] };
  const other = { rows: [] };
  list.rows.push(
    fakeRow('a', { list }),
    fakeRow('b', { list }),
    fakeRow('h', { list, hidden: true }),
    fakeRow('z', { list, archive: true }),
    fakeRow('c', { list }),
  );
  other.rows.push(fakeRow('x', { list: other }));
  list.querySelectorAll = () => list.rows;
  other.querySelectorAll = () => other.rows;
  const root = { querySelectorAll: () => [...list.rows, ...other.rows] };
  assert.deepEqual(readSidebarVisibleRowIds('b', root), ['a', 'b', 'c']);
  assert.deepEqual(readSidebarVisibleRowIds('missing', root), []);
});
