import './helpers/isolated-data-dir.js';
import test, { after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ISOLATED_DATA_DIR as dataDir } from './helpers/isolated-data-dir.js';
import { invalidateCommunicationLanguageCache } from '../lib/communication-language.js';
import { permissionGate, questionGate } from '../lib/decisions/host-gates.js';
import { changeDecision, closeDecisionStores, createDecision } from '../lib/decisions/decision-store.js';
import { createOperatorProposalCard } from '../lib/decisions/operator-proposal.js';
import { addTodo } from '../lib/persist/todos-store.js';
import { syncGateDecisionCards } from '../lib/decisions/gate-adapters.js';
import { addLesson } from '../lib/review-lessons-service.js';
import { proposePolicyUpgrades, writeAutonomyState, readAutonomyState } from '../lib/decisions/decision-autonomy.js';
import { createTriageProposalCard, executeTriageProposal } from '../lib/decisions/triage-proposal.js';
import { listPendingDecisions } from '../lib/decisions/decision-store.js';

const configFile = path.join(dataDir, 'config.json');
function setLanguage(lang) {
  fs.writeFileSync(configFile, JSON.stringify({ uiLanguage: lang, communicationLanguage: lang }));
  invalidateCommunicationLanguageCache();
}
afterEach(() => setLanguage('en'));
after(() => closeDecisionStores());

test('host permission and question gates localize human-visible copy and preserve English text', () => {
  const room = { chatId: 'c1' };
  const event = { requestId: 'r1', action: 'Read file', questions: [{ question: 'Choose', options: [{ label: 'A' }] }] };
  setLanguage('en');
  const permissionEn = permissionGate(room, event, () => {});
  assert.equal(permissionEn.title, 'Allow agent action?');
  assert.equal(permissionEn.options[0].label, 'Allow once');
  assert.equal(permissionEn.options[0].effect, 'once');
  assert.equal(permissionEn.options[1].effect, 'reject');
  const questionEn = questionGate(room, event, () => {});
  assert.equal(questionEn.options[0].effect, 'Send this answer');
  assert.equal(questionEn.options.at(-1).effect, 'Decline to answer');
  setLanguage('pl');
  const permissionPl = permissionGate(room, event, () => {});
  assert.equal(permissionPl.title, 'Zezwolić agentowi na działanie?');
  assert.equal(permissionPl.options[0].label, 'Zezwól raz');
  assert.equal(permissionPl.options[0].effect, 'zezwól tylko raz');
  assert.equal(permissionPl.options[1].effect, 'odrzuć żądanie');
  const questionPl = questionGate(room, event, () => {});
  assert.equal(questionPl.options[0].effect, 'Wyślij tę odpowiedź');
  assert.equal(questionPl.options.at(-1).effect, 'Odmów odpowiedzi');
  setLanguage('en');
  const noOptionsEn = questionGate(room, { requestId: 'r2', questions: [{ question: 'Custom', options: [] }] }, () => {});
  assert.equal(noOptionsEn.options[0].effect, 'Enter an answer in the details');
  setLanguage('pl');
  const noOptionsPl = questionGate(room, { requestId: 'r3', questions: [{ question: 'Custom', options: [] }] }, () => {});
  assert.equal(noOptionsPl.options[0].effect, 'Wpisz odpowiedź w szczegółach');
  const mixedQuestions = [
    { question: 'Choose a mode', options: [{ label: 'Fast' }] },
    { question: 'Add custom details', options: [] },
  ];
  setLanguage('en');
  const mixedEn = questionGate(room, { requestId: 'r4', questions: mixedQuestions }, () => {});
  assert.deepEqual(mixedEn.options.map((option) => option.id), ['__other__', 'reject']);
  assert.equal(mixedEn.options[0].effect, 'Enter an answer in the details');
  setLanguage('pl');
  const mixedPl = questionGate(room, { requestId: 'r5', questions: mixedQuestions }, () => {});
  assert.equal(mixedPl.options[0].effect, 'Wpisz odpowiedź w szczegółach');
});

test('decision store free-text option follows language at card creation', async () => {
  const input = { kind: 'question', workspaceFolder: dataDir, title: 'Question', subject: { findingId: 'language-other', updatedAt: '1' }, dedupeKey: 'language-other', options: [{ id: 'a', label: 'A', effect: 'Pick A' }, { id: 'b', label: 'B', effect: 'Pick B' }] };
  setLanguage('en');
  assert.equal((await createDecision(dataDir, input)).otherOption.label, 'Other answer…');
  setLanguage('pl');
  const pl = await createDecision(dataDir, { ...input, subject: { findingId: 'language-other-pl', updatedAt: '1' }, dedupeKey: 'language-other-pl' });
  assert.equal(pl.otherOption.label, 'Inna odpowiedź…');
  assert.equal(pl.otherOption.effect, 'Wyślij tekstową odpowiedź na czat źródłowy');
});

test('operator proposal text uses Polish and unchanged English copy', async () => {
  const todo = (await addTodo(dataDir, dataDir, { title: 'Leaf', status: 'ready', body: 'Leaf.' })).item;
  setLanguage('en');
  const en = await createOperatorProposalCard(dataDir, { workspaceFolder: dataDir, todoId: todo.id, action: 'defer_todo', params: { reason: 'later' } });
  assert.equal(en.options[0].label, 'Approve proposal');
  assert.equal(en.why, 'Proposed by the operator; applying it is your decision.');
  assert.equal(en.title, 'Operator proposal: defer_todo — Leaf');
  setLanguage('pl');
  const pl = await createOperatorProposalCard(dataDir, { workspaceFolder: dataDir, todoId: todo.id, action: 'defer_todo', params: { reason: 'later pl' } });
  assert.equal(pl.options[0].label, 'Zatwierdź propozycję');
  assert.equal(pl.options[0].effect, 'Zastosuj proponowaną zmianę w todo');
  assert.match(pl.why, /decyzja o jej zastosowaniu/);
  assert.equal(pl.title, 'Propozycja operatora: defer_todo — Leaf');
});

test('lesson candidate cards use Polish and unchanged English copy', async () => {
  addLesson(dataDir, { audience: 'implementer', kind: 'do', category: 'missing-test', text: 'Test lesson.' }, { dataDir });
  setLanguage('en');
  const before = await syncGateDecisionCards(dataDir, dataDir);
  assert.equal(before, undefined);
  const { listPendingDecisions } = await import('../lib/decisions/decision-store.js');
  const list = async () => (await listPendingDecisions(dataDir, dataDir)).items.find((row) => row.kind === 'lesson_candidate');
  assert.equal((await list()).title, 'Activate lesson?');
  setLanguage('pl');
  addLesson(dataDir, { audience: 'implementer', kind: 'do', category: 'missing-test', text: 'Polish test lesson.' }, { dataDir });
  await syncGateDecisionCards(dataDir, dataDir);
  const pl = (await import('../lib/decisions/decision-store.js')).listPendingDecisions;
  const polishCard = (await pl(dataDir, dataDir)).items.find((row) => row.kind === 'lesson_candidate' && row.summary === 'Polish test lesson.');
  assert.equal(polishCard.title, 'Aktywować lekcję?');
  assert.equal(polishCard.options[0].label, 'Aktywuj');
});

test('operator proposal human-facing copy follows Polish and keeps English unchanged', async () => {
  const todo = (await addTodo(dataDir, dataDir, { title: 'Leaf', status: 'ready', body: 'Leaf.' })).item;
  setLanguage('en');
  const en = await createOperatorProposalCard(dataDir, { workspaceFolder: dataDir, todoId: todo.id, action: 'defer_todo', params: { reason: 'later' } });
  assert.equal(en.options[0].label, 'Approve proposal');
  assert.equal(en.options[0].effect, 'Apply the proposed change to the todo');
  setLanguage('pl');
  const pl = await createOperatorProposalCard(dataDir, { workspaceFolder: dataDir, todoId: todo.id, action: 'defer_todo', params: { reason: 'later pl' } });
  assert.equal(pl.options[0].label, 'Zatwierdź propozycję');
  assert.equal(pl.options[0].effect, 'Zastosuj proponowaną zmianę w todo');
  assert.match(pl.why, /decyzja o jej zastosowaniu/);
});

test('autonomy upgrade card uses Polish and unchanged English copy', async () => {
  const ws = fs.mkdtempSync(path.join(dataDir, 'autonomy-language-'));
  const policy = { ...readAutonomyState(dataDir).policy, upgradeThreshold: 1 };
  writeAutonomyState(dataDir, { policy, streakResetAt: {} });
  const optionSet = [{ id: 'yes', label: 'Yes', effect: 'Do it' }, { id: 'no', label: 'No', effect: 'Skip' }];
  for (const [lang, suffix, expectedTitle, expectedLabel] of [
    ['en', 'en', 'Allow automatic decisions for scout_finding?', 'Allow automatic decisions'],
    ['pl', 'pl', 'Automatycznie rozstrzygać karty typu scout_finding?', 'Zezwalaj na decyzje automatyczne'],
  ]) {
    const workspace = path.join(dataDir, `autonomy-${suffix}`);
    fs.mkdirSync(workspace, { recursive: true });
    const source = await createDecision(dataDir, { kind: 'scout_finding', workspaceFolder: workspace, title: 'Source', subject: { findingId: `source-${suffix}`, updatedAt: '1' }, dedupeKey: `source-${suffix}`, options: optionSet, recommended: 'yes' });
    const { changeDecision } = await import('../lib/decisions/decision-store.js');
    const claimed = await changeDecision(dataDir, source.id, source.revision, 'deciding', {});
    await changeDecision(dataDir, source.id, claimed.revision, 'decided', { optionId: 'yes', decidedAt: new Date().toISOString(), decidedBy: { kind: 'human-session' } }, 'deciding');
    setLanguage(lang);
    const [meta] = await proposePolicyUpgrades(dataDir, workspace);
    assert.equal(meta.title, expectedTitle);
    assert.equal(meta.options[0].label, expectedLabel);
  }
});

test('triage execution creates localized integration cards with unchanged English copy', async () => {
  for (const [lang, suffix, title, optionLabel, optionEffect] of [
    ['en', 'en', 'Integrate: Integration Leaf', 'Confirm integration', 'Attest to the verified code change'],
    ['pl', 'pl', 'Zintegruj: Integration Leaf', 'Potwierdź integrację', 'Potwierdź zweryfikowaną zmianę kodu'],
  ]) {
    const workspace = fs.mkdtempSync(path.join(dataDir, `triage-language-${suffix}-`));
    const todo = (await addTodo(dataDir, workspace, { title: 'Integration Leaf', status: 'ready', body: 'Leaf body.' })).item;
    const card = await createTriageProposalCard(dataDir, {
      workspaceFolder: workspace, todoId: todo.id, why: 'test reason', recommended: 'close',
      options: [
        { id: 'close', label: 'Close', effect: 'Create integration card', actions: [{ action: 'close_no_code' }] },
        { id: 'keep', label: 'Keep', effect: 'Keep open', actions: [{ action: 'append_note', params: { text: 'keep open' } }] },
      ],
    });
    setLanguage(lang);
    const claim = await changeDecision(dataDir, card.id, card.revision, 'deciding', {});
    const result = await executeTriageProposal(card, 'close', dataDir, '', { revision: claim.revision });
    assert.equal(result.ok, true);
    const integration = (await listPendingDecisions(dataDir, workspace)).items.find((row) => row.kind === 'integration');
    assert.ok(integration);
    assert.equal(integration.title, title);
    assert.equal(integration.options[0].label, optionLabel);
    assert.equal(integration.options[0].effect, optionEffect);
  }
});
