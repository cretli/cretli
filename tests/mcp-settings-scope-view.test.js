import test from 'node:test';
import assert from 'node:assert/strict';

const {
  availabilitySummary,
  scopeBadgeName,
  scopeFromSelection,
  scopeOptionsFrom,
  selectionFromScope,
} = await import('../app_front/features/settings/mcpScopeView.js');
const { formatUsageLine, historyQuery } = await import('../app_front/features/settings/mcpHistoryView.js');

const options = scopeOptionsFrom([
  { id: 'cretli:ws:a', label: 'Alpha' },
  { workspaceFile: '/p/beta.code-workspace' },
  { id: 'cretli:ws:a', label: 'duplicate' },
]);

test('picker options are keyed like stored scopes, deduplicated', () => {
  assert.deepEqual(options, [
    { id: 'cretli:ws:a', label: 'Alpha' },
    { id: '/p/beta.code-workspace', label: 'beta.code-workspace' },
  ]);
});

test('scope round-trips through the picker selection, multi-workspace included', () => {
  for (const scope of ['all', ['cretli:ws:a'], ['cretli:ws:a', '/p/beta.code-workspace'], ['/gone/unregistered']]) {
    const { mode, ids } = selectionFromScope(scope);
    assert.deepEqual(scopeFromSelection(mode, ids), scope);
  }
  assert.deepEqual(scopeFromSelection('selected', []), [], 'empty selection stays empty (available nowhere)');
  assert.equal(scopeFromSelection('all', ['cretli:ws:a']), 'all', 'mode all ignores leftover checks');
});

test('badge name and card summary describe the scope', () => {
  assert.equal(scopeBadgeName('all', options), 'All workspaces');
  assert.equal(scopeBadgeName(['cretli:ws:a'], options), 'Alpha');
  assert.equal(scopeBadgeName(['cretli:ws:a', 'x'], options), '2 selected');
  assert.equal(scopeBadgeName([], options), 'none');
  assert.deepEqual(availabilitySummary({ scope: 'all' }, options), { text: 'Available in: all workspaces', warning: false });
  assert.deepEqual(availabilitySummary({ scope: [] }, options), { text: 'Available in: no workspace', warning: true });
  assert.equal(availabilitySummary({ scope: ['cretli:ws:a'] }, options).text, 'Available in: 1 of 2 workspaces');
});

test('history query carries the filters; usage line summarizes counters', () => {
  const now = Date.parse('2026-11-28T12:00:00Z');
  const query = new URLSearchParams(historyQuery({ serverId: 's', tool: 'search', workspace: 'cretli:ws:a', chatId: ' c1 ', outcome: 'error', period: '24h' }, now));
  assert.equal(query.get('serverId'), 's');
  assert.equal(query.get('tool'), 'search');
  assert.equal(query.get('chatId'), 'c1');
  assert.equal(query.get('since'), '2026-11-27T12:00:00.000Z');
  assert.equal(new URLSearchParams(historyQuery({ serverId: 's', period: 'all' }, now)).has('since'), false);
  assert.equal(formatUsageLine(undefined), 'Not used yet');
  assert.match(formatUsageLine({ count: 3, errors: 1, denied: 1, p50Ms: 40, lastAt: new Date().toISOString() }), /3 call\(s\), 2 failed or denied · median 40 ms/);
});
