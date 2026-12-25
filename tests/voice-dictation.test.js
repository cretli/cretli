import './helpers/isolated-data-dir.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  VOICE_DICTATION_MARKER,
  VOICE_INSERT_MARKER,
  hasVoiceInsertMarker,
  parseVoiceTranscriptMarker,
  stripVoiceDictationMarker,
  stripVoiceInsertMarkers,
  toDictationDraft,
  withVoiceDictationMarker,
} from '../lib/voice-dictation-marker.js';
import {
  buildVoiceDictationStaticBlock,
  buildVoiceTranscriptTurnBlock,
  extractVoiceTranscriptForPrompt,
  getVoiceDictationSettings,
} from '../lib/voice-dictation.js';
import {
  applyHarnessOutboundPrompt,
  applySdkHarnessOutboundPrompt,
} from '../lib/sdk/harness-plan-prompt.ts';

describe('voice dictation marker parsing', () => {
  it('detects and strips leading mic emoji or bracketed tags', () => {
    assert.deepEqual(parseVoiceTranscriptMarker(`${VOICE_DICTATION_MARKER} sprawdź testy`), {
      isVoice: true,
      text: 'sprawdź testy',
    });
    assert.deepEqual(parseVoiceTranscriptMarker('🎙️  sprawdź testy'), {
      isVoice: true,
      text: 'sprawdź testy',
    });
    assert.deepEqual(parseVoiceTranscriptMarker('[voice] fix the build'), {
      isVoice: true,
      text: 'fix the build',
    });
    assert.deepEqual(parseVoiceTranscriptMarker('[DYKTOWANE]\nzrób to'), {
      isVoice: true,
      text: 'zrób to',
    });
    assert.deepEqual(parseVoiceTranscriptMarker('🎙 🎙 dwa razy'), {
      isVoice: true,
      text: 'dwa razy',
    });
  });

  it('leaves normal messages untouched', () => {
    assert.deepEqual(parseVoiceTranscriptMarker('normal message with 🎙 inside'), {
      isVoice: false,
      text: 'normal message with 🎙 inside',
    });
    assert.deepEqual(parseVoiceTranscriptMarker(''), {
      isVoice: false,
      text: '',
    });
  });

  it('handles marker-only input', () => {
    assert.deepEqual(parseVoiceTranscriptMarker('🎙'), {
      isVoice: true,
      text: '',
    });
  });
});

describe('voice dictation prompt blocks', () => {
  it('returns empty static block when disabled and populated block when enabled', () => {
    assert.equal(getVoiceDictationSettings({}).enabled, false);
    assert.equal(getVoiceDictationSettings({ voiceDictationHint: true }).enabled, true);
    assert.equal(buildVoiceDictationStaticBlock(false), '');
    assert.match(buildVoiceDictationStaticBlock(true), /\[VOICE DICTATION\]/);
  });

  it('extracts per-turn transcript block only for marked messages', () => {
    const plain = extractVoiceTranscriptForPrompt('hello');
    assert.equal(plain.isVoice, false);
    assert.equal(plain.voiceBlock, '');
    assert.equal(plain.text, 'hello');

    const dictated = extractVoiceTranscriptForPrompt('🎙 hello world');
    assert.equal(dictated.isVoice, true);
    assert.equal(dictated.voiceBlock, buildVoiceTranscriptTurnBlock());
    assert.equal(dictated.text, 'hello world');
  });

  it('injects [VOICE TRANSCRIPT] and strips marker on both harness and SDK outbound prompts', () => {
    const baseOpts = {
      includeWorkspaceRules: false,
      includeSharedRules: false,
      skillOptions: { additionalDirs: [], appRoot: '/nonexistent', homeDir: '/nonexistent' },
      communicationLanguageBlock: '',
      voiceDictationBlock: '',
      reportContext: '',
      skipPlanHint: true,
    };
    const harnessOut = applyHarnessOutboundPrompt('🎙 zrób refaktor', baseOpts);
    assert.ok(harnessOut.includes('[VOICE TRANSCRIPT]'));
    assert.ok(harnessOut.endsWith('\n\nzrób refaktor'));
    assert.ok(!harnessOut.includes('🎙'));

    const sdkOut = applySdkHarnessOutboundPrompt('[voice] run tests', baseOpts);
    assert.ok(sdkOut.includes('[VOICE TRANSCRIPT]'));
    assert.ok(sdkOut.endsWith('\n\nrun tests'));
    assert.ok(!sdkOut.includes('[voice]'));
  });

  it('emits [VOICE TRANSCRIPT] on consecutive deduped turns too', () => {
    let state = null;
    const opts = {
      sessionKey: 'voice-test-session',
      staticMode: 'dedupe',
      communicationLanguageBlock: '',
      voiceDictationBlock: buildVoiceDictationStaticBlock(true),
      reportContext: '',
      skipPlanHint: true,
      onState: (next) => { state = next; },
    };
    const turn1 = applyHarnessOutboundPrompt('🎙 pierwsza', { ...opts, previousState: state });
    assert.ok(turn1.includes('[VOICE DICTATION]'));
    assert.ok(turn1.includes('[VOICE TRANSCRIPT]'));
    assert.ok(turn1.endsWith('\n\npierwsza'));

    const turn2 = applyHarnessOutboundPrompt('🎙 druga', { ...opts, previousState: state });
    assert.ok(!turn2.includes('[VOICE DICTATION]')); // deduped static block
    assert.ok(turn2.includes('[VOICE TRANSCRIPT]')); // per-turn transcript block still sent
    assert.ok(turn2.endsWith('\n\ndruga'));
  });
});

describe('composer dictation markers', () => {
  it('removes invisible insert markers anywhere but keeps a typed emoji', () => {
    const draft = `typed ${VOICE_INSERT_MARKER}spoken ${VOICE_INSERT_MARKER}twice, icon 🎙 stays`;
    assert.equal(hasVoiceInsertMarker(draft), true);
    assert.equal(stripVoiceInsertMarkers(draft), 'typed spoken twice, icon 🎙 stays');
    assert.equal(hasVoiceInsertMarker('icon 🎙 only'), false);
  });

  it('prefixes a transcript once and leaves commands and blank text alone', () => {
    assert.equal(withVoiceDictationMarker('fix it'), '🎙 fix it');
    assert.equal(withVoiceDictationMarker('🎙 fix it'), '🎙 fix it');
    assert.equal(withVoiceDictationMarker('/loop 5m'), '/loop 5m');
    assert.equal(withVoiceDictationMarker('  '), '  ');
    assert.deepEqual(parseVoiceTranscriptMarker(withVoiceDictationMarker('fix it')), { isVoice: true, text: 'fix it' });
  });

  it('hides the marker in previews and keeps the dictated state of a recalled message', () => {
    assert.equal(stripVoiceDictationMarker('🎙 fix it'), 'fix it');
    assert.equal(stripVoiceDictationMarker('typed'), 'typed');
    assert.equal(toDictationDraft('🎙 fix it'), `fix it${VOICE_INSERT_MARKER}`);
    assert.equal(toDictationDraft('typed'), 'typed');
  });
});
