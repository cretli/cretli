/**
 * Pure (browser- and Node-safe) parser for voice dictation markers at the start of a user message.
 *
 * Crejt Voice (or any manual prefix) can mark a dictated prompt with `🎙 ` (or `[voice]` /
 * `[dyktowane]`). Cretli strips the marker from the visible chat bubble (showing a mic badge
 * instead) and turns it into an explicit `[VOICE TRANSCRIPT]` block for the agent.
 */

export const VOICE_DICTATION_MARKER = '🎙';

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
