/**
 * Compact Workspace Watcher card embedded in a `settings` chat widget (section `watcher`).
 *
 * Unlike the Todo tab bar (module-global, bound to the header workspace), every instance here is
 * self-contained and scoped to the chat that shows it: each request carries `chatId`, and the
 * server's workspace-scope middleware resolves that chat's own workspace. Actions are the same
 * REST routes the Todo bar uses (mode PATCH, pause/resume); the human clicks them.
 */
import { t, getCurrentLang } from '../../i18n/index.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import { sharedState } from '../../state/index.js';
import {
  WATCHER_MODES,
  renderWatcherBarHtml,
  renderWatcherDecisionsHtml,
} from './watcherStatus.js';
import { watcherFragment } from '../settings/watcher/safeHtml.js';
import { getWorkspaceWatcherView, whenWatcherTabVisible } from './watcherGetCoalesce.js';
import '../../components/ui/index.js';
import './watcher-panel.scss';

/**
 * @param {string} path
 * @param {string} chatId
 */
function withChatScope(path, chatId) {
  return `${path}${path.includes('?') ? '&' : '?'}chatId=${encodeURIComponent(chatId)}`;
}

/** Minimum gap between two reads of one chat's Watcher view (the live signal fires on every tick). */
const READ_INTERVAL_MS = 3000;

/** Reads shared by every card of one chat: one request in flight and a short-lived result. */
/** @type {Map<string, { at: number, promise: Promise<any> }>} */
const sharedReads = new Map();

/**
 * @param {string} chatId
 * @param {() => Promise<any>} read
 * @param {boolean} fresh skip the cache (after a change made from the card)
 */
function readShared(chatId, read, fresh) {
  const cached = sharedReads.get(chatId);
  if (!fresh && cached && Date.now() - cached.at < READ_INTERVAL_MS) return cached.promise;
  const promise = read();
  const entry = { at: Date.now(), promise };
  sharedReads.set(chatId, entry);
  // A failed read must not be served from the cache.
  promise.catch(() => { if (sharedReads.get(chatId) === entry) sharedReads.delete(chatId); });
  return promise;
}

/**
 * Mount the card into `root`; returns the unmount function.
 *
 * @param {HTMLElement} root
 * @param {{ tab?: string, chatId?: string }} [options]
 * @returns {() => void}
 */
export function mountWatcherSettingsEmbed(root, options = {}) {
  const chatId = String(options.chatId || '').trim();
  let alive = true;
  let generation = 0;
  let whyOpen = false;
  let busy = false;
  let error = '';
  /** @type {Record<string, any> | null} */
  let view = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let trailing = null;
  let lastLoadAt = 0;

  root.classList.add('watcher-chat-embed');
  const bar = document.createElement('div');
  bar.className = 'todo-watcher-bar';
  bar.dataset.watcherEmbedBar = '';
  const errorEl = document.createElement('cr-alert');
  errorEl.setAttribute('tone', 'error');
  errorEl.dataset.watcherEmbedError = '';
  errorEl.setAttribute('role', 'alert');
  errorEl.hidden = true;
  const why = document.createElement('div');
  why.className = 'todo-watcher-why';
  why.dataset.watcherEmbedWhy = '';
  why.hidden = true;
  root.replaceChildren(bar, errorEl, why);

  /**
   * @param {string} path
   * @param {{ method?: string, body?: unknown }} [init]
   */
  async function api(path, init = {}) {
    const headers = { Accept: 'application/json', 'Accept-Language': getCurrentLang() };
    if (init.body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await cretliApiFetch(withChatScope(path, chatId), {
      method: init.method || 'GET',
      headers,
      credentials: 'include',
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || json?.ok === false) throw new Error(String(json?.error || res.status));
    return json;
  }

  function paint() {
    if (!alive) return;
    errorEl.hidden = !error;
    errorEl.textContent = error;
    if (!view) {
      const loading = document.createElement('p');
      loading.className = 'cr-hint';
      loading.textContent = error ? '' : t('chatWidgets.loading');
      bar.replaceChildren(loading);
      why.hidden = true;
      return;
    }
    // The shared string renderers escape their values; watcherFragment also strips anything executable.
    bar.replaceChildren(watcherFragment(renderWatcherBarHtml(view, { whyOpen })));
    bar.querySelectorAll('cr-bar-select, cr-bar-button').forEach((control) => {
      if (busy && !control.hasAttribute('data-watcher-why')) /** @type {HTMLButtonElement} */ (control).disabled = true;
    });
    why.hidden = !whyOpen;
    if (whyOpen) {
      const decisions = Array.isArray(view?.watcher?.decisions) ? view.watcher.decisions.slice(-20).reverse() : [];
      why.replaceChildren(watcherFragment(renderWatcherDecisionsHtml(decisions)));
    }
  }

  async function load(fresh = false) {
    const seq = ++generation;
    lastLoadAt = Date.now();
    try {
      // Through the shared GET coalescer: other surfaces reading the same chat-scoped view share the request.
      const next = await readShared(chatId, () => getWorkspaceWatcherView(withChatScope('/api/workspace-watcher', chatId))
        .then(({ status, json }) => {
          const body = /** @type {any} */ (json);
          if (status < 200 || status >= 300 || body?.ok === false) throw new Error(String(body?.error || status));
          return body;
        }), fresh);
      if (!alive || seq !== generation) return;
      view = next;
      error = '';
    } catch (err) {
      if (!alive || seq !== generation) return;
      error = t('chatWidgets.settingsWidget.watcherLoadError', { error: String(err?.message || err) });
    }
    paint();
  }

  /** @param {string} path @param {{ method: string, body?: unknown }} init */
  async function mutate(path, init) {
    if (busy) return;
    busy = true;
    error = '';
    paint();
    try {
      await api(path, init);
    } catch (err) {
      error = t('chatWidgets.settingsWidget.watcherActionError', { error: String(err?.message || err) });
    } finally {
      busy = false;
    }
    await load(true);
  }

  /** @type {(() => void) | null} */
  let cancelVisibleWait = null;

  /**
   * Live signal: at most one read per interval, with one trailing read for the
   * last change. A hidden tab defers that read until it is visible again.
   */
  function scheduleLoad() {
    if (trailing || cancelVisibleWait) return;
    const wait = Math.max(0, lastLoadAt + READ_INTERVAL_MS - Date.now());
    trailing = setTimeout(() => {
      trailing = null;
      if (!alive) return;
      let ran = false;
      const cancel = whenWatcherTabVisible(() => {
        ran = true;
        cancelVisibleWait = null;
        if (alive) void load();
      });
      // A visible tab ran the read synchronously; only a deferred read is pending.
      if (!ran) cancelVisibleWait = cancel;
    }, wait);
  }

  const onChange = (/** @type {Event} */ event) => {
    const target = event.target;
    if (!(target instanceof Element) || !target.matches('[data-watcher-mode]')) return;
    const mode = String(/** @type {HTMLSelectElement} */ (target).value || '');
    if (!WATCHER_MODES.includes(mode)) return;
    void mutate('/api/workspace-watcher', { method: 'PATCH', body: { mode } });
  };
  const onClick = (/** @type {Event} */ event) => {
    const target = event.target instanceof Element
      ? event.target.closest('[data-watcher-action],[data-watcher-why],[data-watcher-open-chat]')
      : null;
    if (!target) return;
    const action = target.getAttribute('data-watcher-action');
    if (action === 'pause' || action === 'resume') {
      void mutate(`/api/workspace-watcher/${action}`, { method: 'POST', body: {} });
      return;
    }
    if (target.hasAttribute('data-watcher-why')) {
      whyOpen = !whyOpen;
      paint();
      return;
    }
    const openId = String(target.getAttribute('data-watcher-open-chat') || '').trim();
    if (openId) void import('../todo/views/todoRowMenu.js').then((mod) => mod.openWatcherChat(openId));
  };
  const onLang = () => paint();

  bar.addEventListener('change', onChange);
  bar.addEventListener('click', onClick);
  window.addEventListener('cr-lang-changed', onLang);
  const unsubscribe = sharedState.onWatcherChanged(scheduleLoad);

  if (!chatId) {
    error = t('chatWidgets.unavailable');
    paint();
  } else {
    paint();
    void load();
  }

  return () => {
    alive = false;
    generation += 1;
    if (trailing) clearTimeout(trailing);
    if (cancelVisibleWait) cancelVisibleWait();
    cancelVisibleWait = null;
    bar.removeEventListener('change', onChange);
    bar.removeEventListener('click', onClick);
    window.removeEventListener('cr-lang-changed', onLang);
    if (typeof unsubscribe === 'function') unsubscribe();
    root.replaceChildren();
  };
}
