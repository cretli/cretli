import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import {
  DECISION_VIEW_MODE_KEY,
  classifyDeckOptions,
  computeDragTransform,
  extractDeckContextFallback,
  extractDeckMedia,
  isDuplicateSummary,
  orderDeckCards,
  parseDeckSummary,
  summarySections,
  readDecisionViewMode,
  resolveSwipeCommit,
  saveDecisionViewMode,
} from '../app_front/features/decisions/decisionDeckModel.js';
import { en } from '../app_front/i18n/en.js';
import { pl } from '../app_front/i18n/pl.js';

test('parseDeckSummary splits the four shared context headings and falls back for plain summaries', () => {
  const structured = [
    '## What it is',
    'Plan of todo "Plugin system" awaits approval.',
    '',
    '## What was done',
    'Draft written.',
    '',
    '## What remains',
    'Approve or reject.',
    '',
    '## Risk',
    'High risk.',
  ].join('\n');
  const parsed = parseDeckSummary(structured);
  assert.equal(parsed.structured, true);
  assert.deepEqual(parsed.sections.map((s) => s.key), ['what', 'done', 'remaining', 'risk']);
  assert.equal(parsed.sections[0].text, 'Plan of todo "Plugin system" awaits approval.');

  // Cards stored before the English headings keep their Polish markers and still parse.
  const legacy = parseDeckSummary('## Co to jest\nA\n\n## Co zrobione\nB\n\n## Co zostało\nC\n\n## Ryzyko\nD');
  assert.deepEqual(legacy.sections?.map((s) => s.text), ['A', 'B', 'C', 'D']);

  const plain = parseDeckSummary('Just a short summary without headings.');
  assert.deepEqual(plain, { structured: false, text: 'Just a short summary without headings.' });
  assert.deepEqual(parseDeckSummary(''), { structured: false, text: '' });

  assert.equal(isDuplicateSummary('Approve plan: Plugin architecture', 'Plugin architecture'), true);
  assert.equal(isDuplicateSummary('Approve plan: Plugin architecture', 'Different summary'), false);
  assert.equal(extractDeckContextFallback({
    evidence: [
      { kind: 'screenshot', note: 'Shot' },
      { kind: 'plan', note: 'Step 1: define plugin registry' },
    ],
  }), 'Step 1: define plugin registry');
});

test('extractDeckMedia keeps only safe same-origin images for the hero carousel', () => {
  const origin = 'http://localhost:3011';
  const evidence = [
    { kind: 'screenshot', label: 'Before', screenshotUrl: '/api/files/before.png', note: 'Current UI', optionId: 'opt_a' },
    { kind: 'screenshot', label: 'Foreign', screenshotUrl: 'https://evil.example/a.png' },
    { kind: 'screenshot', label: 'Script', screenshotUrl: 'javascript:alert(1)' },
    { kind: 'plan', ref: 'todo:1', note: 'Plan excerpt' },
  ];
  const { images, rest } = extractDeckMedia(evidence, origin);
  assert.equal(images.length, 1);
  assert.equal(images[0].url, 'http://localhost:3011/api/files/before.png');
  assert.equal(images[0].caption, 'Current UI');
  assert.equal(images[0].optionId, 'opt_a');
  assert.equal(rest.length, 3);
});

test('classifyDeckOptions uses binary swipe for 2 options and option list for 3+ options', () => {
  const binary = classifyDeckOptions({
    recommended: 'approve',
    options: [
      { id: 'reject', label: 'Reject plan' },
      { id: 'approve', label: 'Approve plan' },
    ],
  });
  assert.equal(binary.mode, 'binary');
  assert.equal(binary.rightOption.id, 'approve');
  assert.equal(binary.leftOption.id, 'reject');

  const binaryNoRec = classifyDeckOptions({
    options: [
      { id: 'reject', label: 'Reject' },
      { id: 'accept', label: 'Accept' },
    ],
  });
  assert.equal(binaryNoRec.mode, 'binary');
  assert.equal(binaryNoRec.rightOption.id, 'accept');
  assert.equal(binaryNoRec.leftOption.id, 'reject');

  const multi = classifyDeckOptions({
    recommended: 'no_code',
    options: [
      { id: 'confirm', label: 'Confirm' },
      { id: 'reject', label: 'Reject' },
      { id: 'no_code', label: 'No code' },
    ],
  });
  assert.equal(multi.mode, 'list');
  assert.equal(multi.rightOption, null);
  assert.equal(multi.leftOption, null);
  assert.deepEqual(multi.allOptions.map((o) => o.id), ['no_code', 'confirm', 'reject']);
});

test('orderDeckCards prioritizes pending cards and rotates skipped cards to the back', () => {
  const cards = [
    { id: 'c1', status: 'pending', kind: 'plan_approval', createdAt: '2026-11-01T10:00:00Z' },
    { id: 'c2', status: 'pending', kind: 'plan_approval', createdAt: '2026-11-01T11:00:00Z' },
    { id: 'c3', status: 'pending', kind: 'plan_approval', createdAt: '2026-11-01T12:00:00Z' },
    { id: 'c4', status: 'decided', kind: 'plan_approval', createdAt: '2026-11-01T09:00:00Z' },
  ];
  assert.deepEqual(orderDeckCards(cards, []).map((c) => c.id), ['c1', 'c2', 'c3']);
  assert.deepEqual(orderDeckCards(cards, ['c1']).map((c) => c.id), ['c2', 'c3', 'c1']);
  assert.deepEqual(orderDeckCards(cards, ['c2', 'c1']).map((c) => c.id), ['c3', 'c2', 'c1']);
});

test('orderDeckCards keeps the card being read on top when a higher-priority card arrives', () => {
  const cards = [
    { id: 'old', status: 'pending', kind: 'plan_approval', createdAt: '2026-11-01T10:00:00Z' },
    { id: 'reading', status: 'pending', kind: 'plan_approval', createdAt: '2026-11-01T11:00:00Z' },
  ];
  assert.deepEqual(orderDeckCards(cards, [], Date.now(), 'priority', 'reading').map((c) => c.id), ['reading', 'old']);
  // A pinned id that is no longer pending falls back to the normal order.
  assert.deepEqual(orderDeckCards(cards, [], Date.now(), 'priority', 'gone').map((c) => c.id), ['old', 'reading']);
});

test('resolveSwipeCommit and computeDragTransform enforce horizontal swipe thresholds and clamp transforms', () => {
  assert.equal(resolveSwipeCommit({ dx: 95, dy: 10 }), 'right');
  assert.equal(resolveSwipeCommit({ dx: -100, dy: 15 }), 'left');
  assert.equal(resolveSwipeCommit({ dx: 50, dy: 5, velocityX: 0.6 }), 'right');
  assert.equal(resolveSwipeCommit({ dx: 40, dy: 5, velocityX: 0.1 }), null);
  assert.equal(resolveSwipeCommit({ dx: 95, dy: 140 }), null);

  const dragRight = computeDragTransform(90, 90);
  assert.equal(dragRight.rightOpacity, 1);
  assert.equal(dragRight.leftOpacity, 0);
  assert.equal(dragRight.nextScale, 1);
  assert.equal(dragRight.nextTranslateY, 0);

  const extreme = computeDragTransform(1000, 90);
  assert.equal(extreme.rotateDeg, 14);
});

test('view mode storage helper persists and defaults safely', () => {
  const store = new Map();
  const storage = {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => store.set(key, value),
  };
  assert.equal(readDecisionViewMode(storage), 'list');
  saveDecisionViewMode('deck', storage);
  assert.equal(store.get(DECISION_VIEW_MODE_KEY), 'deck');
  assert.equal(readDecisionViewMode(storage), 'deck');
  saveDecisionViewMode('list', storage);
  assert.equal(readDecisionViewMode(storage), 'list');
});

test('swipe deck UI strings exist in both English and Polish dictionaries', () => {
  for (const dict of [en, pl]) {
    assert.ok(dict.decisions.viewMode.list);
    assert.ok(dict.decisions.viewMode.deck);
    assert.ok(dict.decisions.deck.explanation);
    assert.ok(dict.decisions.deck.context);
    assert.ok(dict.decisions.deck.aiSummary);
    assert.ok(dict.decisions.deck.proposal);
    assert.ok(dict.decisions.deck.chooseOption);
    assert.ok(dict.decisions.deck.swipeHint);
    assert.ok(dict.decisions.deck.fullscreen);
    assert.ok(dict.decisions.deck.exitFullscreen);
    assert.ok(dict.decisions.deck.optionPreview);
    assert.ok(dict.decisions.deck.zoomScreenshot);
    assert.ok(dict.decisions.deck.closeLightbox);
    assert.ok(dict.decisions.deck.historyDrawer);
    for (const key of ['what', 'done', 'remaining', 'risk']) {
      assert.ok(dict.decisions.deck.contextSection[key], key);
    }
  }
});

test('cr-decision-deck uses design tokens and delegates resolution through the host', async () => {
  const deckSource = await readFile(new URL('../app_front/features/decisions/cr-decision-deck.js', import.meta.url), 'utf8');
  assert.doesNotMatch(deckSource, /#[0-9a-fA-F]{3,6}\b/);
  assert.match(deckSource, /this\.host\?\.select\(/);
  assert.match(deckSource, /renderDecisionExplanation\(/);
  assert.match(deckSource, /extractDeckMedia\(/);
});

test('summarySections: shared context headings by key, free-form markdown headings by title, plain text untitled', () => {
  assert.deepEqual(summarySections('## What it is\nA\n\n## What was done\nB\n\n## What remains\nC\n\n## Risk\nD').map((s) => s.key), ['what', 'done', 'remaining', 'risk']);
  assert.deepEqual(summarySections('Intro\n## Plan\nX\n### Note\nY'), [{ text: 'Intro' }, { title: 'Plan', text: 'X' }, { title: 'Note', text: 'Y' }]);
  assert.deepEqual(summarySections('Just text'), [{ text: 'Just text' }]);
  assert.deepEqual(summarySections(''), []);
});

test('the UI parser reads the summary layout the server composes', async () => {
  const { composeDecisionContext } = await import('../lib/decisions/decision-context.js');
  const parsed = parseDeckSummary(composeDecisionContext({ what: 'A', done: 'B', remaining: 'C', risk: 'D' }));
  assert.deepEqual(parsed.sections?.map((s) => [s.key, s.text]), [['what', 'A'], ['done', 'B'], ['remaining', 'C'], ['risk', 'D']]);
});
