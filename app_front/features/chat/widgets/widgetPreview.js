import { getChatActivityStore } from '../chatActivityStore.js';
import { getChatMetadataKv, putChatMetadataKv, isChatMetadataSessionScopeCurrent } from '../chatMetadataIdb.js';

const MAX_AGE = 15 * 60_000;

// A fixed number of slots bounds disk use. The full key is checked on every
// read, so collisions can only evict a preview, never substitute another one.
export function previewSlot(key) {
  let hash = 0;
  for (const char of key) hash = (Math.imul(hash, 31) + char.charCodeAt(0)) | 0;
  return 'widget-preview-v1-' + (hash & 127);
}

export function previewContext(scope, kind, id) {
  const session = getChatActivityStore().peekSessionScope();
  if (!id || !scope.get('chatId') || !scope.get('workspaceFolder') || scope.has('reveal')
    || !isChatMetadataSessionScopeCurrent(session)) return null;
  const key = JSON.stringify([session.generation, String(scope), kind, id]);
  return { key, session, slot: previewSlot(key), folder: scope.get('workspaceFolder') };
}

export function previewTitle(resolved, folder) {
  if (!folder || !resolved?.ok || resolved.primaryWorkspace?.source !== 'chat') return '';
  const row = resolved.entries ? resolved.entries.length === 1 && resolved.entries[0] : resolved;
  if (row?.state !== 'found' || row.crossWorkspace !== false || row.workspaceFolder !== folder) return '';
  const card = row.decision || row.items?.find((item) => item?.id === row.id);
  if (typeof card?.title !== 'string') return '';
  return card.title.trim().slice(0, 120);
}

export function savePreview(context, resolved) {
  if (!context || !isChatMetadataSessionScopeCurrent(context.session)) return;
  const title = previewTitle(resolved, context.folder);
  const value = title ? JSON.stringify({ key: context.key, title, at: Date.now() }) : '';
  void putChatMetadataKv(context.slot, value, context.session).catch(() => {});
}

export function parsePreview(raw, key, now = Date.now()) {
  try {
    const row = JSON.parse(raw);
    if (row?.key === key && typeof row.title === 'string' && row.title.length <= 120
      && Number.isFinite(row.at) && row.at <= now && now - row.at < MAX_AGE) return row.title;
  } catch { /* Missing or obsolete preview. */ }
  return '';
}

export async function showPreview(host, context, current) {
  host.previewTitle = '';
  if (!context) return;
  const raw = await getChatMetadataKv(context.slot, context.session).catch(() => null);
  if (host.isConnected && current() && isChatMetadataSessionScopeCurrent(context.session)) {
    host.previewTitle = parsePreview(raw, context.key);
  }
}
