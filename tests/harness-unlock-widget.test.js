import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import { validateChatWidget } from '../lib/chat-widgets/registry.js';
import {
  buildHarnessUnlockWidgetModel,
  describeHarnessUnlockWidgetLine,
} from '../lib/chat-widgets/types/harness-unlock.js';

assert.equal(validateChatWidget('harness_unlock', { harness: 'antigravity' }).ok, true);
assert.equal(validateChatWidget('harness_unlock', {}).code, 'invalid_widget_props');
assert.equal(validateChatWidget('harness_unlock', { harness: '../x' }).code, 'invalid_widget_props');
assert.equal(validateChatWidget('harness_unlock', { harness: 'antigravity', unlock: true }).code, 'invalid_widget_props');

const model = buildHarnessUnlockWidgetModel({
  ok: true,
  lockouts: [
    { harness: 'antigravity', model: '', quotaPool: 'gemini', resetAt: '2030-01-01T00:00:00.000Z', code: 'usage_limit' },
    { harness: 'antigravity', model: '', resetAt: '2030-01-02T00:00:00.000Z' },
    { harness: 'codex', model: '', resetAt: '2030-01-01T00:00:00.000Z' },
  ],
}, 'antigravity');
assert.deepEqual(model.lockouts.map((row) => [row.scope, row.name]), [['pool', 'gemini'], ['harness', '']]);
assert.match(describeHarnessUnlockWidgetLine(model), /pool gemini until .*whole harness until .*Only the human/);
assert.equal(buildHarnessUnlockWidgetModel(null, 'antigravity').available, false);
assert.match(describeHarnessUnlockWidgetLine(buildHarnessUnlockWidgetModel({ ok: true, lockouts: [] }, 'codex')), /no active lockout/);

console.log('harness-unlock-widget.test.js OK');
