export const TODO_START_BOOT_WINDOW_MS = 5 * 60 * 1000;

/** Resolve a stored todo start against its chat and run state. */
export async function resolveActiveTodoStart(todo, deps = {}) {
  const active = todo?.activeStart;
  const chatId = String(active?.chatId || '').trim();
  const startedAt = Date.parse(active?.startedAt);
  if (!chatId || !Number.isFinite(startedAt)) return null;
  let chat = null;
  try { chat = await deps.getChat?.(chatId) || null; } catch { chat = null; }
  if (!chat || chat.archivedAt || chat.deleted || chat.archived === true) return null;
  let busy = false;
  try {
    const state = deps.probeChatRunLiveness?.({ chatId });
    busy = state?.known === true && state.busy === true;
  } catch { /* A recent start remains visible while the runtime is reconnecting. */ }
  if (!busy && Date.now() - startedAt >= TODO_START_BOOT_WINDOW_MS) return null;
  return { mode: String(active.mode || ''), chatId, startedAt: String(active.startedAt) };
}
