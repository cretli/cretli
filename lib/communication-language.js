/**
 * Language agents use to talk to the human, and the language of server-written card text.
 *
 * The interface language lives in the browser (localStorage), so background work (Watcher cycles,
 * delegations, decision cards) cannot see it. The client reports it as `settings.uiLanguage`, and
 * `settings.communicationLanguage` either follows it (`auto`, the default) or pins a language.
 *
 * Code, comments, commit messages and identifiers stay in English regardless of this setting.
 */
import fs from 'node:fs';
import { resolveDataPath } from './runtime-paths.js';
import { assertDataWriteAllowed } from './test-write-guard.js';

export const UI_LANGUAGES = Object.freeze(['en', 'pl']);
export const COMMUNICATION_LANGUAGES = Object.freeze(['auto', ...UI_LANGUAGES]);
export const DEFAULT_COMMUNICATION_LANGUAGE = 'auto';
const FALLBACK_LANGUAGE = 'en';

/** Settings are re-read at most this often on the per-turn prompt path. */
const CACHE_TTL_MS = 3000;
/** @type {{ at: number, value: 'en' | 'pl' } | null} */
let cache = null;

/**
 * Both keys live in config.json itself (not in the SQL workspace sections), so a plain read is
 * enough. Importing `persist/settings.js` here would close an import cycle through the prompt
 * builders.
 *
 * @returns {Record<string, any>}
 */
function readLanguageConfig() {
  try {
    const file = resolveDataPath('config.json');
    // A test without an isolated data dir must not pick up the operator's language (English then).
    assertDataWriteAllowed(file);
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** @param {unknown} value @returns {'en' | 'pl' | ''} */
export function normalizeUiLanguage(value) {
  const lang = String(value ?? '').trim().toLowerCase().slice(0, 2);
  return UI_LANGUAGES.includes(lang) ? /** @type {'en' | 'pl'} */ (lang) : '';
}

/** @param {unknown} value @returns {'auto' | 'en' | 'pl' | ''} */
export function normalizeCommunicationLanguage(value) {
  const lang = String(value ?? '').trim().toLowerCase();
  return COMMUNICATION_LANGUAGES.includes(lang) ? /** @type {'auto' | 'en' | 'pl'} */ (lang) : '';
}

/**
 * Stored choice plus the effective language.
 *
 * @param {Record<string, any> | null} [settings] loadSettings() result; loaded when omitted
 * @returns {{ communicationLanguage: 'auto' | 'en' | 'pl', uiLanguage: 'en' | 'pl' | '', effective: 'en' | 'pl' }}
 */
export function getCommunicationLanguageSettings(settings = null) {
  const cfg = settings || readLanguageConfig();
  const communicationLanguage = normalizeCommunicationLanguage(cfg?.communicationLanguage) || DEFAULT_COMMUNICATION_LANGUAGE;
  const uiLanguage = normalizeUiLanguage(cfg?.uiLanguage);
  const effective = communicationLanguage === 'auto' ? (uiLanguage || FALLBACK_LANGUAGE) : communicationLanguage;
  return { communicationLanguage, uiLanguage, effective };
}

/**
 * Effective communication language for prompts and server-written card text (short-lived cache).
 * A failed settings read falls back to English rather than failing the caller.
 *
 * @returns {'en' | 'pl'}
 */
export function resolveCommunicationLanguage() {
  const now = Date.now();
  if (cache && now - cache.at < CACHE_TTL_MS) return cache.value;
  let value = /** @type {'en' | 'pl'} */ (FALLBACK_LANGUAGE);
  try {
    value = getCommunicationLanguageSettings().effective;
  } catch {
    value = FALLBACK_LANGUAGE;
  }
  cache = { at: now, value };
  return value;
}

/** Drop the cached language (after a settings write, and in tests). */
export function invalidateCommunicationLanguageCache() {
  cache = null;
}

const LANGUAGE_NAMES = Object.freeze({ en: 'English', pl: 'Polish' });

/**
 * Prompt block telling the agent which language to use with the human. Empty for English, the
 * models' default, so English installs keep a byte-identical prompt.
 *
 * @param {string} [lang] effective language; resolved from settings when omitted
 * @returns {string}
 */
export function buildCommunicationLanguageBlock(lang = resolveCommunicationLanguage()) {
  const normalized = normalizeUiLanguage(lang);
  if (!normalized || normalized === 'en') return '';
  const name = LANGUAGE_NAMES[normalized];
  return [
    '[COMMUNICATION LANGUAGE]',
    `The user's Cretli is set to ${name}. Write everything the human reads in ${name}:`,
    'your replies and summaries, questions, and the human-facing text you pass to tools',
    '(decision_request question, option labels and effects, why; watcher_report summary, question and options;',
    'todo titles and bodies; delegation reports a human reads).',
    'Keep code, code comments, commit messages, identifiers, file paths and tool argument keys in English,',
    'and follow any stricter language rule of the project.',
  ].join('\n');
}
