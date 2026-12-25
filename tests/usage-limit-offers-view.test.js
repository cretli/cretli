import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { flattenLit } from './helpers/flatten-lit.js';
import { feedErrorText, offerErrorText, renderOffersView, renderUnusedWeeksView } from '../app_front/features/usage/limitOffersView.js';

const t = (key) => key;
const ctx = { t, lang: 'en', onStatus: () => {} };
const row = { id: 'a', name: 'Free reset', provider: 'Claude', account: '', startsAt: '', endsAt: '2099-01-01T10:00:00.000Z', url: '', status: 'active' };

test('active offers have both decisions and the Claude instruction', () => {
  const text = flattenLit(renderOffersView([row], ctx));
  for (const key of ['markUsed', 'markSkipped', 'claudeHint', 'status.active']) assert.ok(text.includes(`usage.offers.${key}`), key);
  assert.ok(!text.includes('usage.offers.markActive'));
});

test('closed offers can be restored only before their end; script links are dropped', () => {
  const closed = flattenLit(renderOffersView([{ ...row, status: 'used', url: 'javascript:alert(1)' }], ctx));
  assert.ok(closed.includes('usage.offers.markActive'));
  assert.ok(!closed.includes('javascript:'));
  assert.ok(!flattenLit(renderOffersView([{ ...row, status: 'used', endsAt: '2020-01-01T10:00:00.000Z' }], ctx)).includes('markActive'));
  assert.ok(flattenLit(renderOffersView([], ctx)).includes('usage.offers.empty'));
});

test('unused weeks show the share and the reading time', () => {
  const text = flattenLit(renderUnusedWeeksView([{
    harness: 'claude', accountLabel: '', isLocal: true, rateLimitType: 'seven_day', resetsAt: '2026-12-27T15:00:00.000Z', observedAt: '2026-12-27T12:00:00.000Z', unusedPercent: 38,
  }], ctx));
  assert.ok(text.includes('38%'));
  assert.ok(text.includes('usage.offers.defaultAccount'));
});

test('unknown error codes fall back to a general message', () => {
  assert.equal(offerErrorText('offer_url_invalid', t), 'usage.offers.error.offer_url_invalid');
  assert.equal(offerErrorText('toString', t), 'usage.offers.saveFailed');
  assert.equal(feedErrorText('other', t), 'usage.offers.error.feed_unreachable');
});
