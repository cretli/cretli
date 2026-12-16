import { ISOLATED_DATA_DIR as dataDir } from './helpers/isolated-data-dir.js';
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildCommunicationLanguageBlock,
  getCommunicationLanguageSettings,
  invalidateCommunicationLanguageCache,
  normalizeCommunicationLanguage,
  resolveCommunicationLanguage,
} from '../lib/communication-language.js';
import { planApprovalContext, watcherHumanContext, integrationContext, gateContext } from '../lib/decisions/decision-context.js';
import { normalizeDecisionOptions } from '../lib/decisions/decision-request.js';
import { buildHarnessDecorationParts, buildSdkDecorationParts } from '../lib/sdk/harness-plan-prompt.ts';

const configFile = path.join(dataDir, 'config.json');
const writeConfig = (value) => {
  fs.writeFileSync(configFile, JSON.stringify(value));
  invalidateCommunicationLanguageCache();
};

afterEach(() => writeConfig({}));

test('auto follows the reported interface language, an explicit choice pins it', () => {
  assert.equal(getCommunicationLanguageSettings({}).effective, 'en');
  assert.equal(getCommunicationLanguageSettings({ uiLanguage: 'pl' }).effective, 'pl');
  assert.equal(getCommunicationLanguageSettings({ uiLanguage: 'pl', communicationLanguage: 'en' }).effective, 'en');
  assert.equal(getCommunicationLanguageSettings({ uiLanguage: 'en', communicationLanguage: 'pl' }).effective, 'pl');
  assert.equal(getCommunicationLanguageSettings({ communicationLanguage: 'de' }).communicationLanguage, 'auto');
  assert.equal(normalizeCommunicationLanguage('xx'), '');
});

test('resolveCommunicationLanguage reads config.json and falls back to English', () => {
  writeConfig({ uiLanguage: 'pl' });
  assert.equal(resolveCommunicationLanguage(), 'pl');
  writeConfig({ uiLanguage: 'pl', communicationLanguage: 'en' });
  assert.equal(resolveCommunicationLanguage(), 'en');
  fs.writeFileSync(configFile, '{not json');
  invalidateCommunicationLanguageCache();
  assert.equal(resolveCommunicationLanguage(), 'en');
});

test('auto resolves stored uiLanguage without an HTTP request', () => {
  writeConfig({ uiLanguage: 'pl', communicationLanguage: 'auto' });
  assert.equal(resolveCommunicationLanguage(), 'pl');
});

test('harness prompt decorations stay English-byte-compatible when language is en', () => {
  const cwd = fs.mkdtempSync(path.join(dataDir, 'ws-en-'));
  const pinned = { cwd, skillOptions: { additionalDirs: [], homeDir: cwd, appRoot: cwd }, sharedDirs: [], profile: null };
  writeConfig({ uiLanguage: 'pl', communicationLanguage: 'en' });
  for (const build of [buildHarnessDecorationParts, buildSdkDecorationParts]) {
    assert.doesNotMatch(build('hello', pinned).blocks.staticBlock, /\[COMMUNICATION LANGUAGE\]/);
  }
});

test('the prompt block is empty for English and names Polish otherwise', () => {
  assert.equal(buildCommunicationLanguageBlock('en'), '');
  const block = buildCommunicationLanguageBlock('pl');
  assert.match(block, /^\[COMMUNICATION LANGUAGE\]/);
  assert.match(block, /Polish/);
  assert.match(block, /decision_request/);
  assert.match(block, /code comments, commit messages/);
});

test('harness and SDK static blocks carry the language block when Polish is set', () => {
  const cwd = fs.mkdtempSync(path.join(dataDir, 'ws-'));
  const pinned = { cwd, skillOptions: { additionalDirs: [], homeDir: cwd, appRoot: cwd }, sharedDirs: [], profile: null };
  writeConfig({ uiLanguage: 'pl' });
  for (const build of [buildHarnessDecorationParts, buildSdkDecorationParts]) {
    const { blocks } = build('hello', pinned);
    assert.match(blocks.staticBlock, /\[COMMUNICATION LANGUAGE\]/);
    assert.match(blocks.legacyStaticBlock, /\[COMMUNICATION LANGUAGE\]/);
    assert.doesNotMatch(blocks.coreStaticBlock || '', /COMMUNICATION LANGUAGE/);
  }
  writeConfig({ uiLanguage: 'en' });
  for (const build of [buildHarnessDecorationParts, buildSdkDecorationParts]) {
    assert.doesNotMatch(build('hello', pinned).blocks.staticBlock, /COMMUNICATION LANGUAGE/);
  }
});

test('server-written decision card text follows the language', () => {
  const row = { id: 't1', title: 'Zadanie', status: 'ready', plan: { markdown: 'x' } };
  const plEn = watcherHumanContext({ message: 'plan approval required' }, [row], 'en');
  assert.match(plEn.summary, /The Watcher cycle is blocked and needs a human answer: plan approval required/);
  const pl = watcherHumanContext({ message: 'plan approval required' }, [row], 'pl');
  assert.match(pl.summary, /^## What it is\n/);
  assert.match(pl.summary, /Cykl Watchera jest zablokowany i potrzebuje odpowiedzi człowieka/);
  assert.match(pl.summary, /Orkiestrator zamknął cykl/);

  const plan = planApprovalContext(row, 'r1', 'pl');
  assert.equal(plan.title, 'Zatwierdź plan: Zadanie');
  assert.deepEqual(plan.options.map((o) => o.id), ['approve', 'reject']);
  assert.equal(plan.options[0].label, 'Zatwierdź plan');
  assert.equal(planApprovalContext(row, 'r1', 'en').options[0].label, 'Approve plan');

  const integration = integrationContext(row, 'pl');
  assert.equal(integration.title, 'Integracja: Zadanie');
  assert.deepEqual(integration.options.map((o) => o.id), ['confirm', 'reject', 'no_code']);

  const gate = gateContext({ kind: 'rescope', subject: { delegationId: 'd1', updatedAt: 'u1' }, options: [{ id: 'confirm', label: 'OK' }] }, 'pl');
  assert.match(gate.summary, /Delegacja d1 została anulowana/);
  assert.match(gate.options[0].effect, /Zwalnia slot delegacji/);
});

test('fallback decision options use the communication language', () => {
  assert.equal(normalizeDecisionOptions({}).options[0].label, 'Reply in chat');
  writeConfig({ uiLanguage: 'pl' });
  const normalized = normalizeDecisionOptions({});
  assert.equal(normalized.options[0].label, 'Odpowiedz w czacie');
  assert.equal(normalized.why, 'Potrzebna jest odpowiedź człowieka.');
});
