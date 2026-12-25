import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeTempDir } from './helpers/temp-dir.js';
import { recordUsage } from '../lib/usage/usage-ledger.ts';
import { apiKeyTag } from '../lib/usage/api-key-tag.js';
import { readApiKeyCosts } from '../lib/usage/api-key-costs.js';
import { apiKeyCycle } from '../app_front/features/usage/apiKeyCycle.js';

test('costs keep key rotation separate and exclude plans, child totals and untagged calls', () => {
  const dataDir = makeTempDir('cretli-key-costs-');
  const now = Date.parse('2026-03-19T12:00:00Z');
  const event = { at: new Date(now).toISOString(), provider: 'openai', model: 'gpt-4o-mini',
    feature: 'auto-title', tokens: { textInput: 1000 }, keyTag: apiKeyTag('fixture-one') };
  for (const patch of [{}, {}, { keyTag: apiKeyTag('fixture-two') }, { provider: 'other', model: 'unknown-price' },
    { billingMode: 'subscription' }, { accountingScope: 'consolidated' }, { keyTag: 'fixture-invalid' }]) {
    recordUsage({ ...event, ...patch }, { dataDir, now });
  }
  const { rows, today, recent } = readApiKeyCosts({ dataDir, now });
  assert.equal(recent.length, 4);
  assert.equal(recent[0].feature, 'auto-title');
  assert.equal(recent[0].usd, 0.00015);
  assert.equal(rows.length, 3);
  assert.equal(JSON.stringify(rows).includes('fixture'), false);
  assert.equal(rows.find(row => row.tokens === 2000).keyTag, event.keyTag);
  const cycle = apiKeyCycle(today, rows, 18, 1);
  assert.equal(cycle.missing, 1);
  assert.equal(cycle.micros, 450);
  assert.deepEqual(cycle.keys.map(key => key.micros), [300, 150]);
});

test('short months, year rollover, renewal and warning thresholds', () => {
  const row = { day: '2026-02-28', micros: 800000, tokens: 10, missing: 0 };
  const rows = [row, { ...row, day: '2026-03-18', micros: 200000 }];
  assert.equal(apiKeyCycle('2026-03-17', rows, 31, 1).percent, 80);
  assert.equal(apiKeyCycle('2026-03-18', rows, 31, 1).percent, 100);
  assert.equal(apiKeyCycle('2026-03-18', rows, 18, 1).percent, 20);
  assert.equal(apiKeyCycle('2026-03-18', rows, 18, 0).percent, null);
  assert.equal(apiKeyCycle('2026-01-02', [], 18, 0).start, '2025-12-18');
});
