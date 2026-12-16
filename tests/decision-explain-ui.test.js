import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { EXPLAIN_SECTION_KEYS, explainStateView, freshnessView } from '../app_front/features/decisions/decisionExplainModel.js';
import { EXPLAIN_SECTIONS } from '../lib/decisions/decision-explain.js';
import { en } from '../app_front/i18n/en.js';
import { pl } from '../app_front/i18n/pl.js';

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const sections = { origin: 'From the Watcher.', about: 'Retry or not.', options: 'Resume / Defer.', freshness: 'Current.' };

test('client and server agree on the four sections', () => {
  assert.deepEqual([...EXPLAIN_SECTION_KEYS], [...EXPLAIN_SECTIONS]);
});

test('explain view: loading, error, the four AI sections and the disabled/unavailable notices', () => {
  assert.equal(explainStateView(null).kind, 'idle');
  assert.equal(explainStateView({ loading: true }).kind, 'loading');
  assert.equal(explainStateView({ error: true }).kind, 'error');
  const ready = explainStateView({ data: { ok: true, freshness: { stale: false }, ai: { enabled: true, status: 'generated', sections } } });
  assert.equal(ready.kind, 'ready');
  assert.equal(ready.aiNotice, '');
  assert.deepEqual(ready.sections.map((s) => s.key), ['origin', 'about', 'options', 'freshness']);
  const off = explainStateView({ data: { ok: true, freshness: { stale: true }, ai: { enabled: false, status: 'disabled', sections: null } } });
  assert.equal(off.kind, 'ready');
  assert.equal(off.aiNotice, 'disabled');
  assert.deepEqual(off.sections, []);
  assert.equal(explainStateView({ data: { ok: true, ai: { enabled: true, status: 'unavailable' } } }).aiNotice, 'unavailable');
  assert.equal(explainStateView({ data: { ok: true, ai: { enabled: true, status: 'error' } } }).aiNotice, 'error');
});

test('freshness view maps server reason codes to i18n keys with todo titles', () => {
  const view = freshnessView({ stale: true, reasons: [
    { code: 'todo_status_changed', todoId: 't1', from: 'idea', to: 'ready' },
    { code: 'something_new' },
  ] }, (id) => (id === 't1' ? 'Leaf one' : ''));
  assert.equal(view.stale, true);
  assert.deepEqual(view.lines, [{ key: 'decisions.explain.reason.todo_status_changed', vars: { todo: 'Leaf one', from: 'idea', to: 'ready' } }]);
  assert.deepEqual(freshnessView({ stale: true, reasons: [{ code: 'something_new' }] }).lines.map((l) => l.key), ['decisions.explain.reason.unknown']);
  assert.deepEqual(freshnessView({ stale: false, reasons: [] }), { stale: false, lines: [] });
});

test('every reason, section and AI notice has a string in both languages', () => {
  for (const dict of [en, pl]) {
    const explain = dict.decisions.explain;
    for (const code of ['card_closed', 'todo_missing', 'scope_changed', 'todo_done', 'todo_status_changed', 'integration_changed', 'blocker_cleared', 'plan_approved', 'unknown']) {
      assert.equal(typeof explain.reason[code], 'string', code);
    }
    for (const key of EXPLAIN_SECTION_KEYS) assert.equal(typeof explain.section[key], 'string', key);
    for (const key of ['disabled', 'unavailable', 'error']) assert.equal(typeof explain.ai[key], 'string', key);
    for (const key of ['button', 'hide', 'loading', 'error', 'aiLabel', 'current', 'stale', 'toggle', 'configure', 'reasonHttpOnly', 'reasonHarnessDisabled']) assert.equal(typeof explain[key], 'string', key);
  }
});

test('shared card renders Explain for the panel and the widget; AI text is bound as text, never HTML', () => {
  const host = read('app_front/features/decisions/decisionCardHost.js');
  assert.match(host, /renderExplainButton\(host, card\)/);
  assert.match(host, /renderDecisionExplanation\(host, card\)/);
  assert.match(read('app_front/features/chat/widgets/decision/cr-decision-widget.js'), /DecisionCardHostMixin/);
  const summary = read('app_front/features/decisions/aiSummary.js');
  assert.doesNotMatch(summary, /unsafeHTML|innerHTML/);
  assert.match(summary, /data-ai-label/);
  const stack = read('app_front/features/decisions/cr-decision-stack.js');
  assert.match(stack, /\/api\/decisions\/explain\/settings/);
  assert.match(stack, /settingsTab:\s*'chat-aux-ai'/);
  assert.match(stack, /data-decision-explain-configure/);
});

test('plan explanation displays content sections with PL and EN labels', async () => {
  const { PLAN_EXPLAIN_SECTION_KEYS } = await import('../app_front/features/decisions/decisionExplainModel.js');
  const { PLAN_EXPLAIN_SECTIONS } = await import('../lib/decisions/decision-explain.js');
  assert.deepEqual(PLAN_EXPLAIN_SECTION_KEYS, PLAN_EXPLAIN_SECTIONS);
  const sections = { about: 'Files', change: 'Effect', risk: 'Regression', options: 'Approve/reject' };
  const view = explainStateView({ data: { ok: true, ai: { enabled: true, status: 'generated', sections } } });
  assert.deepEqual(view.sections.map((s) => s.key), PLAN_EXPLAIN_SECTION_KEYS);
  for (const lang of [pl, en]) for (const key of PLAN_EXPLAIN_SECTION_KEYS) assert.ok(lang.decisions.explain.section[key]);
});
