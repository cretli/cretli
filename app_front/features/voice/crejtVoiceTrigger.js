import { readStorageValueWithAlias, removeStorageValueWithAlias, writeStorageValueWithAlias } from '../../lib/storageKeyAlias.js';
import { sharedState } from '../../state/index.js';

/**
 * Dictation through the Crejt Voice Android app instead of the browser's Web Speech.
 *
 * The send bar microphone opens an `intent://` link (needs the tap's user gesture). Crejt Voice
 * shows a translucent screen for a moment, starts recording and returns to Chrome; when the
 * text is ready its accessibility service puts it into the field focused on the page (or the
 * clipboard without it). A second tap sends the same `toggle` and stops the recording.
 * Crejt Voice must allow it: Settings → "Start from a web page".
 *
 * Which engine the microphone uses: the device choice (chat settings → Voice, localStorage)
 * when the user made one, otherwise the global default (Settings → Voice, server setting
 * `dictationEngine`), which only applies on Android where the intent link works.
 */

const ENGINE_STORAGE_KEY = 'cretli-dictation-engine';
export const CREJT_VOICE_PACKAGE = 'com.crejt.voice';
export const DICTATION_ENGINES = /** @type {const} */ (['browser', 'crejtvoice']);

/** @typedef {'toggle'|'start'|'stop'|'cancel'} CrejtVoiceAction */
/** @typedef {'browser'|'crejtvoice'} DictationEngine */

/**
 * @param {unknown} value
 * @returns {DictationEngine | null}
 */
export function normalizeDictationEngine(value) {
  return value === 'browser' || value === 'crejtvoice' ? value : null;
}

/** @returns {DictationEngine | null} this device's explicit choice, null = follow the global default */
export function getDeviceDictationEngine() {
  if (typeof localStorage === 'undefined') return null;
  try {
    return normalizeDictationEngine(readStorageValueWithAlias(localStorage, ENGINE_STORAGE_KEY, ''));
  } catch {
    return null;
  }
}

/** @returns {DictationEngine} the global default from the server settings */
export function getGlobalDictationEngine() {
  const settings = /** @type {{ dictationEngine?: unknown } | null} */ (sharedState.settings.get());
  return normalizeDictationEngine(settings?.dictationEngine) || 'browser';
}

/**
 * @param {{ device?: DictationEngine | null, global?: DictationEngine, android?: boolean }} [input]
 * @returns {boolean} true when the send bar microphone should drive Crejt Voice
 */
export function resolveCrejtVoiceDictation(input = {}) {
  const device = input.device === undefined ? getDeviceDictationEngine() : input.device;
  if (device) return device === 'crejtvoice';
  const global = input.global || getGlobalDictationEngine();
  const android = input.android === undefined ? isAndroidBrowser() : input.android;
  return android && global === 'crejtvoice';
}

/** @returns {boolean} the effective choice on this device (kept name: chat settings checkbox) */
export function getStoredCrejtVoiceDictation() {
  return resolveCrejtVoiceDictation();
}

/**
 * Saves this device's choice; a choice equal to what the global default gives here is
 * dropped, so the device follows later changes of the default again.
 *
 * @param {boolean} enabled
 */
export function setStoredCrejtVoiceDictation(enabled) {
  if (typeof localStorage === 'undefined') return;
  try {
    if (resolveCrejtVoiceDictation({ device: null }) === !!enabled) {
      removeStorageValueWithAlias(localStorage, ENGINE_STORAGE_KEY);
    } else {
      writeStorageValueWithAlias(localStorage, ENGINE_STORAGE_KEY, enabled ? 'crejtvoice' : 'browser');
    }
  } catch {}
}

/**
 * @param {CrejtVoiceAction} [action]
 * @param {number | null} [tapAt] `Date.now()` of the tap; Crejt Voice (same device clock) uses
 *   it to measure how long the start and the stop took
 * @returns {string} Chrome intent link; it opens only the Crejt Voice package
 */
export function buildCrejtVoiceUrl(action = 'toggle', tapAt = null) {
  const tap = Number.isFinite(tapAt) ? `&t=${Math.trunc(Number(tapAt))}` : '';
  return `intent://dictate?action=${encodeURIComponent(action)}${tap}#Intent;scheme=crejtvoice;package=${CREJT_VOICE_PACKAGE};end`;
}

/**
 * @param {{ userAgent?: string } | undefined} [nav]
 * @returns {boolean} intent links only work in Chrome-based browsers on Android
 */
export function isAndroidBrowser(nav = typeof navigator === 'undefined' ? undefined : navigator) {
  return /Android/i.test(String(nav?.userAgent || ''));
}

/**
 * Opens the link from the current user gesture. The page's field must keep the focus: Crejt
 * Voice inserts into whatever field is focused when the text is ready.
 *
 * @param {CrejtVoiceAction} [action]
 * @param {{ focusTarget?: HTMLElement | null, doc?: Document }} [options]
 */
export function launchCrejtVoice(action = 'toggle', options = {}) {
  const doc = options.doc || (typeof document === 'undefined' ? undefined : document);
  if (!doc) return;
  options.focusTarget?.focus?.({ preventScroll: true });
  const link = doc.createElement('a');
  link.href = buildCrejtVoiceUrl(action, Date.now());
  link.rel = 'noopener';
  link.style.display = 'none';
  doc.body.appendChild(link);
  try { link.click(); } finally { link.remove(); }
}

/**
 * Hooks the send bar microphone: while the option is on, a tap goes to Crejt Voice and the
 * browser dictation handlers of the same button never run. The option is read on every tap,
 * so switching it needs no reload.
 *
 * @param {{
 *   micBtn: HTMLButtonElement,
 *   getInputElement: () => (HTMLTextAreaElement | HTMLInputElement | null | undefined),
 *   isEnabled?: () => boolean,
 *   launch?: typeof launchCrejtVoice,
 *   listeningTitle?: () => string,
 *   idleTitle?: () => string,
 *   onDictated?: () => void,
 *   now?: () => number,
 * }} options
 * @returns {{ isListening: () => boolean, reset: () => void }}
 */
export function attachCrejtVoiceMic(options) {
  const {
    micBtn,
    getInputElement,
    isEnabled = getStoredCrejtVoiceDictation,
    launch = launchCrejtVoice,
    listeningTitle = () => '',
    idleTitle = () => '',
    onDictated = () => {},
    now = Date.now,
  } = options;
  /** Local guess only: the recording can also be stopped from the bubble or the notification. */
  let listening = false;
  /** Until when a bulk insertion counts as the transcript; it arrives after the stop tap. */
  let expectTextUntil = 0;
  let lastLength = 0;

  function setListening(value) {
    listening = value;
    micBtn.classList.toggle('listening', value);
    micBtn.setAttribute('aria-pressed', value ? 'true' : 'false');
    const title = value ? listeningTitle() : idleTitle();
    if (title) micBtn.title = title;
  }

  // Keep the focus in the text field: a focused button would leave Crejt Voice nothing to fill.
  micBtn.addEventListener('pointerdown', (event) => {
    if (isEnabled()) event.preventDefault();
  });
  micBtn.addEventListener('click', (event) => {
    if (!isEnabled()) return;
    event.stopImmediatePropagation();
    event.preventDefault();
    const input = getInputElement();
    if (input?.readOnly) return;
    if (input) {
      watch(input);
      suppressKeyboard(input);
      lastLength = String(input.value ?? '').length;
      expectTextUntil = now() + EXPECT_TEXT_MS;
    }
    launch('toggle', { focusTarget: input || null });
    setListening(!listening);
  }, { capture: true });

  /** @type {WeakSet<EventTarget>} */
  const watched = new WeakSet();
  function watch(input) {
    if (watched.has(input)) return;
    watched.add(input);
    // The dictated text arrives as an edit of the field: the recording is over by then.
    input.addEventListener('input', () => {
      if (listening) setListening(false);
      const length = String(input.value ?? '').length;
      // Typing adds one character per event; the transcript lands at once.
      if (length - lastLength > 1 && now() < expectTextUntil) {
        expectTextUntil = 0;
        onDictated();
      }
      lastLength = length;
    });
    // Tapping the field means "I want to type": the keyboard comes back.
    input.addEventListener('pointerdown', () => restoreKeyboard(input));
  }

  return {
    isListening: () => listening,
    reset: () => setListening(false),
  };
}

/** Longest wait for a transcript after the last microphone tap. */
const EXPECT_TEXT_MS = 10 * 60 * 1000;
const SAVED_INPUT_MODE = 'crejtVoiceInputMode';

/**
 * Keeps the field focused (Crejt Voice fills the focused field) without the on-screen
 * keyboard: `inputmode="none"` until the user taps the field again.
 *
 * @param {HTMLElement} input
 */
export function suppressKeyboard(input) {
  if (!input?.dataset || SAVED_INPUT_MODE in input.dataset) return;
  input.dataset[SAVED_INPUT_MODE] = input.getAttribute?.('inputmode') ?? '';
  input.setAttribute?.('inputmode', 'none');
}

/** @param {HTMLElement} input */
export function restoreKeyboard(input) {
  if (!input?.dataset || !(SAVED_INPUT_MODE in input.dataset)) return;
  const previous = input.dataset[SAVED_INPUT_MODE];
  delete input.dataset[SAVED_INPUT_MODE];
  if (previous) input.setAttribute?.('inputmode', previous);
  else input.removeAttribute?.('inputmode');
}
