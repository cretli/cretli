/**
 * Voice authority over decision cards (ADR docs/operator-internal-decision.md §10,
 * owner amendment 2026-11-11).
 *
 * Plain ESM, no Node-only imports: the browser voice tools (`voiceManageTools.js`)
 * and the server resolution route (`lib/routes/decisions-routes.js`) share these
 * rules, so the client refuses early and the server refuses again.
 *
 * Tiers of a card for a spoken answer:
 * - `voice`: not human-only; the owner may answer by voice after the card was read
 *   aloud and its name repeated.
 * - `full_voice`: human-only kinds `plan_approval`, `integration`, `policy_upgrade`;
 *   only with the opt-in "full voice authority" setting, the card read aloud in the
 *   same session, its name repeated, the voice passphrase verified on the client and a
 *   60 s window bound to card id + revision + workspace + chat.
 * - `touch_only`: never by voice, whatever the setting: `doc_proposal`, push/merge to a
 *   protected or main branch, real-data operations, secrets and credentials, grants,
 *   kill-switch changes.
 *
 * `source: 'voice'` on the request is client-asserted. It never grants anything: the
 * human session + CSRF check of the route stays the authorisation boundary, and this
 * policy only adds refusals on top of it (and the audit marker).
 */

/** Human-only kinds the owner may decide by voice in full voice authority mode. */
export const VOICE_FULL_AUTHORITY_KINDS = Object.freeze(['plan_approval', 'integration', 'policy_upgrade']);
/** Kinds that stay touch-only even in full voice authority mode. */
export const VOICE_TOUCH_ONLY_KINDS = Object.freeze(['doc_proposal']);
/** Read-aloud -> confirmation window. */
export const VOICE_DECISION_WINDOW_MS = 60_000;
/** Accepted clock skew between the browser and the server for `confirmedAt`. */
export const VOICE_DECISION_CLOCK_SKEW_MS = 5_000;
/** PBKDF2 parameters of the voice passphrase record (derived in the browser, never sent in clear). */
export const VOICE_PASSPHRASE_ITERATIONS = 120_000;
export const VOICE_PASSPHRASE_MIN_CHARS = 4;
const NAME_TOKENS = 3;

/**
 * Matters that stay touch-only in every mode. Matched on the card title / question and
 * the chosen option's id, label and effect (not on the free-form summary, which may only
 * describe the context).
 */
const TOUCH_ONLY_PATTERNS = Object.freeze([
  { code: 'push_merge', re: /\b(force[- ]?push|git push)\b/i },
  { code: 'push_merge', re: /\b(push|merge|scal|wypchnij|wypchni|wypych)\w*\b[^.\n]{0,60}\b(main|master|protected|chronion\w*|g[lł][oó]wn\w*|production|prod)\b/i },
  { code: 'real_data', re: /\b(real|production|produkcyjn\w*|realn\w*)\s+(data|dane|danych|database|bazy?|bazie)\b/i },
  { code: 'real_data', re: /\b(cutover|data migration|migracj\w* danych|drop table|delete data|usu\w* dan\w*)\b/i },
  { code: 'secrets', re: /\b(secrets?|sekret\w*|credentials?|passwords?|has[lł]\w*|api[- ]?keys?|klucz\w* api|access token|auth token|token\w* dost[eę]pu|dane logowania)\b/i },
  { code: 'grants', re: /\b(grants?|always[- ]allow|zawsze zezwalaj|nadaj\w* uprawnie\w*)\b/i },
  { code: 'kill_switch', re: /\b(kill[- ]?switch|wy[lł][aą]cznik\w* awaryjn\w*)\b/i },
]);

/**
 * @param {unknown} value
 * @returns {string} lower case, no diacritics, single spaces
 */
export function normalizeSpoken(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/ł/g, 'l')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * @param {Record<string, any>|null|undefined} card
 * @returns {boolean}
 */
export function isVoiceHumanOnlyCard(card) {
  const kind = String(card?.kind || '');
  return card?.humanOnly === true || VOICE_FULL_AUTHORITY_KINDS.includes(kind) || VOICE_TOUCH_ONLY_KINDS.includes(kind);
}

/**
 * @param {Record<string, any>|null|undefined} card
 * @param {string} [optionId]
 * @returns {string} '' or the touch-only matter the card (or option) touches
 */
export function touchOnlyMatter(card, optionId = '') {
  if (!card) return 'no_card';
  if (VOICE_TOUCH_ONLY_KINDS.includes(String(card.kind || ''))) return 'kind';
  if (card.touchOnly === true) return 'flagged';
  const option = (Array.isArray(card.options) ? card.options : []).find((entry) => entry?.id === optionId);
  if (option?.touchOnly === true) return 'flagged';
  if (/always/i.test(String(optionId || ''))) return 'grants';
  const texts = [card.title, card.question, option?.id, option?.label, option?.effect];
  for (const text of texts) {
    const value = String(text || '');
    if (!value) continue;
    const hit = TOUCH_ONLY_PATTERNS.find((pattern) => pattern.re.test(value));
    if (hit) return hit.code;
  }
  return '';
}

/**
 * Tier of a spoken answer to `card` with `optionId`.
 *
 * @param {Record<string, any>|null|undefined} card
 * @param {string} [optionId] '' classifies the card as a whole (read-aloud)
 * @param {{ fullVoiceAuthority?: boolean }} [authority]
 * @returns {{ ok: true, tier: 'voice'|'full_voice' } | { ok: false, tier: 'touch_only'|'full_voice', code: string, matter?: string }}
 */
export function classifyVoiceDecision(card, optionId = '', authority = {}) {
  const matter = touchOnlyMatter(card, optionId);
  if (matter) return { ok: false, tier: 'touch_only', code: 'touch_only', matter };
  const kind = String(card?.kind || '');
  if (card?.humanOnly === true && !VOICE_FULL_AUTHORITY_KINDS.includes(kind)) {
    // An unknown human-only kind is never decided by voice.
    return { ok: false, tier: 'touch_only', code: 'touch_only', matter: 'human_only_kind' };
  }
  if (VOICE_FULL_AUTHORITY_KINDS.includes(kind)) {
    if (authority?.fullVoiceAuthority !== true) return { ok: false, tier: 'full_voice', code: 'full_voice_disabled' };
    return { ok: true, tier: 'full_voice' };
  }
  return { ok: true, tier: 'voice' };
}

/**
 * The short spoken name of a card the owner has to repeat: the first significant words
 * of its title, without numbers, ids or the producer prefix ("Approve plan: ").
 *
 * @param {Record<string, any>|null|undefined} card
 * @returns {string}
 */
export function voiceCardName(card) {
  const title = String(card?.title || '').replace(/^[^:]{1,24}:\s*/, '');
  const tokens = normalizeSpoken(title).split(' ').filter((token) => token.length >= 3 && !/\d/.test(token));
  const name = tokens.slice(0, NAME_TOKENS).join(' ');
  if (name) return name;
  return normalizeSpoken(card?.kind || '').split(' ').filter(Boolean).join(' ');
}

/**
 * Whether the spoken words repeat the card's name. Each name word must be present; a
 * spoken word that shares the first five letters counts (Polish inflection). A bare
 * "yes" / "tak" never matches.
 *
 * @param {unknown} spoken
 * @param {Record<string, any>|null|undefined} card
 * @returns {boolean}
 */
export function spokenNameMatchesCard(spoken, card) {
  const name = voiceCardName(card);
  if (!name) return false;
  const said = normalizeSpoken(spoken).split(' ').filter(Boolean);
  if (said.length === 0) return false;
  return name.split(' ').every((word) => said.some((token) => token === word
    || (word.length >= 5 && token.length >= 5 && token.slice(0, 5) === word.slice(0, 5))));
}

/**
 * Client-side read-aloud -> confirmation window. A card must be read in this session
 * (`noteRead`), then confirmed within 60 s by `confirm`; any other voice action calls
 * `clear()`. The window is bound to card id, revision, workspace and chat.
 *
 * @param {{ now?: () => number, ttlMs?: number }} [options]
 */
export function createVoiceDecisionWindow(options = {}) {
  const now = options.now || (() => Date.now());
  const ttlMs = options.ttlMs ?? VOICE_DECISION_WINDOW_MS;
  /** @type {{ cardId: string, revision: number, workspaceFolder: string, chatId: string, readAt: number }|null} */
  let open = null;
  /** Cards read aloud in this session: id -> revision (the "read in the same session" rule). */
  const read = new Map();

  return {
    /**
     * @param {Record<string, any>} card
     * @param {{ chatId?: string }} [context]
     */
    noteRead(card, context = {}) {
      const cardId = String(card?.id || '');
      if (!cardId) return null;
      const revision = Number(card.revision);
      read.set(cardId, revision);
      open = {
        cardId,
        revision,
        workspaceFolder: String(card.workspaceFolder || ''),
        chatId: String(context.chatId || card.subject?.chatId || ''),
        readAt: now(),
      };
      return { ...open };
    },
    /** @returns {typeof open} */
    current() {
      if (open && now() - open.readAt > ttlMs) open = null;
      return open ? { ...open } : null;
    },
    clear() {
      open = null;
    },
    /** End of the voice session: nothing read before counts any more. */
    reset() {
      open = null;
      read.clear();
    },
    /**
     * @param {Record<string, any>} card the card as it is now
     * @param {{ chatId?: string }} [context]
     * @returns {{ ok: true, window: NonNullable<typeof open> } | { ok: false, code: string }}
     */
    check(card, context = {}) {
      const window = this.current();
      const cardId = String(card?.id || '');
      if (!read.has(cardId)) return { ok: false, code: 'not_read' };
      if (!window) return { ok: false, code: 'window_expired' };
      if (window.cardId !== cardId) return { ok: false, code: 'window_mismatch' };
      if (window.revision !== Number(card.revision) || read.get(cardId) !== Number(card.revision)) return { ok: false, code: 'stale' };
      if (window.workspaceFolder !== String(card.workspaceFolder || '')) return { ok: false, code: 'window_mismatch' };
      const chatId = String(context.chatId || card.subject?.chatId || '');
      if (window.chatId !== chatId) return { ok: false, code: 'window_mismatch' };
      return { ok: true, window };
    },
  };
}

/**
 * @param {unknown} value
 * @returns {Uint8Array<ArrayBuffer>}
 */
function hexToBytes(value) {
  const hex = String(value || '');
  const bytes = new Uint8Array(new ArrayBuffer(hex.length / 2));
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

/** @param {ArrayBuffer|Uint8Array} buffer @returns {string} */
function bytesToHex(buffer) {
  return Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * @param {unknown} record
 * @returns {boolean} whether it is a stored passphrase record `{ salt, hash, iterations }`
 */
export function isVoicePassphraseRecord(record) {
  const value = /** @type {any} */ (record);
  return Boolean(value && typeof value === 'object'
    && /^[0-9a-f]{32,128}$/.test(String(value.salt || ''))
    && /^[0-9a-f]{64}$/.test(String(value.hash || ''))
    && Number.isSafeInteger(value.iterations) && value.iterations >= 10_000 && value.iterations <= 2_000_000);
}

/**
 * PBKDF2-SHA256 of the normalised spoken passphrase (WebCrypto, browser and Node).
 *
 * @param {string} passphrase
 * @param {{ salt?: string, iterations?: number, crypto?: Crypto }} [options]
 * @returns {Promise<{ salt: string, hash: string, iterations: number }>}
 */
export async function deriveVoicePassphrase(passphrase, options = {}) {
  const cryptoApi = options.crypto || globalThis.crypto;
  if (!cryptoApi?.subtle) throw new Error('webcrypto_unavailable');
  const normalized = normalizeSpoken(passphrase);
  if (normalized.length < VOICE_PASSPHRASE_MIN_CHARS) throw new Error('passphrase_too_short');
  const salt = options.salt || bytesToHex(cryptoApi.getRandomValues(new Uint8Array(16)));
  const iterations = options.iterations || VOICE_PASSPHRASE_ITERATIONS;
  const key = await cryptoApi.subtle.importKey('raw', new TextEncoder().encode(normalized), 'PBKDF2', false, ['deriveBits']);
  const bits = await cryptoApi.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: hexToBytes(salt), iterations }, key, 256);
  return { salt, hash: bytesToHex(bits), iterations };
}

/**
 * Checks a spoken passphrase against the stored record. Runs on the client; the spoken
 * text is never a tool argument, never sent to the model and never logged.
 *
 * @param {unknown} spoken
 * @param {unknown} record
 * @param {{ crypto?: Crypto }} [options]
 * @returns {Promise<boolean>}
 */
export async function verifyVoicePassphrase(spoken, record, options = {}) {
  if (!isVoicePassphraseRecord(record)) return false;
  const stored = /** @type {{ salt: string, hash: string, iterations: number }} */ (record);
  if (normalizeSpoken(spoken).length < VOICE_PASSPHRASE_MIN_CHARS) return false;
  try {
    const derived = await deriveVoicePassphrase(String(spoken), { salt: stored.salt, iterations: stored.iterations, crypto: options.crypto });
    // Constant-time compare of two equal-length hex strings.
    let diff = derived.hash.length ^ stored.hash.length;
    for (let i = 0; i < stored.hash.length; i += 1) diff |= derived.hash.charCodeAt(i) ^ stored.hash.charCodeAt(i);
    return diff === 0;
  } catch {
    return false;
  }
}

/**
 * Server check of a resolution request that carries `source: 'voice'`. It runs after the
 * human-session check and the CAS/option checks of the route, and only refuses.
 *
 * @param {{
 *   card: Record<string, any>, optionId: string, voice?: Record<string, any>|null,
 *   authority?: { fullVoiceAuthority?: boolean, passphraseSet?: boolean }, now?: number,
 * }} input
 * @returns {{ ok: true, tier: 'voice'|'full_voice' } | { ok: false, status: number, code: string, matter?: string }}
 */
export function evaluateVoiceDecisionRequest(input) {
  const { card, optionId } = input;
  const authority = input.authority || {};
  const now = Number.isFinite(input.now) ? Number(input.now) : Date.now();
  const tier = classifyVoiceDecision(card, optionId, authority);
  if (tier.ok === false) {
    return { ok: false, status: 403, code: tier.code === 'touch_only' ? 'VOICE_TOUCH_ONLY' : 'VOICE_FULL_AUTHORITY_DISABLED', ...(tier.matter ? { matter: tier.matter } : {}) };
  }
  if (tier.tier === 'voice') return { ok: true, tier: 'voice' };
  // Full voice authority: every condition of the amendment, re-checked on the server.
  if (authority.passphraseSet !== true) return { ok: false, status: 403, code: 'VOICE_PASSPHRASE_NOT_SET' };
  const voice = input.voice && typeof input.voice === 'object' ? input.voice : null;
  if (!voice || voice.readInSession !== true || voice.nameConfirmed !== true) return { ok: false, status: 403, code: 'VOICE_NOT_CONFIRMED' };
  if (voice.passphraseVerified !== true) return { ok: false, status: 403, code: 'VOICE_PASSPHRASE_REQUIRED' };
  if (String(voice.cardId || '') !== String(card.id || '') || Number(voice.revision) !== Number(card.revision)
    || String(voice.workspaceFolder || '') !== String(card.workspaceFolder || '')
    || String(voice.chatId || '') !== String(card.subject?.chatId || voice.chatId || '')) {
    return { ok: false, status: 409, code: 'VOICE_WINDOW_MISMATCH' };
  }
  const readAt = Number(voice.readAt);
  if (!Number.isFinite(readAt) || readAt > now + VOICE_DECISION_CLOCK_SKEW_MS || now - readAt > VOICE_DECISION_WINDOW_MS) {
    return { ok: false, status: 409, code: 'VOICE_WINDOW_EXPIRED' };
  }
  return { ok: true, tier: 'full_voice' };
}
