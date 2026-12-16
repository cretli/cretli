/**
 * Scroll an open chat to one history event (`seq`), e.g. after a content-search hit.
 *
 * Rendered history cards carry `data-history-seq` (streamOrder.stampElementOrderKey). A card can stand for
 * several events (merged deltas, activity trays), so the target is the card with the exact seq or, failing
 * that, the nearest earlier card. When the loaded window starts after the target, the conversation is
 * scrolled to its top: the existing history-top observer (historyWindow.js) then loads the older page, so
 * no own paging logic lives here.
 */

/**
 * Index of the card to reveal for `seq` among card seqs (any order), or -1 when every loaded card is newer
 * than `seq` (older history must be loaded first).
 *
 * @param {number[]} cardSeqs
 * @param {number} seq
 * @returns {number}
 */
export function pickHistorySeqTarget(cardSeqs, seq) {
  let best = -1;
  let bestSeq = -Infinity;
  for (let i = 0; i < cardSeqs.length; i += 1) {
    const value = Number(cardSeqs[i]);
    if (!Number.isFinite(value) || value <= 0 || value > seq) continue;
    if (value > bestSeq) {
      best = i;
      bestSeq = value;
    }
  }
  return best;
}

/** Token of the latest reveal; an older loop stops when it changes. @type {symbol | null} */
let currentReveal = null;

const TARGET_CLASS = 'sdk-rich-seq-target';
const HIGHLIGHT_MS = 2400;

/** @param {number} ms */
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** @param {string} chatId */
function findChatMount(chatId) {
  const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(chatId) : chatId.replace(/"/g, '\\"');
  const pane = document.querySelector(`.chat-tab-pane[data-chat-id="${escaped}"]`);
  if (!(pane instanceof HTMLElement) || pane.offsetParent === null) return null;
  const mount = pane.querySelector('.sdk-rich-chat-mount');
  return mount instanceof HTMLElement && mount.clientHeight > 0 ? mount : null;
}

/** @param {HTMLElement} mount @param {HTMLElement} el */
function isInView(mount, el) {
  const box = mount.getBoundingClientRect();
  const rect = el.getBoundingClientRect();
  return rect.bottom > box.top && rect.top < box.bottom;
}

/**
 * Wait for the chat view of `chatId` and scroll its card for `seq` into view (highlighted briefly).
 * Call it after the chat was opened (sidebar openChatAtSeq awaits the workspace switch and navigation first).
 * Resolves true once the card is shown and stayed in view, false when the history has no such event, when the
 * chat view with rendered history does not appear within `mountTimeoutMs` (fails fast, e.g. another chat is
 * open), or on the overall timeout. A later reveal cancels an earlier one.
 *
 * @param {string} chatId
 * @param {number} seq
 * @param {{ timeoutMs?: number, mountTimeoutMs?: number }} [options]
 * @returns {Promise<boolean>}
 */
export async function revealChatHistorySeq(chatId, seq, options = {}) {
  const id = String(chatId || '');
  const target = Number(seq);
  if (!id || !Number.isSafeInteger(target) || target <= 0 || typeof document === 'undefined') return false;
  const token = Symbol('reveal');
  currentReveal = token;
  const startedAt = Date.now();
  const deadline = startedAt + (options.timeoutMs ?? 15_000);
  const mountDeadline = startedAt + (options.mountTimeoutMs ?? 8_000);
  let stableChecks = 0;
  /** @type {HTMLElement | null} */
  let shown = null;
  while (Date.now() < deadline && currentReveal === token) {
    const mount = findChatMount(id);
    const cards = mount
      ? /** @type {HTMLElement[]} */ ([...mount.querySelectorAll('.sdk-rich-stream [data-history-seq]')])
      : [];
    if (mount && cards.length) {
      const index = pickHistorySeqTarget(cards.map((el) => Number(el.dataset.historySeq)), target);
      const top = /** @type {HTMLElement | null} */ (mount.querySelector('.sdk-rich-history-top'));
      // Nothing older to load: fall back to the oldest card instead of waiting for the timeout.
      const card = index >= 0 ? cards[index] : (top?.hidden || top?.dataset.state === 'start' ? cards[0] : null);
      if (card) {
        if (card !== shown || !isInView(mount, card)) {
          shown?.classList.remove(TARGET_CLASS);
          card.scrollIntoView({ block: 'center' });
          card.classList.add(TARGET_CLASS);
          shown = card;
          stableChecks = 0;
        } else if (++stableChecks >= 3) {
          // The view kept the card in place across a few late renders: done.
          setTimeout(() => card.classList.remove(TARGET_CLASS), HIGHLIGHT_MS);
          return index >= 0;
        }
      } else if (mount.scrollTop > 0) {
        mount.scrollTop = 0;
      }
    } else if (Date.now() > mountDeadline) {
      break;
    }
    await wait(150);
  }
  shown?.classList.remove(TARGET_CLASS);
  return false;
}
