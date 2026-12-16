import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { en } from '../app_front/i18n/en.js';
import { pl } from '../app_front/i18n/pl.js';

// The card renderer is shared by the Decisions panel and the `decision` chat widget; its options
// come from the shared decision options component.
const component = (await readFile(new URL('../app_front/features/decisions/cr-decision-stack.js', import.meta.url), 'utf8'))
  + (await readFile(new URL('../app_front/features/decisions/decisionCardHost.js', import.meta.url), 'utf8'))
  + (await readFile(new URL('../app_front/features/decisions/decisionOptions.js', import.meta.url), 'utf8'));

test('needs-human card UI exposes the self-contained question, durable draft, continuation and paginated journey', () => {
  assert.match(component, /card\.projectName/);
  assert.match(component, /card\.question/);
  assert.match(component, /renderDecisionOptions\(\{\s*options: card\.options/);
  assert.match(component, /row\.effect/);
  assert.match(component, /localStorage\.setItem\(this\.draftKey\(card\), value\)/);
  assert.match(component, /continuation\/retry/);
  assert.match(component, /events\?\$\{query\}/);
  assert.match(component, /body\.items/);
  assert.match(component, /ref\.missing/);
  assert.match(component, /taskNotCompleted/);
});

test('a terminal post-effects failure offers a human "Retry effects" action', () => {
  assert.match(component, /postEffects\?\.status === 'failed' && card\.postEffects\.terminal === true/);
  assert.match(component, /effects\/retry/);
  assert.match(component, /host\.retryEffects\(card\)/);
  assert.match(component, /t\('decisions\.retryEffectsError'\)/);
  for (const dictionary of [en, pl]) {
    for (const key of ['effects', 'effectsFailed', 'retryEffects', 'retryEffectsSent', 'retryEffectsError']) assert.ok(dictionary.decisions[key], key);
    assert.ok(dictionary.decisions.event.post_effect_failed);
    assert.ok(dictionary.decisions.event.post_effect_retry);
  }
  assert.equal(pl.decisions.retryEffects, 'Ponów skutki');
});

test('decision journey UI strings are present in both supported dictionaries', () => {
  for (const dictionary of [en, pl]) {
    assert.ok(dictionary.decisions.journey);
    assert.ok(dictionary.decisions.unavailable);
    assert.ok(dictionary.decisions.continuationStatus.resumed);
    assert.ok(dictionary.decisions.event.superseded);
    assert.ok(dictionary.decisions.taskNotCompleted);
    assert.ok(dictionary.decisions.searchLabel);
    assert.ok(dictionary.decisions.searchPlaceholder);
    assert.ok(dictionary.decisions.searchClear);
    assert.ok(dictionary.decisions.searchEmpty);
    assert.ok(dictionary.decisions.searchCount);
    assert.ok(dictionary.decisions.sort?.priority);
    assert.ok(dictionary.decisions.sort?.newest);
    assert.ok(dictionary.decisions.sort?.oldest);
    assert.ok(dictionary.decisions.waitingCountdown);
  }
});

test('decision stack includes search input, sort select, countdown bar, and card timestamp metadata', () => {
  assert.match(component, /data-decision-search-input/);
  assert.match(component, /data-decision-sort/);
  assert.match(component, /data-decision-created-at/);
  assert.match(component, /cr-countdown-bar/);
  assert.match(component, /filterDecisionsBySearch/);
});
