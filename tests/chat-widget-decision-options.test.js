/**
 * One decision options component (leaf 3c): the Decisions panel, the `decision` chat widget and the
 * consent cards render the same option markup — recommended option primary with its label, the
 * others secondary, effect and continuation under the label, "Another answer…" as an expandable
 * field and a done line with the chosen answer and who resolved it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { renderDecisionCard } from '../app_front/features/decisions/decisionCardHost.js';
import { renderDecisionOptions, renderDecisionOutcome } from '../app_front/features/decisions/decisionOptions.js';
import { buildDecisionOptionsView, decisionChosenLabel, decisionOutcomeView, decisionResolverKind } from '../app_front/features/decisions/decisionOptionsModel.js';
import { decisionAnswerLabel } from '../app_front/features/chat/widgets/decision/decisionWidgetModel.js';
import { en } from '../app_front/i18n/en.js';
import { pl } from '../app_front/i18n/pl.js';
import { flattenLit } from './helpers/flatten-lit.js';

const read = (file) => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const card = {
  id: 'dec-1', kind: 'needs_human', status: 'pending', revision: 1, title: 'Which DB?', summary: 'Pick one',
  options: [
    { id: 'go', label: 'Postgres', effect: 'Use Postgres 16', continuation: 'resume' },
    { id: 'park', label: 'Later', effect: 'Park the task', continuation: 'defer' },
  ],
  otherOption: { id: '__other__', label: 'Inna odpowiedź…' }, recommended: 'go', why: 'Already deployed',
};
const host = { pending: new Map(), autonomy: null, detailId: '', readDraft: () => '', evidence: () => '' };

/** Structure of the options block: tag, variant, option id and child classes, without text. */
function optionStructure(markup) {
  return [...markup.matchAll(/<button type="button" class="decision-option (primary|secondary)" data-option-id="([^"]+)"[^>]*>([\s\S]*?)<\/button>/g)]
    .map(([, variant, id, inner]) => ({ variant, id, parts: [...inner.matchAll(/class="(decision-option-[a-z]+)"/g)].map((m) => m[1]) }));
}

test('model: the recommended option is primary, the rest secondary; continuation only when known', () => {
  assert.deepEqual(buildDecisionOptionsView(card.options, 'go'), [
    { id: 'go', label: 'Postgres', effect: 'Use Postgres 16', continuation: 'resume', recommended: true, variant: 'primary' },
    { id: 'park', label: 'Later', effect: 'Park the task', continuation: 'defer', recommended: false, variant: 'secondary' },
  ]);
  assert.equal(buildDecisionOptionsView([{ id: 'x', label: 'X', continuation: 'bogus' }], '')[0].continuation, '');
  assert.equal(buildDecisionOptionsView([{ id: 'x' }], 'none')[0].variant, 'secondary');
  assert.deepEqual(buildDecisionOptionsView(undefined), []);
});

test('model: done state carries the chosen answer and who resolved it', () => {
  const decided = { ...card, status: 'decided', optionId: 'go', decidedBy: { kind: 'human-session' } };
  assert.deepEqual(decisionOutcomeView(decided), { answer: 'Postgres', resolver: 'human' });
  assert.equal(decisionOutcomeView(card), null);
  assert.equal(decisionOutcomeView({ ...card, status: 'stale' }), null);
  assert.equal(decisionChosenLabel({ ...decided, optionId: '__other__', response: { text: 'MySQL' } }), 'MySQL');
  assert.equal(decisionAnswerLabel, decisionChosenLabel, 'the widget model reuses the shared label');
  assert.equal(decisionResolverKind({ decidedBy: { kind: 'push' } }), 'push');
  assert.equal(decisionResolverKind({ decidedBy: { kind: 'auto' } }), 'auto');
  assert.equal(decisionResolverKind({}), 'unknown');
});

test('renderer: the options block structure, recommendation highlight and the other-answer field', () => {
  const markup = flattenLit(renderDecisionOptions({ options: card.options, recommended: 'go', onSelect: () => {}, other: { id: 'other-dec-1', onSend: () => {} } }));
  assert.match(markup, /<div class="decision-options" role="group" data-decision-options>/);
  assert.deepEqual(optionStructure(markup), [
    { variant: 'primary', id: 'go', parts: ['decision-option-head', 'decision-option-label', 'decision-option-badge', 'decision-option-effect', 'decision-option-continuation'] },
    { variant: 'secondary', id: 'park', parts: ['decision-option-head', 'decision-option-label', 'decision-option-effect', 'decision-option-continuation'] },
  ]);
  assert.equal((markup.match(/data-recommended-badge/g) || []).length, 1, 'only the recommended option carries the label');
  assert.ok(markup.includes(en.decisions.option.recommendedBadge));
  assert.ok(markup.includes(en.decisions.option.continuation.resume));
  assert.ok(markup.includes(en.decisions.option.continuation.defer));
  // "Another answer…" is collapsed by default: the shared cr-collapsible with the field and its own send button.
  assert.match(markup, /<cr-collapsible class="decision-other" data-decision-other>/);
  assert.doesNotMatch(markup, /<cr-collapsible[^>]*\sopen/, 'collapsed until the human opens it');
  assert.match(markup, /slot="heading"[\s\S]*Another answer…[\s\S]*<cr-bar-textarea id="other-dec-1" aria-label="Another answer"/);
  assert.match(markup, /data-other-send/);
  const noOther = flattenLit(renderDecisionOptions({ options: card.options, recommended: 'go', onSelect: () => {} }));
  assert.doesNotMatch(noOther, /data-decision-other/);
});

test('panel and widget render the same options component through the shared card', () => {
  // Both elements mix in DecisionCardHostMixin and draw cards with renderCard -> renderDecisionCard.
  const stack = read('app_front/features/decisions/cr-decision-stack.js');
  const widget = read('app_front/features/chat/widgets/decision/cr-decision-widget.js');
  for (const source of [stack, widget]) {
    assert.match(source, /extends DecisionCardHostMixin\(LitElement\)/);
    assert.match(source, /this\.renderCard\(/);
    assert.match(source, /decisionCardStyles/);
  }
  assert.match(read('app_front/features/decisions/decisionCardHost.js'), /renderCard\(card\) \{\s*return renderDecisionCard\(this, card\);/);
  const panelMarkup = flattenLit(renderDecisionCard(host, card));
  const optionsMarkup = flattenLit(renderDecisionOptions({ options: card.options, recommended: card.recommended, onSelect: () => {}, other: { id: 'other-dec-1', onSend: () => {} } }));
  assert.deepEqual(optionStructure(panelMarkup), optionStructure(optionsMarkup), 'the card embeds the shared options block');
  assert.ok(panelMarkup.includes('data-decision-other'), 'free-text answer on the card itself, not only in details');
  // Details open: the options are not rendered a second time.
  assert.equal(optionStructure(flattenLit(renderDecisionCard({ ...host, detailId: 'dec-1' }, card))).length, 2);
  // Swipe mode keeps the card compact until the details are open.
  const swipeCard = { ...card, risk: 'low', reversible: true };
  assert.equal(optionStructure(flattenLit(renderDecisionCard(host, swipeCard))).length, 0);
  assert.equal(optionStructure(flattenLit(renderDecisionCard({ ...host, detailId: 'dec-1' }, swipeCard))).length, 2);
  // A card without a free-text option has no other-answer field.
  assert.doesNotMatch(flattenLit(renderDecisionCard(host, { ...card, otherOption: null })), /data-decision-other/);
});

test('a card whose answer is in flight shows a held status bar instead of its options', () => {
  const markup = flattenLit(renderDecisionCard({ ...host, sending: new Set(['dec-1']) }, card));
  assert.match(markup, /<cr-countdown-bar\s+data-decision-sending\s+held\s+\.label=/);
  assert.equal(optionStructure(markup).length, 0, 'no second chance to answer while the request is in flight');
});

test('done state: the shared card shows the chosen option and who resolved it', () => {
  const decided = { ...card, status: 'decided', optionId: 'park', decidedBy: { kind: 'human-session' } };
  const markup = flattenLit(renderDecisionCard(host, decided));
  assert.match(markup, /data-decision-outcome data-resolver="human"/);
  assert.ok(markup.includes('Chosen: Later'));
  assert.ok(markup.includes(`Resolved by: ${en.decisions.option.decidedBy.human}`));
  assert.equal(optionStructure(markup).length, 0, 'no option buttons once decided');
  assert.equal(flattenLit(renderDecisionOutcome(card)), '');
  // The widget draws its own line only for a card closed without an answer.
  assert.match(read('app_front/features/chat/widgets/decision/cr-decision-widget.js'), /view\.state !== 'live' && !hasOutcome/);
});

test('consent cards use the same options component', () => {
  const consent = read('app_front/features/chat/widgets/consent/cr-consent-widget.js');
  assert.match(consent, /import \{ decisionOptionStyles, renderDecisionOptions \} from '..\/..\/..\/decisions\/decisionOptions\.js'/);
  assert.match(consent, /static styles = \[(?:actionHeaderStyles, )?decisionOptionStyles,/);
  assert.match(consent, /renderDecisionOptions\(\{/);
  assert.doesNotMatch(consent, /<cr-bar-button(?! size="small")/, 'answers have no separate button look; only small helper buttons (explain, more, retry)');
  assert.doesNotMatch(consent, /class="explain-btn"/);
  // A consent prompt has no recommendation: label-only options, all secondary, no badge.
  assert.match(consent, /recommended: '',/);
  const markup = flattenLit(renderDecisionOptions({ options: [{ id: 'once', label: 'Allow once' }, { id: 'deny', label: 'Deny' }], recommended: '', onSelect: () => {} }));
  assert.deepEqual(optionStructure(markup), [
    { variant: 'secondary', id: 'once', parts: ['decision-option-head', 'decision-option-label'] },
    { variant: 'secondary', id: 'deny', parts: ['decision-option-head', 'decision-option-label'] },
  ]);
});

test('narrow screens: one column without horizontal scroll; colours only from tokens', () => {
  const source = read('app_front/features/decisions/decisionOptions.js');
  assert.match(source, /grid-template-columns: repeat\(auto-fit, minmax\(min\(100%, 12rem\), 1fr\)\)/);
  assert.match(source, /@media \(max-width: 600px\) \{\s*\.decision-options \{ grid-template-columns: minmax\(0, 1fr\); \}/);
  assert.match(source, /overflow-wrap: anywhere/);
  assert.doesNotMatch(source, /#[0-9a-f]{3,6}\b/i, 'no hardcoded colours');
});

test('i18n: option strings exist in both dictionaries', () => {
  assert.equal(pl.decisions.option.recommendedBadge, 'Zalecane');
  assert.equal(en.decisions.option.recommendedBadge, 'Recommended');
  assert.equal(pl.decisions.option.otherToggle, 'Inna odpowiedź…');
  for (const dictionary of [en, pl]) {
    for (const key of ['resume', 'defer', 'none']) assert.ok(dictionary.decisions.option.continuation[key]);
    for (const key of ['human', 'push', 'auto', 'unknown']) assert.ok(dictionary.decisions.option.decidedBy[key]);
    assert.match(dictionary.decisions.option.chosen, /\{answer\}/);
    assert.match(dictionary.decisions.option.resolvedBy, /\{who\}/);
  }
});

test('evidence and details: the shared { kind, ref, note } shape reads as text, never as a raw JSON dump', async () => {
  const { renderEvidence } = await import('../app_front/features/decisions/decisionEvidence.js');
  const markup = flattenLit(renderEvidence({ kind: 'todo', ref: 'todo:abc-1', note: 'ready: Phase 2b', extra: 'x' }));
  assert.match(markup, /class="evidence-kind">todo</);
  assert.match(markup, /<a class="evidence-ref" href="\/todo\?todo=abc-1">todo:abc-1<\/a>/);
  assert.match(markup, /class="evidence-note">ready: Phase 2b</);
  assert.match(markup, /<dt>extra<\/dt><dd>x<\/dd>/);
  assert.doesNotMatch(markup, /"ref":|"note":/);
  const details = flattenLit(renderDecisionCard({ ...host, detailId: 'dec-1' }, { ...card, evidence: [{ kind: 'report', ref: 'watcher:c1', note: 'blocked' }] }));
  assert.match(details, /data-decision-details/);
  assert.match(details, /<cr-bar-button data-decision-load-history/);
  assert.ok(details.includes(en.decisions.evidenceTitle));
});

test('a settled widget card is read-only but keeps its screenshots zoomable', (t) => {
  // Screenshot URLs are accepted only from the page's own origin.
  const hadLocation = 'location' in globalThis;
  const previous = globalThis.location;
  globalThis.location = /** @type {any} */ ({ origin: 'http://localhost' });
  t.after(() => { if (hadLocation) globalThis.location = previous; else delete globalThis.location; });
  const withShots = {
    ...card,
    evidence: [{ type: 'screenshot', screenshotUrl: '/api/decision-media/a.png', optionId: 'go' }],
  };
  const live = flattenLit(renderDecisionCard(host, withShots));
  assert.ok(optionStructure(live).length > 0);
  const settled = flattenLit(renderDecisionCard({ ...host, readonly: true }, withShots));
  assert.equal(optionStructure(settled).length, 0, 'no answer from a settled card');
  assert.doesNotMatch(settled, /data-decision-other/);
  assert.match(settled, /data-decision-screenshot/);
  assert.match(settled, /data-decision-details/, 'details stay available for reference');
  // Swipe stays off on a read-only card even when the card would allow it.
  assert.doesNotMatch(flattenLit(renderDecisionCard({ ...host, readonly: true }, { ...withShots, risk: 'low', reversible: true })), /gesture-handle/);
  // The widget turns read-only once its chat instance is settled; the frame then leaves it reachable.
  assert.match(read('app_front/features/chat/widgets/decision/cr-decision-widget.js'), /get readonly\(\) \{\s*return Boolean\(this\.instanceState\) && this\.instanceState !== 'live';/);
  assert.match(read('app_front/features/decisions/decisionCardHost.js'), /openSdkImageLightbox\(url, caption, \{ gallery \}\)/);
});
