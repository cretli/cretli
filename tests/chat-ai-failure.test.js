import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createChatAiReporter } from '../lib/notifications/chat-ai-failure.js';
import { validatePublishInput } from '../lib/notifications/notification-store.ts';

test('chat AI notices deduplicate across chats until recovery and never include API error payloads', () => {
  const rows = [];
  let tick = 1;
  const reporter = createChatAiReporter(async (row) => rows.push(row), () => tick++);
  const error = Object.assign(new Error('private payload'), { status: 429 });
  const issue = reporter.failure('replies', 'gemini', error);
  assert.equal(issue.kind, 'limit');
  reporter.failure('replies', 'gemini', error);
  assert.equal(rows.length, 1);
  assert.match(rows[0].title, /Gemini.*429/);
  assert.match(rows[0].actionUrl, /chat-quick-replies$/);
  reporter.failure('titles', 'claude-api', { status: 401 });
  assert.match(rows[1].title, /Claude API.*401/);
  assert.match(rows[1].actionUrl, /harness-claude-keys$/);
  reporter.success('replies', 'gemini');
  reporter.failure('replies', 'gemini', error);
  assert.equal(rows.length, 3);
  assert.notEqual(rows[0].fingerprint, rows[2].fingerprint);
  for (const row of rows) assert.equal(validatePublishInput(row).ok, true);
  assert.doesNotMatch(JSON.stringify({ rows, issue }), /private payload/);
});

test('configuration warnings recover independently of API failures', () => {
  const rows = [];
  const reporter = createChatAiReporter(async row => rows.push(row));
  const report = (error, provider = 'claude-api') => reporter.failure('replies', provider, error);
  const plan = { reason: 'http_only' };
  assert.deepEqual(report(plan, 'claude'), {
    label: 'Claude', kind: 'subscription', tab: 'chat-quick-replies', status: 0,
  });
  report(plan, 'claude');
  assert.equal(rows.length, 1);
  assert.match(rows[0].body, /Ollam/);
  assert.equal(report({ reason: 'no_key' }).tab, 'harness-claude-keys');
  assert.equal(report({ status: 401 }).kind, 'auth');
  reporter.providerReady('replies');
  report({ status: 401 });
  assert.equal(rows.length, 3);
  assert.equal(report({ status: 403 }).kind, 'forbidden');
  report(plan, 'claude');
  assert.equal(rows.length, 5);
  for (const row of rows) assert.equal(validatePublishInput(row).ok, true);
});
