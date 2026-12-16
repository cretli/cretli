/**
 * Real dependencies of the `manage` voice tool (`voiceManageTools.js`). App modules
 * are imported on demand so loading the Realtime tool table stays cheap and DOM-free.
 */

import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import { getChatHistory, getTodos } from '../../core/api/index.js';
import { getCurrentLang } from '../../i18n/index.js';
import { getTodoWorkspaceFolder } from '../todo/todoWorkspaceScope.js';
import { DICTATION_LANGS, getSpeechRecognitionCtor } from './browserSpeechInput.js';
import { appendVoiceSessionEvent } from './voiceSessionLog.js';

export const VOICE_AUTHORITY_URL = '/api/voice/authority';
const OPERATOR_STATUS_URL = '/api/operator/internal/status';
const OPERATOR_MESSAGE_URL = '/api/operator/internal/message';
/** How long the passphrase listener waits for the owner to speak. */
export const PASSPHRASE_LISTEN_MS = 8000;
const OPERATOR_THREAD_TAIL = 20;

/**
 * @param {string} url
 * @param {RequestInit} [init]
 * @returns {Promise<{ status: number, json: any }>}
 */
async function requestJson(url, init) {
  const response = await cretliApiFetch(url, { cache: 'no-store', ...(init || {}) });
  let json = null;
  try { json = await response.json(); } catch { json = null; }
  return { status: response.status, json };
}

/**
 * One-shot local recognition of the voice passphrase. The model's microphone is muted
 * for the duration so the passphrase never reaches the voice model; the transcript only
 * goes back to the caller, which compares its hash and drops it.
 *
 * @param {{ win?: any, listenMs?: number }} [options]
 * @returns {Promise<string>} '' when nothing was heard or speech recognition is missing
 */
export async function captureVoicePassphrase(options = {}) {
  const win = options.win ?? (typeof window === 'undefined' ? undefined : window);
  const Ctor = getSpeechRecognitionCtor(win);
  if (!win || !Ctor) return '';
  const mute = (muted) => {
    try { win.dispatchEvent(new CustomEvent('cr-voice-mic-mute-request', { detail: { muted, handled: false } })); } catch { /* no panel */ }
  };
  mute(true);
  try {
    return await new Promise((resolve) => {
      const recognizer = new Ctor();
      recognizer.continuous = false;
      recognizer.interimResults = false;
      recognizer.lang = DICTATION_LANGS[getCurrentLang() === 'pl' ? 'pl' : 'en'];
      let settled = false;
      const finish = (text) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { recognizer.stop(); } catch { /* already stopped */ }
        resolve(String(text || ''));
      };
      const timer = setTimeout(() => finish(''), options.listenMs ?? PASSPHRASE_LISTEN_MS);
      recognizer.onresult = (event) => {
        const result = event?.results?.[0]?.[0];
        finish(result?.transcript || '');
      };
      recognizer.onerror = () => finish('');
      recognizer.onend = () => finish('');
      try { recognizer.start(); } catch { finish(''); }
    });
  } finally {
    mute(false);
  }
}

/**
 * @returns {import('./voiceManageTools.js').ManageToolDeps}
 */
export function buildManageToolDeps({ getActiveChatId }) {
  return {
    async listCards() {
      const car = await import('../car/carService.js');
      await car.refreshCarCards();
      // Review-lesson proposals are never decided by voice (same rule as the car view).
      return car.carCards.get().filter((card) => card && card.kind !== 'lesson_candidate');
    },
    currentCardId() {
      return '';
    },
    workspaceLabel(folder) {
      return String(folder || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '';
    },
    async getWatcherView() {
      const { watcherApi } = await import('../settings/watcher/api.js');
      const res = await watcherApi('/api/workspace-watcher');
      return res.json?.ok ? res.json : null;
    },
    async listTodos() {
      const data = await getTodos(getTodoWorkspaceFolder());
      return Array.isArray(data?.items) ? data.items : [];
    },
    async askOperator(text) {
      const res = await requestJson(OPERATOR_MESSAGE_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, source: 'voice' }),
      });
      return res.status < 400 && res.json?.ok ? { ok: true } : { ok: false, error: String(res.json?.error || `HTTP ${res.status}`) };
    },
    async readOperatorThread() {
      const status = await requestJson(OPERATOR_STATUS_URL);
      const chatId = String(status.json?.chatId || '');
      if (!chatId) return [];
      const history = await getChatHistory(chatId, { tail: OPERATOR_THREAD_TAIL });
      return Array.isArray(history?.events) ? history.events : [];
    },
    async getAuthority() {
      const res = await requestJson(VOICE_AUTHORITY_URL);
      if (res.status >= 400 || !res.json?.ok) return { enabled: false, passphrase: null };
      return { enabled: res.json.enabled === true, passphrase: res.json.passphrase || null };
    },
    capturePassphrase: () => captureVoicePassphrase(),
    async submitDecision({ card, optionId, voice }) {
      // The existing human route, from this tab's cookie session (+ CSRF via cretliApiFetch).
      const scope = card.workspaceFolder && card.workspaceFolder !== getTodoWorkspaceFolder()
        ? `?workspaceFolder=${encodeURIComponent(card.workspaceFolder)}`
        : '';
      const res = await requestJson(`/api/decisions/${encodeURIComponent(card.id)}${scope}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          optionId,
          expectedRevision: card.revision,
          reason: '',
          workspaceFolder: card.workspaceFolder,
          gesture: false,
          detailsOpened: true,
          source: 'voice',
          voice,
        }),
      });
      if (res.status === 409) return { ok: false, stale: true, code: String(res.json?.code || 'CONFLICT') };
      if (res.status >= 400 || !res.json?.ok) return { ok: false, code: String(res.json?.code || `HTTP ${res.status}`) };
      import('../car/carService.js').then((car) => car.refreshCarCards()).catch(() => {});
      return { ok: true };
    },
    getActiveChatId,
    audit(event, data) {
      appendVoiceSessionEvent(event, data);
    },
  };
}
