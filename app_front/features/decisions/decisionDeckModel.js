/**
 * Pure model helpers for the Tinder-style swipe deck view (`cr-decision-deck.js`).
 * Kept DOM-free so card classification, context parsing, media extraction and swipe physics
 * can be unit-tested directly under Node.
 */
import { sortDecisions } from './decisionLogic.js';
import { publishSidebarPref } from '../sidebar/sidebarPrefsSync.js';

export const DECISION_VIEW_MODE_KEY = 'cretli-decisions-view-mode';

/**
 * Shared section headings written by `lib/decisions/decision-context.js`: the current English set first,
 * then the Polish markers of cards stored before it. The UI shows translated labels by key either way.
 */
const CONTEXT_HEADING_SETS = [
  [
    { key: 'what', heading: '## What it is' },
    { key: 'done', heading: '## What was done' },
    { key: 'remaining', heading: '## What remains' },
    { key: 'risk', heading: '## Risk' },
  ],
  [
    { key: 'what', heading: '## Co to jest' },
    { key: 'done', heading: '## Co zrobione' },
    { key: 'remaining', heading: '## Co zostało' },
    { key: 'risk', heading: '## Ryzyko' },
  ],
];

const REJECT_ID_RE = /reject|deny|decline|no|dismiss|cancel|withdraw/i;

/**
 * Parses a card summary into structured context sections when it follows the shared
 * four-heading format, or falls back to plain text.
 *
 * @param {string} summary
 * @returns {{ structured: true, sections: Array<{ key: string, text: string }> } | { structured: false, text: string }}
 */
export function parseDeckSummary(summary) {
  const source = String(summary ?? '').trim();
  if (!source) return { structured: false, text: '' };
  for (const headings of CONTEXT_HEADING_SETS) {
    const positions = headings.map((entry) => source.indexOf(entry.heading));
    if (positions.some((pos) => pos < 0) || positions.some((pos, index) => index > 0 && pos < positions[index - 1])) continue;
    const sections = headings.map((entry, index) => {
      const start = positions[index] + entry.heading.length;
      const end = index + 1 < positions.length ? positions[index + 1] : undefined;
      const text = source.slice(start, end).trim();
      return { key: entry.key, text };
    }).filter((entry) => entry.text && entry.text !== '—');
    return sections.length ? { structured: true, sections } : { structured: false, text: source };
  }
  return { structured: false, text: source };
}

/**
 * Checks whether a plain summary merely repeats the card title (optionally without a leading
 * "Approve plan: " / "Confirm integration: " prefix).
 *
 * @param {string} title
 * @param {string} summary
 */
export function isDuplicateSummary(title, summary) {
  const norm = (value) => String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  const s = norm(summary);
  if (!s) return true;
  const t = norm(title);
  if (!t) return false;
  if (s === t) return true;
  const stripped = t.replace(/^(approve plan|confirm integration|review|triage)\s*:\s*/i, '');
  return Boolean(stripped) && s === stripped;
}

/**
 * Extracts a concise context fallback from non-image evidence when `summary` is empty or duplicates the title.
 *
 * @param {Record<string, any>} card
 * @returns {string}
 */
export function extractDeckContextFallback(card) {
  for (const item of Array.isArray(card?.evidence) ? card.evidence : []) {
    if (!item || typeof item !== 'object') continue;
    if (item.kind === 'screenshot' || item.type === 'screenshot' || item.type === 'image') continue;
    const text = String(item.note || item.summary || '').trim();
    if (text) return text.length > 360 ? `${text.slice(0, 359)}…` : text;
  }
  return '';
}

/**
 * Summary sections for the list card: the shared four-heading context (translated labels by key) or,
 * for a free-form summary, any markdown `#`..`####` headings an agent wrote (label kept as written).
 * A summary without headings comes back as one untitled section.
 *
 * @param {string} summary
 * @returns {Array<{ key?: string, title?: string, text: string }>}
 */
export function summarySections(summary) {
  const parsed = parseDeckSummary(summary);
  if (parsed.structured) return parsed.sections;
  const source = parsed.text;
  if (!source) return [];
  const sections = [];
  /** @type {{ title?: string, lines: string[] }} */
  let current = { lines: [] };
  for (const line of source.split(/\r?\n/)) {
    const heading = /^\s{0,3}#{1,4}\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      if (current.title || current.lines.join('').trim()) sections.push(current);
      current = { title: heading[1], lines: [] };
    } else current.lines.push(line);
  }
  if (current.title || current.lines.join('').trim()) sections.push(current);
  return sections.map((entry) => ({ ...(entry.title ? { title: entry.title } : {}), text: entry.lines.join('\n').trim() }))
    .filter((entry) => entry.text || entry.title);
}

/**
 * Same-origin http(s) URL check for evidence media (matches `decisionEvidence.js`).
 *
 * @param {unknown} value
 * @param {string} [origin]
 * @returns {string}
 */
export function safeMediaUrl(value, origin = typeof location !== 'undefined' ? location.origin : '') {
  const raw = String(value ?? '').trim();
  if (!raw || !origin) return '';
  try {
    const url = new URL(raw, origin);
    return url.origin === origin && /^https?:$/.test(url.protocol) ? url.href : '';
  } catch {
    return '';
  }
}

/**
 * Splits a card's evidence into visual screenshots/images (for the hero media carousel)
 * and remaining non-image evidence entries.
 *
 * @param {Array<any>} evidence
 * @param {string} [origin]
 * @returns {{ images: Array<{ url: string, label: string, caption: string }>, rest: Array<any> }}
 */
export function extractDeckMedia(evidence, origin = typeof location !== 'undefined' ? location.origin : '') {
  const images = [];
  const rest = [];
  for (const item of Array.isArray(evidence) ? evidence : []) {
    if (item && typeof item === 'object') {
      const url = safeMediaUrl(item.screenshotUrl || item.imageUrl || item.screenshot || item.url || '', origin);
      const isImage = Boolean(url) && (
        /screenshot|image/i.test(String(item.type || item.kind || ''))
        || Boolean(item.screenshotUrl || item.imageUrl || item.screenshot)
      );
      if (isImage) {
        images.push({
          url,
          label: String(item.label || item.kind || item.type || '').trim(),
          caption: String(item.note || item.summary || '').trim(),
          optionId: String(item.optionId || item.option_id || '').trim(),
        });
        continue;
      }
    }
    rest.push(item);
  }
  return { images, rest };
}

/**
 * Classifies a card's options for the swipe deck:
 * - Exactly 2 options → binary swipe mode (right = recommended / positive, left = alternative / reject).
 * - Otherwise (3+ options or 1 option) → explicit option list mode (recommended first).
 *
 * @param {Record<string, any> | null | undefined} card
 */
export function classifyDeckOptions(card) {
  const options = Array.isArray(card?.options) ? card.options.filter(Boolean) : [];
  const recommendedOption = options.find((opt) => opt.id === card?.recommended) || null;
  // A multiple-choice card is always a list: a yes/no swipe would pick exactly one option.
  if (options.length === 2 && card?.multiple !== true && !['project_todo_start', 'chat_send', 'settings_change'].includes(card?.kind)) {
    let rightOption = recommendedOption;
    if (!rightOption) {
      rightOption = options.find((opt) => !REJECT_ID_RE.test(String(opt.id || ''))) || options[0];
    }
    const leftOption = options.find((opt) => opt.id !== rightOption.id) || options[1];
    return {
      mode: 'binary',
      rightOption,
      leftOption,
      recommendedOption: rightOption,
      allOptions: [rightOption, leftOption],
    };
  }
  const ordered = recommendedOption
    ? [recommendedOption, ...options.filter((opt) => opt.id !== recommendedOption.id)]
    : options;
  return {
    mode: 'list',
    rightOption: null,
    leftOption: null,
    recommendedOption,
    allOptions: ordered,
  };
}

/**
 * Orders pending cards for the deck: standard priority sort, with skipped card IDs moved
 * to the back in the order they were skipped. The card the human is reading (`pinnedId`) stays
 * on top while it is still pending, so a newer or higher-priority card arriving in a refresh
 * never replaces it mid-read; it is next in line instead.
 *
 * @param {Array<Record<string, any>>} cards
 * @param {Array<string>} [skippedIds]
 * @param {number} [now]
 * @param {'priority' | 'newest' | 'oldest'} [sortMode]
 * @param {string} [pinnedId]
 */
export function orderDeckCards(cards, skippedIds = [], now = Date.now(), sortMode = 'priority', pinnedId = '') {
  const ordered = orderUnpinned(cards, skippedIds, now, sortMode);
  const index = pinnedId ? ordered.findIndex((card) => card.id === pinnedId) : -1;
  if (index <= 0) return ordered;
  return [ordered[index], ...ordered.slice(0, index), ...ordered.slice(index + 1)];
}

/**
 * @param {Array<Record<string, any>>} cards
 * @param {Array<string>} skippedIds
 * @param {number} now
 * @param {'priority' | 'newest' | 'oldest'} sortMode
 */
function orderUnpinned(cards, skippedIds, now, sortMode) {
  const pending = sortDecisions((Array.isArray(cards) ? cards : []).filter((card) => card?.status === 'pending'), now, sortMode);
  if (!skippedIds.length) return pending;
  const skipOrder = new Map();
  skippedIds.forEach((id, index) => skipOrder.set(id, index));
  const active = [];
  const skipped = [];
  for (const card of pending) {
    if (skipOrder.has(card.id)) skipped.push(card);
    else active.push(card);
  }
  skipped.sort((a, b) => skipOrder.get(a.id) - skipOrder.get(b.id));
  return [...active, ...skipped];
}

/**
 * Decides whether a pointer drag commits a left or right swipe on release.
 *
 * @param {{ dx: number, dy: number, velocityX?: number, threshold?: number }} input
 * @returns {'right' | 'left' | null}
 */
export function resolveSwipeCommit({ dx, dy, velocityX = 0, threshold = 90 }) {
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);
  if (absX <= absY * 0.8) return null;
  if (absX >= threshold || (absX >= 45 && Math.abs(velocityX) >= 0.45 && Math.sign(dx) === Math.sign(velocityX))) {
    return dx > 0 ? 'right' : 'left';
  }
  return null;
}

/**
 * Computes real-time transform values for the dragged top card and the peeking card underneath.
 *
 * @param {number} dx
 * @param {number} [threshold]
 */
export function computeDragTransform(dx, threshold = 90) {
  const clampedRatio = Math.max(-1, Math.min(1, dx / threshold));
  const progress = Math.abs(clampedRatio);
  return {
    translateX: dx,
    rotateDeg: Math.max(-14, Math.min(14, dx * 0.045)),
    rightOpacity: clampedRatio > 0.12 ? Math.min(1, (clampedRatio - 0.12) / 0.88) : 0,
    leftOpacity: clampedRatio < -0.12 ? Math.min(1, (-clampedRatio - 0.12) / 0.88) : 0,
    nextScale: 0.96 + progress * 0.04,
    nextTranslateY: 10 - progress * 10,
  };
}

/**
 * Reads the persisted Decisions view mode ('list' | 'deck'), falling back safely to 'list'.
 *
 * @param {{ getItem?: (key: string) => string | null } | null} [storage]
 * @returns {'list' | 'deck'}
 */
export function readDecisionViewMode(storage = typeof localStorage !== 'undefined' ? localStorage : null) {
  try {
    return storage?.getItem?.(DECISION_VIEW_MODE_KEY) === 'deck' ? 'deck' : 'list';
  } catch {
    return 'list';
  }
}

/**
 * Persists the Decisions view mode ('list' | 'deck').
 *
 * @param {'list' | 'deck'} mode
 * @param {{ setItem?: (key: string, value: string) => void } | null} [storage]
 */
export function saveDecisionViewMode(mode, storage = typeof localStorage !== 'undefined' ? localStorage : null) {
  try {
    storage?.setItem?.(DECISION_VIEW_MODE_KEY, mode === 'deck' ? 'deck' : 'list');
  } catch { /* Private browsing may disable storage. */ }
  // Only the real browser storage is synced; tests pass their own stub.
  if (typeof localStorage !== 'undefined' && storage === localStorage) publishSidebarPref('decisionsViewMode');
}
