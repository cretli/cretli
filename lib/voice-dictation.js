/**
 * Voice dictation awareness for agent prompts:
 *
 * 1. Global setting (`settings.voiceDictationHint`, boolean, off by default): adds a static
 *    `[VOICE DICTATION]` block telling the agent that the user frequently dictates via
 *    speech-to-text, so it accounts for phonetic/ASR slips across every turn.
 * 2. Per-message marker (`🎙 `, `[voice] `, `[dyktowane] `): parsed on every outbound turn
 *    regardless of the global toggle, stripped from the user text, and replaced with a per-turn
 *    `[VOICE TRANSCRIPT]` block so the agent knows that specific message came from dictation.
 */
import fs from 'node:fs';
import { resolveDataPath } from './runtime-paths.js';
import { assertDataWriteAllowed } from './test-write-guard.js';
import { VOICE_DICTATION_MARKER, parseVoiceTranscriptMarker } from './voice-dictation-marker.js';

export { VOICE_DICTATION_MARKER, parseVoiceTranscriptMarker };

/** Settings are re-read at most this often on the per-turn prompt path. */
const CACHE_TTL_MS = 3000;
/** @type {{ at: number, value: boolean } | null} */
let cache = null;

/**
 * Plain read of `config.json` (same pattern as `communication-language.js` to avoid import cycles).
 *
 * @returns {Record<string, any>}
 */
function readVoiceConfig() {
  try {
    const file = resolveDataPath('config.json');
    // A test without an isolated data dir must not pick up the operator's toggle.
    assertDataWriteAllowed(file);
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Stored global voice dictation hint setting.
 *
 * @param {Record<string, any> | null} [settings]
 * @returns {{ enabled: boolean }}
 */
export function getVoiceDictationSettings(settings = null) {
  const cfg = settings || readVoiceConfig();
  return { enabled: cfg?.voiceDictationHint === true };
}

/**
 * Effective global voice dictation hint toggle (short-lived cache).
 *
 * @returns {boolean}
 */
export function resolveVoiceDictationHint() {
  const now = Date.now();
  if (cache && now - cache.at < CACHE_TTL_MS) return cache.value;
  let value = false;
  try {
    value = getVoiceDictationSettings().enabled;
  } catch {
    value = false;
  }
  cache = { at: now, value };
  return value;
}

/** Drop the cached toggle (after a settings write, and in tests). */
export function invalidateVoiceDictationCache() {
  cache = null;
}

/**
 * Static prompt block when global voice dictation hint is enabled. Empty when disabled so
 * existing prompts remain byte-identical.
 *
 * @param {boolean} [enabled]
 * @returns {string}
 */
export function buildVoiceDictationStaticBlock(enabled = resolveVoiceDictationHint()) {
  if (enabled !== true) return '';
  return [
    '[VOICE DICTATION]',
    'The user often dictates messages using speech-to-text (including technical terms and mixed languages).',
    'Account for phonetic/ASR transcription slips (misheard homophones, split/merged words, mangled identifiers or file names) using project context; ask only when intent is genuinely ambiguous.',
  ].join('\n');
}

/**
 * Per-turn prompt block prepended right before a voice-marked user message.
 *
 * @returns {string}
 */
export function buildVoiceTranscriptTurnBlock() {
  return [
    '[VOICE TRANSCRIPT]',
    'This user message was dictated via speech-to-text. Expect phonetic/ASR errors, missing punctuation, or mangled technical/file names; infer intent from context and ask only if genuinely unclear.',
  ].join('\n');
}

/**
 * Inspect an outbound user prompt for a leading voice marker.
 * Returns the cleaned user text and an optional per-turn `[VOICE TRANSCRIPT]` block.
 *
 * @param {string} prompt
 * @returns {{ isVoice: boolean, text: string, voiceBlock: string }}
 */
export function extractVoiceTranscriptForPrompt(prompt) {
  const parsed = parseVoiceTranscriptMarker(prompt);
  if (!parsed.isVoice) return { isVoice: false, text: prompt, voiceBlock: '' };
  return {
    isVoice: true,
    text: parsed.text,
    voiceBlock: buildVoiceTranscriptTurnBlock(),
  };
}
