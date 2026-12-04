const BUSY_TONES = new Set(['active', 'generating', 'running', 'grepping', 'reading', 'thinking', 'editing']);
const ATTENTION_TONES = new Set(['awaiting', 'waiting', 'attention', 'approval', 'question', 'choice', 'textarea']);
const SYNC_TONES = new Set(['connecting', 'syncing']);

/** Shared indicator shape for the mode bar and the composer. */
export function statusIndicatorKind(tone) {
  if (SYNC_TONES.has(tone)) return 'sync';
  if (BUSY_TONES.has(tone)) return 'busy';
  if (ATTENTION_TONES.has(tone)) return 'attention';
  if (tone === 'disconnected') return 'offline';
  return 'idle';
}
