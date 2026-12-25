/** The decision answer card reads the transcript texts that the consent and Play producers write. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseDecisionAnswer } from '../lib/decision-answer-view.js';

describe('decision answer view', () => {
  it('reads an upload consent answer', () => {
    assert.deepEqual(parseDecisionAnswer('✅ the upload of a to b.mp4 to studio.example.com'),
      { kind: 'upload', approved: true, files: 'a to b.mp4', domain: 'studio.example.com' });
  });

  it('reads a domain consent answer', () => {
    assert.deepEqual(parseDecisionAnswer('⛔ the domain example.com'),
      { kind: 'domain', approved: false, domain: 'example.com', interact: false });
    assert.equal(parseDecisionAnswer('✅ the domain example.com with forms and uploads').interact, true);
  });

  it('reads a Google Play result', () => {
    assert.deepEqual(parseDecisionAnswer('Google Play: publish_draft — failed (play-operation-failed)'),
      { kind: 'play', action: 'publish_draft', state: 'failed', error: 'play-operation-failed' });
  });

  it('reads an approved action that is still running', () => {
    assert.deepEqual(parseDecisionAnswer('Google Play: submit — running'), { kind: 'play', action: 'submit', state: 'running', error: '' });
  });

  it('reads the result of an open testing promotion', () => {
    assert.deepEqual(parseDecisionAnswer('Google Play: promote — done'), { kind: 'play', action: 'promote', state: 'done', error: '' });
  });

  it('keeps a decision card choice as text', () => {
    assert.deepEqual(parseDecisionAnswer('Option A\nbut later'), { kind: 'choice', text: 'Option A\nbut later' });
  });

  it('extracts the human choice and Play status from legacy mailbox-stored prompts', () => {
    const decisionPrompt = [
      '[DECISION ANSWER]',
      'The human resolved decision card 70c4ae88 in Cretli.',
      'Question: Update tablet now or wait?',
      'Chosen: Update now — Closes the app briefly.',
      'Continue the work according to this answer.',
    ].join('\n');
    assert.deepEqual(parseDecisionAnswer(decisionPrompt), { kind: 'choice', text: 'Update now' });

    const playPrompt = [
      '[PLAY RESULT]',
      'The Google Play request was approved automatically.',
      'Action: prepare',
      'State: done',
      'Result: {"id":"1"}',
      'Continue the work according to this result.',
    ].join('\n');
    assert.deepEqual(parseDecisionAnswer(playPrompt), { kind: 'play', action: 'prepare', state: 'done', error: '' });
  });
});
