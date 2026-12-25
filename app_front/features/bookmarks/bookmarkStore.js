/**
 * Client state of saved chat messages. The server is the source of truth: this keeps the saved seqs of the
 * chats that are on screen, overlays in-flight toggles (rolled back on failure) and refetches when another
 * device changes something or the connection comes back.
 */
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';

const BASE_URL = '/api/message-bookmarks';
/** A tab that becomes visible refetches at most this often. */
const VISIBLE_REFRESH_MS = 15_000;

/**
 * @param {{ fetchImpl?: (url: string, init?: RequestInit) => Promise<Response> }} [options]
 */
export function createBookmarkStore(options = {}) {
  const fetchImpl = options.fetchImpl || cretliApiFetch;
  /** @type {Map<string, Map<number, string>>} chatId → seq → bookmark id */
  const marks = new Map();
  /** @type {Map<string, boolean>} `chatId:seq` → optimistic state */
  const pending = new Map();
  /** @type {Map<string, Promise<void>>} */
  const loading = new Map();
  /** @type {Set<string>} chats whose load failed; retried only by refresh() */
  const failed = new Set();
  /** @type {Set<() => void>} */
  const listeners = new Set();
  let unavailable = false;
  let lastRefresh = 0;

  const emit = () => {
    for (const listener of [...listeners]) {
      try { listener(); } catch (err) { console.warn('[bookmarks] listener failed', err); }
    }
  };
  const keyOf = (chatId, seq) => `${chatId}:${Number(seq)}`;

  /**
   * @param {string} url
   * @param {RequestInit} [init]
   * @returns {Promise<any>}
   */
  async function request(url, init) {
    const response = await fetchImpl(url, {
      cache: 'no-store',
      credentials: 'include',
      ...init,
      headers: init?.body ? { 'Content-Type': 'application/json' } : undefined,
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data || data.ok === false) {
      if (response.status === 403 && !init?.method) unavailable = true;
      const error = new Error(data?.error || `HTTP ${response.status}`);
      /** @type {any} */ (error).code = data?.code || '';
      throw error;
    }
    return data;
  }

  /** @param {{ scope?: string, chatId?: string, q?: string }} [query] */
  async function list(query = {}) {
    const params = new URLSearchParams();
    for (const [name, value] of Object.entries(query)) if (value) params.set(name, String(value));
    const data = await request(`${BASE_URL}?${params}`);
    if (query.chatId) {
      marks.set(query.chatId, new Map(data.marks.map((mark) => [mark.seq, mark.id])));
      failed.delete(query.chatId);
    }
    return data;
  }

  /** Load the marks of one chat once. @param {string} chatId */
  function ensureChat(chatId) {
    if (!chatId || unavailable || marks.has(chatId) || failed.has(chatId)) return loading.get(chatId) || Promise.resolve();
    if (loading.has(chatId)) return loading.get(chatId);
    const promise = list({ scope: 'chat', chatId })
      .then(() => emit())
      .catch(() => {
        failed.add(chatId);
        // Refused (not the owner): repaint so the stars disappear.
        if (unavailable) emit();
      })
      .finally(() => loading.delete(chatId));
    loading.set(chatId, promise);
    return promise;
  }

  /** Refetch one known chat, or all of them. @param {string} [chatId] */
  async function refresh(chatId) {
    if (unavailable) return;
    lastRefresh = Date.now();
    if (!chatId) {
      try {
        const data = await list({ scope: 'all' });
        const next = new Map();
        for (const mark of data.marks || []) {
          const separator = String(mark.id || '').lastIndexOf(':');
          const id = separator > 0 ? String(mark.id).slice(0, separator) : '';
          const seq = Number(mark.seq);
          if (!id || !Number.isInteger(seq)) continue;
          if (!next.has(id)) next.set(id, new Map());
          next.get(id).set(seq, mark.id);
        }
        marks.clear();
        for (const [id, entries] of next) marks.set(id, entries);
        failed.clear();
      } catch {
        // Keep the last known marks when a reconnect refresh is unavailable.
      }
      emit();
      return;
    }
    const ids = [chatId];
    failed.clear();
    await Promise.all(ids.filter((id) => marks.has(id) || !chatId).map(
      (id) => list({ scope: 'chat', chatId: id }).catch(() => {}),
    ));
    emit();
  }

  function isSaved(chatId, seq) {
    const key = keyOf(chatId, seq);
    if (pending.has(key)) return pending.get(key);
    return marks.get(chatId)?.has(Number(seq)) === true;
  }

  /**
   * Save or remove one message. The star flips immediately and flips back when the server refuses.
   *
   * @returns {Promise<{ ok: boolean, saved: boolean, error?: string }>}
   */
  async function toggle(chatId, seq) {
    const key = keyOf(chatId, seq);
    if (pending.has(key)) return { ok: false, saved: pending.get(key) === true, error: 'pending' };
    await ensureChat(chatId);
    if (pending.has(key)) return { ok: false, saved: pending.get(key) === true, error: 'pending' };
    const wasSaved = marks.get(chatId)?.has(Number(seq)) === true;
    pending.set(key, !wasSaved);
    emit();
    try {
      const known = marks.get(chatId) || new Map();
      if (wasSaved) {
        await request(`${BASE_URL}/${encodeURIComponent(known.get(Number(seq)))}`, { method: 'DELETE' });
        marks.get(chatId)?.delete(Number(seq));
      } else {
        const data = await request(BASE_URL, { method: 'POST', body: JSON.stringify({ chatId, seq: Number(seq) }) });
        const current = marks.get(chatId) || new Map();
        current.set(Number(seq), data.bookmark.id);
        marks.set(chatId, current);
      }
      pending.delete(key);
      emit();
      return { ok: true, saved: !wasSaved };
    } catch (err) {
      pending.delete(key);
      emit();
      return { ok: false, saved: wasSaved, error: String(err?.message || err) };
    }
  }

  /** @param {{ id: string, chatId: string, seq: number }} bookmark */
  async function remove(bookmark) {
    await request(`${BASE_URL}/${encodeURIComponent(bookmark.id)}`, { method: 'DELETE' });
    marks.get(bookmark.chatId)?.delete(Number(bookmark.seq));
    emit();
  }

  async function setNote(id, note) {
    const data = await request(`${BASE_URL}/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ note }) });
    emit();
    return data.bookmark;
  }

  /**
   * Cross-device and reconnect refresh.
   * @param {Window} win
   */
  function attach(win) {
    win.addEventListener('cretli-message-bookmarks-changed', (event) => {
      const chatId = /** @type {CustomEvent} */ (event).detail?.chatId;
      // A chat that is not loaded has no stars on screen; the panel still reloads through emit().
      void refresh(chatId);
    });
    win.addEventListener('cretli-chat-socket-reconnected', () => void refresh());
    win.addEventListener('online', () => void refresh());
    win.document?.addEventListener('visibilitychange', () => {
      if (win.document.visibilityState === 'visible' && Date.now() - lastRefresh > VISIBLE_REFRESH_MS) void refresh();
    });
  }

  return {
    list, ensureChat, refresh, isSaved, toggle, remove, setNote, attach,
    isAvailable: () => !unavailable,
    /** @param {() => void} listener */
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export const bookmarkStore = createBookmarkStore();
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') bookmarkStore.attach(window);

/** @type {((chatId: string, seq: number) => Promise<{ opened: boolean, revealed: boolean }>) | null} */
let chatOpener = null;

/** The sidebar owns project / chat switching; app wiring hands its opener over. */
export function setSavedMessageOpener(opener) {
  chatOpener = opener;
}

export function openSavedMessage(chatId, seq) {
  return chatOpener ? chatOpener(chatId, seq) : Promise.resolve({ opened: false, revealed: false });
}
