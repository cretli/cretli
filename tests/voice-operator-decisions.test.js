/**
 * Voice as the operator interface (ADR docs/operator-internal-decision.md §10 and the
 * owner amendment of 2026-11-11): the server refuses voice resolutions it must refuse on
 * the existing human route, the full voice authority setting is opt-in and audited, and
 * the voice policy rules (name repeat, 60 s window, passphrase, touch-only matters) hold.
 */
import './helpers/isolated-data-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import express from 'express';
import { makeTempDir } from './helpers/temp-dir.js';
import { ISOLATED_DATA_DIR as dataDir } from './helpers/isolated-data-dir.js';
import { setPassword, createSession, getCsrfTokenForSessionToken, AUTH_CSRF_HEADER, requireAuth } from '../lib/auth.js';
import { addTodo, getTodo, updateTodo } from '../lib/persist/todos-store.js';
import { createDecision, closeDecisionStores, getDecision } from '../lib/decisions/decision-store.js';
import { registerDecisionsRoutes } from '../lib/routes/decisions-routes.js';
import { registerVoiceRoutes } from '../lib/routes/voice-routes.js';
import {
  classifyVoiceDecision, createVoiceDecisionWindow, deriveVoicePassphrase, evaluateVoiceDecisionRequest, spokenNameMatchesCard,
  touchOnlyMatter, verifyVoicePassphrase, voiceCardName, VOICE_DECISION_WINDOW_MS,
} from '../lib/voice/voice-decision-policy.js';
import { listVoiceAuthorityAudit, readVoiceAuthority, readVoiceAuthorityPolicy, updateVoiceAuthority } from '../lib/voice/voice-authority-store.js';

const ITERATIONS = 10_000;
const PASSPHRASE = 'zielony most';

const cwd = makeTempDir('cretli-voice-decisions-');
setPassword('voice-decision-test-password');
const session = createSession();
const agentSession = createSession({ agentSession: true });
const cookie = (token) => `cr_session=${encodeURIComponent(token)}`;
const humanHeaders = { cookie: cookie(session), [AUTH_CSRF_HEADER]: getCsrfTokenForSessionToken(session) };
const agentHeaders = { cookie: cookie(agentSession), [AUTH_CSRF_HEADER]: getCsrfTokenForSessionToken(agentSession) };
const app = express();
app.use(express.json());
app.use(requireAuth);
registerDecisionsRoutes(app, { dataDir, getCurrentCwd: () => cwd });
registerVoiceRoutes(app, { dataDir, recordUsage: () => null });
const server = await new Promise((resolve) => {
  const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await closeDecisionStores();
});
const base = `http://127.0.0.1:${server.address().port}`;
async function request(method, url, headers = {}, body) {
  const response = await fetch(base + url, {
    method, headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: await response.json() };
}

/** Voice binding as the client sends it after a read-out, name repeat and passphrase check. */
function voiceBinding(card, extra = {}) {
  return {
    cardId: card.id, revision: card.revision, workspaceFolder: card.workspaceFolder, chatId: String(card.subject?.chatId || 'chat-1'),
    readAt: Date.now(), readInSession: true, nameConfirmed: true, passphraseVerified: true, ...extra,
  };
}

async function questionCard(title, options = [{ id: 'a', label: 'Retry', effect: 'Retry the run' }, { id: 'b', label: 'Defer', effect: 'Defer it' }]) {
  return createDecision(dataDir, {
    kind: 'needs_human', workspaceFolder: cwd, subject: { chatId: 'chat-1', updatedAt: '1' },
    title, dedupeKey: `voice:${randomUUID()}`, options,
  });
}

async function planCard(title) {
  const created = await addTodo(dataDir, cwd, { title });
  await updateTodo(dataDir, cwd, created.item.id, { plan: { markdown: `Plan for ${title}`, updatedAt: new Date().toISOString() } });
  const listed = await request('GET', '/api/decisions', humanHeaders);
  const card = listed.body.items.find((item) => item.subject.todoId === created.item.id);
  assert.ok(card, 'plan approval card created');
  assert.equal(card.kind, 'plan_approval');
  return { card, todoId: created.item.id };
}

function resetAuthority() {
  fs.rmSync(path.join(dataDir, 'voice', 'authority.json'), { force: true });
}

test('policy: tiers, touch-only matters and the human-only kinds', () => {
  const plan = { id: 'p', kind: 'plan_approval', title: 'Approve plan: Login refactor', options: [{ id: 'approve', label: 'Approve plan' }] };
  assert.deepEqual(classifyVoiceDecision(plan, 'approve', {}), { ok: false, tier: 'full_voice', code: 'full_voice_disabled' });
  assert.deepEqual(classifyVoiceDecision(plan, 'approve', { fullVoiceAuthority: true }), { ok: true, tier: 'full_voice' });
  for (const kind of ['integration', 'policy_upgrade']) {
    assert.equal(classifyVoiceDecision({ ...plan, kind }, 'approve', {}).code, 'full_voice_disabled', kind);
    assert.equal(classifyVoiceDecision({ ...plan, kind }, 'approve', { fullVoiceAuthority: true }).ok, true, kind);
  }
  // doc_proposal and unknown human-only kinds never go by voice.
  assert.equal(classifyVoiceDecision({ ...plan, kind: 'doc_proposal' }, 'approve', { fullVoiceAuthority: true }).tier, 'touch_only');
  assert.equal(classifyVoiceDecision({ ...plan, kind: 'new_kind', humanOnly: true }, 'approve', { fullVoiceAuthority: true }).tier, 'touch_only');
  assert.deepEqual(classifyVoiceDecision({ id: 'q', kind: 'needs_human', title: 'Retry the build?', options: [{ id: 'a', label: 'Retry' }] }, 'a', {}), { ok: true, tier: 'voice' });

  const touch = [
    ['Push the release branch to main?', 'push_merge'],
    ['Scalić gałąź do głównej?', 'push_merge'],
    ['Run the cutover on production data', 'real_data'],
    ['Rotate the API key of the bot', 'secrets'],
    ['Zmień hasło do bazy', 'secrets'],
    ['Always allow this harness', 'grants'],
    ['Turn off the kill-switch', 'kill_switch'],
  ];
  for (const [title, matter] of touch) {
    const card = { id: 't', kind: 'needs_human', title, options: [{ id: 'a', label: 'Yes' }] };
    assert.equal(touchOnlyMatter(card, 'a'), matter, title);
    // Touch-only stays touch-only even with full voice authority on.
    assert.equal(classifyVoiceDecision(card, 'a', { fullVoiceAuthority: true }).tier, 'touch_only', title);
  }
  // The option text counts too; the summary (context) does not.
  assert.equal(touchOnlyMatter({ kind: 'question', title: 'Next step', summary: 'Earlier we pushed to main', options: [{ id: 'a', label: 'Retry' }] }, 'a'), '');
  assert.equal(touchOnlyMatter({ kind: 'question', title: 'Next step', options: [{ id: 'a', label: 'Merge into main now' }] }, 'a'), 'push_merge');
  assert.equal(touchOnlyMatter({ kind: 'permission', title: 'Bash', options: [{ id: 'always', label: 'Always' }] }, 'always'), 'grants');
  // Integration attests a merge already made: the card itself is not a push.
  assert.equal(touchOnlyMatter({ kind: 'integration', title: 'Integrate: Login refactor', options: [{ id: 'confirm', label: 'Confirm integration', effect: 'Attests the verified code change is integrated; the todo can close.' }] }, 'confirm'), '');
});

test('policy: the spoken name must repeat the card name; a bare yes or another card never matches', () => {
  const card = { id: 'c1', kind: 'needs_human', title: 'Watcher needs your decision', options: [] };
  const other = { id: 'c2', kind: 'plan_approval', title: 'Approve plan: Login refactor for mobile', options: [] };
  assert.equal(voiceCardName(card), 'watcher needs your');
  assert.equal(voiceCardName(other), 'login refactor for');
  assert.equal(spokenNameMatchesCard('tak', card), false);
  assert.equal(spokenNameMatchesCard('yes, confirm', card), false);
  assert.equal(spokenNameMatchesCard('', card), false);
  assert.equal(spokenNameMatchesCard('Watcher needs your decision, option one', card), true);
  assert.equal(spokenNameMatchesCard('login refactor for mobile', card), false);
  assert.equal(spokenNameMatchesCard('Login refactor for', other), true);
  // Ids and numbers are not part of a spoken name.
  assert.equal(voiceCardName({ title: 'Integrate: 6. Głos 0a9cccfb jako interfejs operatora' }), 'glos jako interfejs');
});

test('policy: the read-aloud window is bound to card id, revision, workspace and chat and lasts 60 s', () => {
  let clock = 1_000_000;
  const window = createVoiceDecisionWindow({ now: () => clock });
  const card = { id: 'c1', revision: 3, workspaceFolder: '/ws', subject: { chatId: 'chat-1' } };
  assert.equal(window.check(card).code, 'not_read');
  window.noteRead(card);
  assert.equal(window.check(card).ok, true);
  assert.equal(window.check({ ...card, revision: 4 }).code, 'stale');
  assert.equal(window.check({ ...card, workspaceFolder: '/other' }).code, 'window_mismatch');
  assert.equal(window.check({ ...card, subject: { chatId: 'chat-2' } }).code, 'window_mismatch');
  assert.equal(window.check({ ...card, id: 'c2' }).code, 'not_read');
  clock += VOICE_DECISION_WINDOW_MS + 1;
  assert.equal(window.check(card).code, 'window_expired');
  window.noteRead(card);
  window.clear();
  assert.equal(window.check(card).code, 'window_expired');
  window.reset();
  assert.equal(window.check(card).code, 'not_read');
});

test('policy: passphrase is a salted PBKDF2 record; wrong or empty passphrases fail', async () => {
  const record = await deriveVoicePassphrase(PASSPHRASE, { iterations: ITERATIONS });
  assert.match(record.hash, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(record).includes('zielony'), false);
  assert.equal(await verifyVoicePassphrase('Zielony  most!', record), true);
  assert.equal(await verifyVoicePassphrase('czerwony most', record), false);
  assert.equal(await verifyVoicePassphrase('', record), false);
  assert.equal(await verifyVoicePassphrase(PASSPHRASE, null), false);
  await assert.rejects(() => deriveVoicePassphrase('ab'), /passphrase_too_short/);
});

test('policy: server evaluation of a voice request', () => {
  const card = { id: 'c1', revision: 2, kind: 'plan_approval', workspaceFolder: '/ws', subject: { todoId: 't1' }, title: 'Approve plan: Login', options: [{ id: 'approve', label: 'Approve plan' }] };
  const on = { fullVoiceAuthority: true, passphraseSet: true };
  const voice = { cardId: 'c1', revision: 2, workspaceFolder: '/ws', chatId: 'chat-1', readAt: 1_000_000, readInSession: true, nameConfirmed: true, passphraseVerified: true };
  const evaluate = (patch = {}, authority = on, now = 1_010_000) => evaluateVoiceDecisionRequest({ card, optionId: 'approve', voice: { ...voice, ...patch }, authority, now });
  assert.deepEqual(evaluate(), { ok: true, tier: 'full_voice' });
  assert.equal(evaluate({}, { fullVoiceAuthority: false, passphraseSet: true }).code, 'VOICE_FULL_AUTHORITY_DISABLED');
  assert.equal(evaluate({}, { fullVoiceAuthority: true, passphraseSet: false }).code, 'VOICE_PASSPHRASE_NOT_SET');
  assert.equal(evaluate({ passphraseVerified: false }).code, 'VOICE_PASSPHRASE_REQUIRED');
  assert.equal(evaluate({ nameConfirmed: false }).code, 'VOICE_NOT_CONFIRMED');
  assert.equal(evaluate({ readInSession: false }).code, 'VOICE_NOT_CONFIRMED');
  assert.equal(evaluate({ revision: 1 }).code, 'VOICE_WINDOW_MISMATCH');
  assert.equal(evaluate({ cardId: 'c2' }).code, 'VOICE_WINDOW_MISMATCH');
  assert.equal(evaluate({ workspaceFolder: '/other' }).code, 'VOICE_WINDOW_MISMATCH');
  assert.equal(evaluate({}, on, 1_000_000 + VOICE_DECISION_WINDOW_MS + 1).code, 'VOICE_WINDOW_EXPIRED');
  assert.equal(evaluate({ readAt: 2_000_000 }).code, 'VOICE_WINDOW_EXPIRED');
  assert.equal(evaluateVoiceDecisionRequest({ card, optionId: 'approve', voice: null, authority: on }).code, 'VOICE_NOT_CONFIRMED');
  const push = { ...card, kind: 'needs_human', title: 'Push to main?', options: [{ id: 'yes', label: 'Push' }] };
  assert.equal(evaluateVoiceDecisionRequest({ card: push, optionId: 'yes', voice, authority: on }).code, 'VOICE_TOUCH_ONLY');
});

test('store: off by default, needs a passphrase, clearing it switches the mode off, every change audited', async () => {
  resetAuthority();
  assert.deepEqual(readVoiceAuthorityPolicy(dataDir), { fullVoiceAuthority: false, passphraseSet: false });
  assert.deepEqual(updateVoiceAuthority(dataDir, { enabled: true }), { ok: false, code: 'passphrase_required' });
  assert.deepEqual(updateVoiceAuthority(dataDir, { passphrase: { salt: 'x', hash: 'y', iterations: 1 } }), { ok: false, code: 'invalid_passphrase' });
  const record = await deriveVoicePassphrase(PASSPHRASE, { iterations: ITERATIONS });
  assert.equal(updateVoiceAuthority(dataDir, { passphrase: record, enabled: true }).ok, true);
  assert.deepEqual(readVoiceAuthorityPolicy(dataDir), { fullVoiceAuthority: true, passphraseSet: true });
  assert.equal(updateVoiceAuthority(dataDir, { passphrase: null }).ok, true);
  assert.deepEqual(readVoiceAuthorityPolicy(dataDir), { fullVoiceAuthority: false, passphraseSet: false });
  // A hand-edited file with enabled=true but no passphrase fails closed.
  fs.writeFileSync(path.join(dataDir, 'voice', 'authority.json'), JSON.stringify({ enabled: true, passphrase: null }));
  assert.equal(readVoiceAuthority(dataDir).enabled, false);
  const audit = listVoiceAuthorityAudit(dataDir);
  assert.ok(audit.filter((row) => row.event === 'setting').length >= 2);
  assert.ok(audit.every((row) => row.source === 'voice'));
  assert.equal(JSON.stringify(audit).includes(record.hash), false, 'the audit never carries the hash');
});

test('authority routes are owner-only; agents cannot read the hash or change the mode', async () => {
  resetAuthority();
  assert.equal((await request('GET', '/api/voice/authority', agentHeaders)).status, 403);
  assert.equal((await request('POST', '/api/voice/authority', agentHeaders, { enabled: false })).status, 403);
  assert.equal((await request('POST', '/api/voice/authority', { cookie: cookie(session) }, { enabled: false })).status, 403, 'CSRF required');
  const record = await deriveVoicePassphrase(PASSPHRASE, { iterations: ITERATIONS });
  assert.equal((await request('POST', '/api/voice/authority', humanHeaders, { enabled: true })).body.error, 'passphrase_required');
  const saved = await request('POST', '/api/voice/authority', humanHeaders, { passphrase: record, enabled: true });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.enabled, true);
  const read = await request('GET', '/api/voice/authority', humanHeaders);
  assert.equal(read.body.enabled, true);
  assert.deepEqual(read.body.passphrase, record);
  const off = await request('POST', '/api/voice/authority', humanHeaders, { enabled: false });
  assert.equal(off.body.enabled, false);
  assert.equal(off.body.passphraseSet, true);
});

test('route: with full voice authority off a voice answer to a human-only card is refused, and touch still works', async () => {
  resetAuthority();
  const { card, todoId } = await planCard('Voice disabled plan');
  const url = `/api/decisions/${card.id}`;
  const refused = await request('POST', url, humanHeaders, { optionId: 'approve', expectedRevision: card.revision, source: 'voice', voice: voiceBinding(card) });
  assert.equal(refused.status, 403);
  assert.equal(refused.body.code, 'VOICE_FULL_AUTHORITY_DISABLED');
  assert.equal((await getTodo(dataDir, cwd, todoId)).plan.approvedAt || '', '');
  assert.equal((await getDecision(dataDir, card.id)).status, 'pending', 'a refusal never claims the card');
  // The same human session without the voice marker is the existing touch path.
  const touch = await request('POST', url, humanHeaders, { optionId: 'approve', expectedRevision: card.revision });
  assert.equal(touch.status, 200, JSON.stringify(touch.body));
  const audit = listVoiceAuthorityAudit(dataDir);
  assert.ok(audit.some((row) => row.event === 'resolve' && row.cardId === card.id && row.outcome === 'refused' && row.code === 'VOICE_FULL_AUTHORITY_DISABLED'));
});

test('route: full voice authority on — missing passphrase, stale or mismatched window are refused; a complete confirmation approves the plan', async () => {
  resetAuthority();
  const record = await deriveVoicePassphrase(PASSPHRASE, { iterations: ITERATIONS });
  assert.equal(updateVoiceAuthority(dataDir, { passphrase: record, enabled: true }).ok, true);
  const { card, todoId } = await planCard('Voice enabled plan');
  const url = `/api/decisions/${card.id}`;
  const post = (voice) => request('POST', url, humanHeaders, { optionId: 'approve', expectedRevision: card.revision, source: 'voice', voice });
  assert.equal((await post(voiceBinding(card, { passphraseVerified: false }))).body.code, 'VOICE_PASSPHRASE_REQUIRED');
  assert.equal((await post(undefined)).body.code, 'VOICE_NOT_CONFIRMED');
  assert.equal((await post(voiceBinding(card, { readAt: Date.now() - VOICE_DECISION_WINDOW_MS - 1000 }))).body.code, 'VOICE_WINDOW_EXPIRED');
  assert.equal((await post(voiceBinding(card, { revision: card.revision + 1 }))).body.code, 'VOICE_WINDOW_MISMATCH');
  assert.equal((await post(voiceBinding(card, { workspaceFolder: '/elsewhere' }))).body.code, 'VOICE_WINDOW_MISMATCH');
  assert.equal((await getTodo(dataDir, cwd, todoId)).plan.approvedAt || '', '');
  // An agent session with a perfect voice binding is still refused by the human-channel check.
  const agent = await request('POST', url, agentHeaders, { optionId: 'approve', expectedRevision: card.revision, source: 'voice', voice: voiceBinding(card) });
  assert.equal(agent.status, 403);
  const approved = await post(voiceBinding(card));
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.deepEqual(approved.body.decision.decidedBy, { kind: 'human-session' });
  assert.ok((await getTodo(dataDir, cwd, todoId)).plan.approvedAt);
  const auditRows = fs.readFileSync(path.join(dataDir, 'approvals', 'decisions-audit.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(auditRows.find((row) => row.id === card.id)?.source, 'voice');
  assert.ok(listVoiceAuthorityAudit(dataDir).some((row) => row.event === 'resolve' && row.cardId === card.id && row.outcome === 'allowed' && row.tier === 'full_voice'));
});

test('route: push and real-data matters are refused by voice even with full voice authority; ordinary cards go through', async () => {
  const record = await deriveVoicePassphrase(PASSPHRASE, { iterations: ITERATIONS });
  assert.equal(updateVoiceAuthority(dataDir, { passphrase: record, enabled: true }).ok, true);
  for (const title of ['Push the hotfix to main?', 'Migrate the production data now?']) {
    const card = await questionCard(title);
    const res = await request('POST', `/api/decisions/${card.id}`, humanHeaders, { optionId: 'a', expectedRevision: card.revision, source: 'voice', voice: voiceBinding(card) });
    assert.equal(res.status, 403, title);
    assert.equal(res.body.code, 'VOICE_TOUCH_ONLY', title);
    assert.equal((await getDecision(dataDir, card.id)).status, 'pending', title);
  }
  const ordinary = await questionCard('Watcher needs your decision');
  const ok = await request('POST', `/api/decisions/${ordinary.id}`, humanHeaders, { optionId: 'b', expectedRevision: ordinary.revision, source: 'voice', voice: voiceBinding(ordinary, { passphraseVerified: false }) });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
});
