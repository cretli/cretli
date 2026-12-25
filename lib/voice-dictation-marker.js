/**
 * Pure (browser- and Node-safe) parser for voice dictation markers at the start of a user message.
 *
 * Crejt Voice (or any manual prefix) can mark a dictated prompt with `🎙 ` (or `[voice]` /
 * `[dyktowane]`). Cretli strips the marker from the visible chat bubble (showing a mic badge
 * instead) and turns it into an explicit `[VOICE TRANSCRIPT]` block for the agent.
 */

export const VOICE_DICTATION_MARKER = '🎙';

/**
 * Invisible marker (two U+2063 INVISIBLE SEPARATOR) that Crejt Voice puts after text it inserts
 * into a Cretli composer. Unlike the emoji it may occur anywhere in a draft (dictated in parts,
 * or added to typed text) and cannot be confused with something the user typed.
 */
export const VOICE_INSERT_MARKER = '\u2063\u2063';

/**
 * @param {unknown} text
 * @returns {boolean}
 */
export function hasVoiceInsertMarker(text) {
  return String(text ?? '').includes(VOICE_INSERT_MARKER);
}

/**
 * @param {unknown} text
 * @returns {string}
 */
export function stripVoiceInsertMarkers(text) {
  return String(text ?? '').replaceAll(VOICE_INSERT_MARKER, '');
}

/**
 * Prefix a message with the visible marker the prompt pipeline understands. A slash command
 * must stay first in the message, so it is never marked.
 *
 * @param {string} text
 * @returns {string}
 */
export function withVoiceDictationMarker(text) {
  if (!text.trim() || text.trimStart().startsWith('/') || parseVoiceTranscriptMarker(text).isVoice) return text;
  return `${VOICE_DICTATION_MARKER} ${text}`;
}

/**
 * Text for display, without the leading marker (the UI shows an icon instead).
 *
 * @param {unknown} text
 * @returns {string}
 */
export function stripVoiceDictationMarker(text) {
  return parseVoiceTranscriptMarker(text).text;
}

/**
 * A stored message going back to a composer: the visible marker becomes the invisible one, so
 * the draft is still recognized as dictated.
 *
 * @param {unknown} text
 * @returns {string}
 */
export function toDictationDraft(text) {
  const parsed = parseVoiceTranscriptMarker(text);
  return parsed.isVoice ? parsed.text + VOICE_INSERT_MARKER : parsed.text;
}

/**
 * Matches one or more leading voice markers (`🎙`, `🎙️`, `[voice]`, `[dyktowane]`) followed by
 * whitespace or end-of-string.
 */
const LEADING_VOICE_MARKER_RE = /^(?:(?:🎙\uFE0F?|\[(?:voice|dyktowane)\])(?:[ \t]+|\r?\n)+)+/i;
const ONLY_VOICE_MARKER_RE = /^(?:🎙\uFE0F?|\[(?:voice|dyktowane)\])\s*$/i;

/**
 * Detect and strip a leading voice dictation marker from a user message.
 *
 * @param {unknown} raw
 * @returns {{ isVoice: boolean, text: string }}
 */
export function parseVoiceTranscriptMarker(raw) {
  const input = raw == null ? '' : String(raw);
  const trimmedStart = input.trimStart();
  if (!trimmedStart) return { isVoice: false, text: input };
  if (LEADING_VOICE_MARKER_RE.test(trimmedStart)) {
    return {
      isVoice: true,
      text: trimmedStart.replace(LEADING_VOICE_MARKER_RE, ''),
    };
  }
  if (ONLY_VOICE_MARKER_RE.test(trimmedStart)) {
    return { isVoice: true, text: '' };
  }
  return { isVoice: false, text: input };
}
