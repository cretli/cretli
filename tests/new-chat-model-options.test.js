import assert from 'node:assert/strict';
import { buildNewChatModelOptions, encodeNewChatModelChoice, decodeNewChatModelChoice } from '../app_front/features/chat/newChatModelOptions.js';

const translate = (key, values = {}) => `${key}${values.time || ''}`;
const harnesses = [
  { id: 'zai', label: 'Z.AI', ready: true, models: [{ value: 'z', label: 'Model Z' }] },
  { id: 'codex', label: 'Codex', ready: true, models: [{ value: 'model-10', label: 'Model 10' }, { value: 'model-2', label: 'Model 2' }, { value: 'blocked', label: 'A blocked model' }] },
  { id: 'claude', label: 'Claude', ready: false, error: 'Missing credentials', models: [] },
];
const lockouts = [{ harness: 'codex', model: 'blocked', resetAt: new Date(Date.now() + 3600000).toISOString(), code: 'usage_limit' }];
const rows = buildNewChatModelOptions(harnesses, lockouts, translate);
assert.deepEqual(rows.map((row) => row.group), ['Claude', 'Codex', 'Codex', 'Codex', 'Z.AI']);
assert.deepEqual(rows.filter((row) => row.group === 'Codex').map((row) => row.label), ['Model 2', 'Model 10', 'A blocked model']);
assert.equal(rows[0].disabled, true);
assert.equal(rows[0].description, 'Missing credentials');
assert.equal(rows[1].disabled, false);
assert.equal(rows[3].disabled, true);
assert.equal(rows[3].status, 'chat.newLimitedBadge');
assert.equal(rows[3].description, 'chat.newLimit');
assert.equal(rows[4].disabled, false);
const unknown = buildNewChatModelOptions([{ id: 'codex', label: 'Codex', ready: null, checking: true, models: [] }], [], translate);
assert.equal(unknown[0].status, 'chat.newChecking');
assert.equal(unknown[0].disabled, true);
const pending = buildNewChatModelOptions([{ id: 'claude', label: 'Claude', ready: null, checking: true,
  models: [{ value: 'opus', label: 'Opus' }] }], [], translate);
assert.equal(pending[0].disabled, false, 'a harness still being checked stays selectable');
const unknownSettled = buildNewChatModelOptions([{ id: 'claude', label: 'Claude', ready: null, checking: false,
  models: [{ value: 'opus', label: 'Opus' }] }], [], translate);
assert.equal(unknownSettled[0].disabled, true);
const checkFailed = buildNewChatModelOptions([{ id: 'claude', label: 'Claude', ready: null, checking: false, checkFailed: true,
  error: 'Check failed', models: [{ value: 'opus', label: 'Opus' }] }], [], translate);
assert.equal(checkFailed[0].disabled, false, 'a check that could not finish does not disable the model');
assert.equal(checkFailed[0].description, 'Check failed');
const settingsDisabled = buildNewChatModelOptions([{ id: 'codex', label: 'Codex', ready: true,
  models: [{ value: 'hidden-model', label: 'Hidden model', settingsDisabled: true }] }], [], translate);
assert.equal(settingsDisabled.length, 1, 'all models must include entries disabled in settings');
assert.equal(settingsDisabled[0].disabled, true);
assert.equal(settingsDisabled[0].description, 'chat.newModelDisabledSettings');
// Effort variants: readable name, effort pill, raw id as meta; label keeps both for aria.
const [effortRow] = buildNewChatModelOptions([{ id: 'claude', label: 'Claude', ready: true,
  models: [{ value: 'claude-opus-5-5::effort=high', label: 'Opus 5.5 — HIGH' }] }], [], translate);
assert.equal(effortRow.name, 'Opus 5.5');
assert.equal(effortRow.tag, 'sdkBlock.effortLevel.high');
assert.equal(effortRow.meta, 'claude-opus-5-5');
assert.equal(effortRow.label, 'Opus 5.5 · sdkBlock.effortLevel.high');
// Variants of one model share a collapse key and carry a chip label and order.
assert.equal(effortRow.variantOf, 'claude\u0000claude-opus-5-5');
assert.equal(effortRow.variantLabel, 'sdkBlock.effortShort.high');
assert.equal(effortRow.variantRank, 2);
// Antigravity effort variants collapse the same way across low/medium/high/xhigh.
const agRows = buildNewChatModelOptions([{ id: 'antigravity', label: 'Antigravity', ready: true, models: [
  { value: 'gemini-4-neon::effort=low', label: 'Gemini 4 Neon — LOW' },
  { value: 'gemini-4-neon::effort=medium', label: 'Gemini 4 Neon — MEDIUM', isDefault: true },
  { value: 'gemini-4-neon::effort=high', label: 'Gemini 4 Neon — HIGH' },
  { value: 'gemini-4-neon::effort=xhigh', label: 'Gemini 4 Neon — XHIGH' },
] }], [], translate);
assert.ok(agRows.every((row) => row.variantOf === 'antigravity\u0000gemini-4-neon'));
assert.ok(agRows.every((row) => row.name === 'Gemini 4 Neon'));
assert.deepEqual(agRows.map((row) => row.variantRank).sort((a, b) => a - b), [0, 1, 2, 3]);
const [plainRow] = buildNewChatModelOptions([{ id: 'codex', label: 'Codex', ready: true,
  models: [{ value: 'model-y', label: 'Model Y' }] }], [], translate);
assert.equal(plainRow.variantOf, undefined, 'a model without effort is never collapsed');
const pair = encodeNewChatModelChoice('codex', 'model-a::reasoning=high');
assert.deepEqual(decodeNewChatModelChoice(pair), { harness: 'codex', model: 'model-a::reasoning=high' });
for (const invalid of ['bad', '{}', '[1,2]', '["codex"]']) assert.equal(decodeNewChatModelChoice(invalid), null);
assert.equal(harnesses[0].id, 'zai', 'building the picker must not sort the source catalog');
console.log('new-chat-model-options.test.js OK');
