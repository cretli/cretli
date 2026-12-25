import './helpers/isolated-data-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ISOLATED_DATA_DIR as dataDir } from './helpers/isolated-data-dir.js';
import { MULTI_ANSWER_ID, requestDecision, validMultiOptionIds } from '../lib/decisions/decision-request.js';
import { closeDecisionStores } from '../lib/decisions/decision-store.js';
import { buildDecisionAnswerPrompt, formatDecisionAnswerShort } from '../lib/decisions/decision-chat-wake.js';
import { describeDecisionWidgetLine } from '../lib/chat-widgets/types/decision.js';
import { MULTI_OPTION_ID, decisionChosenLabel } from '../app_front/features/decisions/decisionOptionsModel.js';
import { canSwipe, decisionRequestInit } from '../app_front/features/decisions/decisionLogic.js';

after(closeDecisionStores);

const options = [
  { id: 'desktop', label: 'Remote desktop', effect: 'Finish the phone login' },
  { id: 'apps', label: 'Background apps', effect: 'Start the apps and cron jobs' },
  { id: 'tools', label: 'Dev tools', effect: 'Install the SDK' },
];
const input = { workspaceFolder: '/tmp/my-app', chatId: randomUUID(), title: 'What next', idempotencyKey: 'multi',
  options, recommended: 'desktop', why: 'It is almost done.' };

test('multiple=true is stored on a question card and refused for todo-bound needs_human', async () => {
  const { decision } = await requestDecision(dataDir, { ...input, multiple: true });
  assert.equal(decision.multiple, true);
  const single = await requestDecision(dataDir, { ...input, idempotencyKey: 'single' });
  assert.equal(single.decision.multiple, undefined);
  const human = await requestDecision(dataDir, { ...input, idempotencyKey: 'nh', kind: 'needs_human', multiple: true });
  assert.equal(human.decision.multiple, undefined);
  await assert.rejects(requestDecision(dataDir, { ...input, idempotencyKey: 'reserved',
    options: [{ id: MULTI_ANSWER_ID, label: 'A', effect: 'a' }, options[1]], recommended: MULTI_ANSWER_ID }), /2–4 options/);
});

test('validMultiOptionIds keeps card order and refuses unknown, duplicate or single-choice input', () => {
  const card = { multiple: true, options };
  assert.deepEqual(validMultiOptionIds(card, ['tools', 'desktop']), ['desktop', 'tools']);
  assert.equal(validMultiOptionIds(card, ['tools', 'nope']), null);
  assert.equal(validMultiOptionIds(card, ['tools', 'tools']), null);
  assert.equal(validMultiOptionIds(card, []), null);
  assert.equal(validMultiOptionIds(card, 'tools'), null);
  assert.equal(validMultiOptionIds({ options }, ['tools']), null);
});

test('the agent prompt and transcript list every chosen option', () => {
  const chosen = [options[0], options[2]];
  const prompt = buildDecisionAnswerPrompt({ id: 'c1', title: 'What next' }, { optionId: MULTI_ANSWER_ID, options: chosen, text: '' });
  assert.match(prompt, /Chosen: 2 options \(multiple choice\):\n- Remote desktop — Finish the phone login\n- Dev tools — Install the SDK/);
  assert.match(prompt, /Do all chosen options/);
  assert.equal(formatDecisionAnswerShort({ optionId: MULTI_ANSWER_ID, options: chosen }), 'Remote desktop, Dev tools');
  // Single answers are unchanged.
  assert.equal(formatDecisionAnswerShort({ optionId: 'apps', option: options[1] }), 'Background apps');
});

test('UI model: decided label, request body and no swipe on a multiple-choice card', () => {
  const decided = { status: 'decided', optionId: MULTI_OPTION_ID, options, response: { optionIds: ['apps', 'tools'] } };
  assert.equal(decisionChosenLabel(decided), 'Background apps, Dev tools');
  assert.match(describeDecisionWidgetLine({ ...decided, title: 'What next' }, 'x'), /apps, tools/);
  const body = JSON.parse(decisionRequestInit({ card: { revision: 1, workspaceFolder: '/w' }, optionId: MULTI_OPTION_ID, optionIds: ['apps', 'tools'] }, false).body);
  assert.deepEqual(body.optionIds, ['apps', 'tools']);
  const plain = JSON.parse(decisionRequestInit({ card: { revision: 1 }, optionId: 'apps', optionIds: ['x'] }, false).body);
  assert.equal(plain.optionIds, undefined);
  const autonomy = { gesturesLeft: 5 };
  const card = { status: 'pending', risk: 'low', reversible: true, humanOnly: false, options };
  assert.equal(canSwipe(card, autonomy), true);
  assert.equal(canSwipe({ ...card, multiple: true }, autonomy), false);
});

test('the deck lists a two-option multiple-choice card instead of a yes/no swipe', async () => {
  const { classifyDeckOptions } = await import('../app_front/features/decisions/decisionDeckModel.js');
  const two = { kind: 'question', recommended: 'desktop', options: options.slice(0, 2) };
  assert.equal(classifyDeckOptions(two).mode, 'binary');
  assert.equal(classifyDeckOptions({ ...two, multiple: true }).mode, 'list');
});
