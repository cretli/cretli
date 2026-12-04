/**
 * `archive` chat widget: pure view model and plain-text fallback for an inline archive/completion
 * card. Shared by the server (`widget_show` fallback) and the browser renderer, so it has no Node
 * imports. Showing the widget never archives or modifies a chat: actions are human clicks on the
 * existing archive, restore, postpone and completion-archivist routes.
 */

export const ARCHIVE_WIDGET_REASON_MAX_LENGTH = 300;

/** @param {unknown} value */
function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * @param {Record<string, any> | null | undefined} props
 * @param {string} [fallbackChatId]
 * @returns {{ chatId: string, reason: string, autoArchive: boolean }}
 */
export function readArchiveWidgetProps(props, fallbackChatId = '') {
  return {
    chatId: text(props?.chat_id) || text(fallbackChatId),
    reason: text(props?.reason).slice(0, ARCHIVE_WIDGET_REASON_MAX_LENGTH),
    autoArchive: props?.auto_archive === true,
  };
}

/**
 * Pure view model of the target chat for the `archive` widget.
 *
 * @param {Record<string, any> | null | undefined} chat
 * @param {{ chatId?: string, reason?: string, busy?: boolean, countdownLabel?: string }} [options]
 */
export function buildArchiveWidgetModel(chat, options = {}) {
  const targetId = text(chat?.id) || text(options.chatId);
  const reason = text(options.reason).slice(0, ARCHIVE_WIDGET_REASON_MAX_LENGTH);
  if (!chat) {
    return {
      found: false,
      chatId: targetId,
      title: '',
      archived: false,
      archivedAt: '',
      busy: false,
      pinned: false,
      canArchive: false,
      canRestore: false,
      canAssess: false,
      reason,
      countdownLabel: '',
    };
  }
  const archived = chat.archived === true || Boolean(text(chat.archivedAt));
  const pinned = chat.operatorChat === true || chat.watcherPinned === true;
  const busy = options.busy === true;
  return {
    found: true,
    chatId: targetId,
    title: text(chat.title || chat.name) || targetId.slice(0, 8),
    archived,
    archivedAt: text(chat.archivedAt),
    busy,
    pinned,
    canArchive: !archived && !pinned && !busy,
    canRestore: archived && !pinned,
    canAssess: !archived && !pinned && !busy,
    reason,
    countdownLabel: archived ? '' : text(options.countdownLabel),
  };
}

/**
 * Plain-text fallback returned by `widget_show` above the `cretli-widget id=` marker.
 *
 * @param {Record<string, any> | null | undefined} chat
 * @param {Record<string, any> | null | undefined} props
 * @param {string} [fallbackChatId]
 * @returns {string}
 */
export function describeArchiveWidgetLine(chat, props, fallbackChatId = '') {
  const parsed = readArchiveWidgetProps(props, fallbackChatId);
  const model = buildArchiveWidgetModel(chat, { chatId: parsed.chatId, reason: parsed.reason });
  if (!model.found) {
    const base = `Archive chat ${parsed.chatId ? `(${parsed.chatId.slice(0, 8)})` : '(current)'}`;
    return parsed.reason ? `${base} — ${parsed.reason}` : `${base} — ready for review`;
  }
  const state = model.archived ? 'archived' : (model.pinned ? 'pinned' : 'active');
  const suffix = model.reason ? `: ${model.reason}` : '';
  return `Archive chat "${model.title}" — ${state}${suffix}`;
}
