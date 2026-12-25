import { extractAssistantPlainText } from '../../../lib/sdk-chat-format.js';
import { parseChatWidgetMarker } from './widgetMarkers.js';

// Replay runs oldest first. Give the last two cards a head start without
// competing with the transcript for connections or scanning the whole log.
export function recentWidgetIds(records) {
  const ids = new Set();
  for (let i = records.length - 1; i >= Math.max(0, records.length - 24) && ids.size < 2; i--) {
    const row = records[i];
    if (row?.kind === 'meta' && row.variant === 'chatWidget') {
      try {
        const id = JSON.parse(row.payload)?.widgetId;
        if (typeof id === 'string' && /^[A-Za-z0-9-]{1,128}$/.test(id)) ids.add(id);
      } catch { /* Ignore incomplete history entries. */ }
    } else if (row?.kind === 'sdk' && row.event?.type === 'assistant') {
      const text = extractAssistantPlainText(row.event);
      if (text.length > 32768 || !/cretli-widget/i.test(text) || /```|~~~/u.test(text)) continue;
      for (const line of text.split('\n').reverse()) {
        const marker = parseChatWidgetMarker(line);
        if (marker && 'widgetId' in marker) ids.add(marker.widgetId);
        if (ids.size === 2) break;
      }
    }
  }
  return [...ids];
}

export function warmReplayWidgets(chat, records) {
  if (!chat?.id || !chat.pane?.classList?.contains('active')) return;
  const ids = recentWidgetIds(records);
  if (!ids.length) return;
  const pane = chat.pane;
  void import('./cr-chat-widget.js').catch(() => {});
  void import('./widgetRead.js').then(({ warmReplayBatch }) => {
    if (chat.pane !== pane || !pane.classList.contains('active')) return;
    return warmReplayBatch(chat.id, ids);
  }).catch(() => {}); // Visible cards retain their normal retry and error UI.
}
