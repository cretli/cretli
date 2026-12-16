import test from 'node:test';
import assert from 'node:assert/strict';
import {
  listDirtyDraftKeys,
  mergeFreshSidebarPayload,
  snapshotDraftEntry,
} from '../app_front/app/appShell/workspaceSidebarFreshPayload.js';

test('a stale tab editing one workspace keeps colours set elsewhere', () => {
  // This tab rendered before another device coloured /w/b.
  const draft = {
    '/w/a': { label: '', color: '', icon: '' },
    '/w/b': { label: '', color: '', icon: '' },
  };
  const baseline = Object.fromEntries(Object.entries(draft).map(([k, v]) => [k, snapshotDraftEntry(v)]));
  draft['/w/a'] = { ...draft['/w/a'], label: 'Alpha' };
  const dirtyKeys = listDirtyDraftKeys(draft, baseline);
  assert.deepEqual(dirtyKeys, ['/w/a']);
  const payload = mergeFreshSidebarPayload({
    freshConfig: { '/w/b': { color: 'red' } },
    draftPayload: { '/w/a': { label: 'Alpha', color: '', icon: '' }, '/w/b': { color: '', icon: '' } },
    dirtyKeys,
  });
  assert.deepEqual(payload, { '/w/a': { label: 'Alpha', color: '', icon: '' }, '/w/b': { color: 'red' } });
});

test('a dirty key absent from the draft payload is cleared', () => {
  const payload = mergeFreshSidebarPayload({
    freshConfig: { '/w/a': { color: 'blue' }, '/w/b': { color: 'red' } },
    draftPayload: {},
    dirtyKeys: ['/w/a'],
  });
  assert.deepEqual(payload, { '/w/b': { color: 'red' } });
});

test('a card deleted from the draft (workspace clone) is removed on save', () => {
  const cloneKey = '/w/a.code-workspace#clone-x1';
  const draft = {
    '/w/a.code-workspace': { folder: '/w/a' },
    [cloneKey]: { folder: '/w/a2', workspaceFile: '/w/a.code-workspace' },
  };
  const baseline = Object.fromEntries(Object.entries(draft).map(([k, v]) => [k, snapshotDraftEntry(v)]));
  delete draft[cloneKey];
  const dirtyKeys = listDirtyDraftKeys(draft, baseline);
  assert.deepEqual(dirtyKeys, [cloneKey]);
  const payload = mergeFreshSidebarPayload({
    freshConfig: { '/w/a.code-workspace': { folder: '/w/a' }, [cloneKey]: { folder: '/w/a2' } },
    draftPayload: { '/w/a.code-workspace': { folder: '/w/a' } },
    dirtyKeys,
  });
  assert.deepEqual(payload, { '/w/a.code-workspace': { folder: '/w/a' } });
});

test('without fresh server state the draft payload is used as before', () => {
  const draftPayload = { '/w/a': { color: 'green' } };
  assert.equal(mergeFreshSidebarPayload({ freshConfig: null, draftPayload, dirtyKeys: [] }), draftPayload);
});
