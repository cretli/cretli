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

  it('keeps a decision card choice as text', () => {
    assert.deepEqual(parseDecisionAnswer('Option A\nbut later'), { kind: 'choice', text: 'Option A\nbut later' });
  });
});
