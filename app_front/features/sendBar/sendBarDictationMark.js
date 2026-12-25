/**
 * "This draft was dictated" state of one composer, shown as a removable chip.
 *
 * Dictation that Cretli starts itself (Web Speech, server transcription, the Crejt Voice link)
 * calls `mark()`. Text inserted by Crejt Voice on its own, e.g. from its bubble, carries an
 * invisible marker instead: it is recognized here and removed from the field at once.
 * The state is stored next to the draft, so an unsent transcript keeps it after a reload.
 */
import { t } from '../../i18n/index.js';
import { hasVoiceInsertMarker, stripVoiceInsertMarkers } from '../../../lib/voice-dictation-marker.js';

/** Prefix of composer element ids; Crejt Voice recognizes a Cretli composer by it. */
export const COMPOSER_ID_PREFIX = 'cretli-composer-';

const STORAGE_PREFIX = 'cretli-chat-draft-dictated:';

/** Forget the state stored for a chat that no longer exists. */
export function clearStoredDictationMark(id, storage = typeof localStorage !== 'undefined' ? localStorage : null) {
  if (!id || !storage) return;
  try { storage.removeItem(STORAGE_PREFIX + id); } catch { /* Private mode may reject storage writes. */ }
}

/**
 * @param {{
 *   host: HTMLElement,
 *   getInputElement: () => (HTMLTextAreaElement | HTMLInputElement | null | undefined),
 *   draftId?: string,
 *   storage?: Storage | null,
 *   onLayoutChange?: () => void,
 *   doc?: Document,
 * }} options `draftId` is the key of the stored state; empty = not stored
 */
export function createDictationMark({
  host,
  getInputElement,
  draftId = '',
  storage = typeof localStorage !== 'undefined' ? localStorage : null,
  onLayoutChange = () => {},
  doc = document,
}) {
  let marked = false;

  function persist() {
    if (!draftId || !storage) return;
    if (!marked) {
      clearStoredDictationMark(draftId, storage);
      return;
    }
    try { storage.setItem(STORAGE_PREFIX + draftId, '1'); } catch { /* quota / private mode: lasts for this page */ }
  }

  function render() {
    host.textContent = '';
    host.hidden = !marked;
    if (marked) {
      const chip = doc.createElement('span');
      chip.className = 'send-keys-ref-chip';
      const label = doc.createElement('span');
      label.className = 'send-keys-ref-chip-label';
      label.title = t('voice.dictatedDraftTitle');
      const icon = doc.createElement('span');
      icon.className = 'mdi mdi-microphone';
      icon.setAttribute('aria-hidden', 'true');
      label.append(icon, ` ${t('voice.dictatedDraft')}`);
      const clear = doc.createElement('button');
      clear.type = 'button';
      clear.className = 'send-keys-todo-chip-clear';
      clear.title = t('voice.dictatedDraftRemove');
      clear.setAttribute('aria-label', t('voice.dictatedDraftRemove'));
      const clearIcon = doc.createElement('span');
      clearIcon.className = 'mdi mdi-close';
      clearIcon.setAttribute('aria-hidden', 'true');
      clear.appendChild(clearIcon);
      clear.addEventListener('click', () => set(false));
      chip.append(label, clear);
      host.appendChild(chip);
    }
    onLayoutChange();
  }

  /** @param {boolean} value */
  function set(value) {
    if (marked === value) return;
    marked = value;
    persist();
    render();
  }

  /** Follow the field: a marked insertion sets the state, an emptied field ends it. */
  function sync() {
    const input = getInputElement();
    const value = input?.value ?? '';
    if (input && hasVoiceInsertMarker(value)) {
      // Left in the text, the invisible characters would swallow Backspace presses.
      const caret = stripVoiceInsertMarkers(value.slice(0, input.selectionStart ?? value.length)).length;
      input.value = stripVoiceInsertMarkers(value);
      input.setSelectionRange?.(caret, caret);
      set(true);
    } else if (!value.trim()) set(false);
  }

  /** After the stored draft is back in the field: the state belongs to it only while there is text. */
  function restore() {
    let stored = false;
    try { stored = Boolean(draftId && storage?.getItem(STORAGE_PREFIX + draftId)); } catch { /* unreadable */ }
    marked = stored && Boolean(getInputElement()?.value.trim());
    if (stored && !marked) persist();
    render();
    sync();
  }

  host.hidden = true;
  return {
    mark: () => set(true),
    clear: () => set(false),
    sync,
    restore,
    /** Hide the state without forgetting it (the field is used for something else). */
    suspend: () => {
      marked = false;
      render();
    },
    isMarked: () => marked,
    /**
     * Text to send, without invisible markers, and whether it is a transcript.
     * @param {string} text
     * @returns {{ text: string, dictated: boolean }}
     */
    read(text) {
      const clean = stripVoiceInsertMarkers(text);
      return { text: clean, dictated: Boolean(clean.trim()) && (marked || clean !== text) };
    },
  };
}
