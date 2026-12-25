import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { CrDecisionStack } from '../app_front/features/decisions/cr-decision-stack.js';

test('background rows update only the badge until a full deck replaces them', () => {
  const badge = { textContent: '', hidden: true };
  const host = new CrDecisionStack();
  host.settledIds = new Map([['answered', Date.now()]]);
  host.isAnswerInProgress = (id) => id === 'sending';
  const previous = globalThis.document;
  try {
    globalThis.document = /** @type {any} */ ({ getElementById: () => badge });
    host.setBadgeRows(['open', 'answered', 'sending'].map((id) => ({ id, status: 'pending' })));
    assert.equal(badge.textContent, '1');
    assert.equal(badge.hidden, false);
    assert.deepEqual(host.cards, []);
    host.setCards([]);
    host.syncHeaderBadge();
    assert.equal(badge.hidden, true);
  } finally {
    globalThis.document = previous;
  }
});
