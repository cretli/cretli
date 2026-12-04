/**
 * FLIP (First, Last, Invert, Play) animation for sidebar chat rows.
 *
 * When a chat or settled-subchat group is archived/removed from the live list,
 * Lit's keyed `repeat()` removes the archived row immediately (never delaying
 * or gating rapid consecutive archives). This module captures visible row
 * positions before the update and animates surviving rows smoothly upward into
 * their new slots using Web Animations API (`transform` only, compositor-driven).
 */

export const SIDEBAR_FLIP_DURATION_MS = 220;
export const SIDEBAR_FLIP_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';

const OVERSCAN_TOP_PX = 120;
const OVERSCAN_BOTTOM_PX = 240;
const MIN_DELTA_PX = 1;

const TRACKED_SELECTOR = [
  '.sidebar-chat-item:not(.is-archived)',
  '.sidebar-subchat-group',
  '.sidebar-native-subagents',
  '.sidebar-archive-group',
  '.sidebar-chat-more',
  '.sidebar-workspace-header',
].join(', ');

/** @type {WeakMap<Element, Animation>} */
const activeFlipAnimations = new WeakMap();

/**
 * Respect OS reduced-motion preference.
 *
 * @returns {boolean}
 */
export function isSidebarFlipMotionAllowed() {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true;
  return !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Cancel an active FLIP animation on one element (for example, when a user
 * begins swiping a row that is mid-flight, or before measuring final layout).
 *
 * @param {Element | null | undefined} el
 */
export function cancelSidebarRowFlipAnimation(el) {
  if (!el) return;
  const anim = activeFlipAnimations.get(el);
  if (!anim) return;
  activeFlipAnimations.delete(el);
  try {
    anim.cancel();
  } catch {
    // Already finished or detached.
  }
}

/**
 * Compute a stable identity key for a tracked sidebar element across Lit updates.
 *
 * @param {Element} el
 * @returns {{ key: string, removable: boolean, workspaceKey: string } | null}
 */
function resolveTrackedElementKey(el) {
  const wsEl = el.closest?.('.sidebar-workspace');
  const workspaceKey = wsEl?.getAttribute?.('data-sidebar-key') || '';
  if (el.classList?.contains('sidebar-chat-item')) {
    const id = el.getAttribute?.('data-chat-id') || '';
    if (!id) return null;
    return { key: `chat:${id}`, removable: true, workspaceKey };
  }
  if (el.classList?.contains('sidebar-subchat-group')) {
    const parentId = el.getAttribute?.('data-parent-id') || '';
    const sidebarKey = el.getAttribute?.('data-sidebar-key') || workspaceKey;
    if (!parentId) return null;
    return { key: `subchat:${sidebarKey}:${parentId}`, removable: true, workspaceKey };
  }
  if (el.classList?.contains('sidebar-native-subagents')) {
    const parentId = el.getAttribute?.('data-parent-id') || '';
    if (!parentId) return null;
    return { key: `native:${parentId}`, removable: false, workspaceKey };
  }
  if (el.classList?.contains('sidebar-archive-group')) {
    const sidebarKey = el.getAttribute?.('data-sidebar-key') || workspaceKey;
    if (!sidebarKey) return null;
    return { key: `archive:${sidebarKey}`, removable: false, workspaceKey };
  }
  if (el.classList?.contains('sidebar-chat-more')) {
    const sidebarKey = el.getAttribute?.('data-sidebar-key') || workspaceKey;
    if (!sidebarKey) return null;
    return { key: `more:${sidebarKey}`, removable: false, workspaceKey };
  }
  if (el.classList?.contains('sidebar-workspace-header')) {
    if (!workspaceKey) return null;
    return { key: `ws-header:${workspaceKey}`, removable: false, workspaceKey };
  }
  return null;
}

/**
 * @param {Element} body
 * @returns {Set<string>}
 */
function readCollapsedWorkspaceKeys(body) {
  const collapsed = new Set();
  body.querySelectorAll?.('.sidebar-workspace.is-collapsed')?.forEach((ws) => {
    const key = ws.getAttribute?.('data-sidebar-key') || '';
    if (key) collapsed.add(key);
  });
  return collapsed;
}

/**
 * @typedef {{
 *   bodyRect: { top: number, bottom: number, height: number },
 *   collapsedWorkspaceKeys: Set<string>,
 *   tops: Map<string, number>,
 *   removableEntries: Map<string, string>,
 * }} SidebarFlipSnapshot
 */

/**
 * Capture the visual `top` position of every tracked sidebar row near the
 * viewport before Lit commits an incremental workspace update.
 *
 * @param {Element | null | undefined} body
 * @returns {SidebarFlipSnapshot | null}
 */
export function captureSidebarFlipSnapshot(body) {
  if (!body || typeof body.querySelectorAll !== 'function' || typeof body.getBoundingClientRect !== 'function') {
    return null;
  }
  if (!isSidebarFlipMotionAllowed()) return null;
  const rect = body.getBoundingClientRect();
  if (!rect || rect.height <= 0) return null;

  const minTop = rect.top - OVERSCAN_TOP_PX;
  const maxBottom = rect.bottom + OVERSCAN_BOTTOM_PX;
  const collapsedWorkspaceKeys = readCollapsedWorkspaceKeys(body);
  /** @type {Map<string, number>} */
  const tops = new Map();
  /** @type {Map<string, string>} */
  const removableEntries = new Map();

  const elements = body.querySelectorAll(TRACKED_SELECTOR);
  for (const el of elements) {
    const info = resolveTrackedElementKey(el);
    if (!info) continue;
    const elRect = el.getBoundingClientRect();
    if (!elRect || (elRect.height === 0 && elRect.width === 0)) continue;
    if (elRect.bottom < minTop || elRect.top > maxBottom) continue;
    tops.set(info.key, elRect.top);
    if (info.removable) removableEntries.set(info.key, info.workspaceKey);
  }

  if (!removableEntries.size) return null;
  return {
    bodyRect: { top: rect.top, bottom: rect.bottom, height: rect.height },
    collapsedWorkspaceKeys,
    tops,
    removableEntries,
  };
}

/**
 * Play the FLIP slide animation for surviving sidebar rows after Lit commits
 * a removal. Strictly separates layout reads from animation writes.
 *
 * @param {Element | null | undefined} body
 * @param {SidebarFlipSnapshot | null | undefined} snapshot
 * @returns {number} count of animated elements
 */
export function playSidebarFlipAnimation(body, snapshot) {
  if (!body || !snapshot || typeof body.querySelectorAll !== 'function') return 0;
  if (!isSidebarFlipMotionAllowed()) return 0;

  const currentCollapsed = readCollapsedWorkspaceKeys(body);
  const newlyCollapsed = new Set();
  for (const key of currentCollapsed) {
    if (!snapshot.collapsedWorkspaceKeys.has(key)) newlyCollapsed.add(key);
  }

  /** @type {Array<{ el: Element, key: string }>} */
  const candidates = [];
  const presentKeys = new Set();
  const elements = body.querySelectorAll(TRACKED_SELECTOR);
  for (const el of elements) {
    const info = resolveTrackedElementKey(el);
    if (!info) continue;
    presentKeys.add(info.key);
    if (snapshot.tops.has(info.key)) {
      candidates.push({ el, key: info.key });
    }
  }

  // Only animate when at least one previously visible live chat or settled-subchat
  // group was removed (not when a workspace was merely collapsed).
  let removedLiveCount = 0;
  for (const [key, workspaceKey] of snapshot.removableEntries) {
    if (!presentKeys.has(key) && !newlyCollapsed.has(workspaceKey)) {
      removedLiveCount += 1;
    }
  }
  if (removedLiveCount === 0 || !candidates.length) return 0;

  // Phase 0 (write): clear any in-flight FLIP animation before measuring final
  // layout so rapid consecutive archives retarget cleanly from their current
  // visual top (already captured in `snapshot.tops`) to the true final top.
  for (const { el } of candidates) {
    cancelSidebarRowFlipAnimation(el);
  }

  // Phase 1 (read): single batched layout read.
  const bodyRect = body.getBoundingClientRect();
  if (!bodyRect || bodyRect.height <= 0) return 0;
  const maxAllowedDelta = Math.max(bodyRect.height * 1.5, 600);
  const visTop = bodyRect.top - 80;
  const visBottom = bodyRect.bottom + 80;

  /** @type {Array<{ el: Element, deltaY: number }>} */
  const toAnimate = [];
  for (const { el, key } of candidates) {
    const prevTop = snapshot.tops.get(key);
    if (typeof prevTop !== 'number') continue;
    const nextRect = el.getBoundingClientRect();
    if (!nextRect || (nextRect.height === 0 && nextRect.width === 0)) continue;
    const inViewport = (nextRect.bottom >= visTop && nextRect.top <= visBottom)
      || (prevTop >= visTop && prevTop <= visBottom);
    if (!inViewport) continue;
    const deltaY = prevTop - nextRect.top;
    if (Math.abs(deltaY) < MIN_DELTA_PX || Math.abs(deltaY) > maxAllowedDelta) continue;
    toAnimate.push({ el, deltaY });
  }

  // Phase 2 (write): start compositor-only WAAPI transforms.
  let animated = 0;
  for (const { el, deltaY } of toAnimate) {
    if (typeof el.animate !== 'function') continue;
    const anim = el.animate(
      [
        { transform: `translateY(${deltaY.toFixed(1)}px)` },
        { transform: 'translateY(0)' },
      ],
      {
        duration: SIDEBAR_FLIP_DURATION_MS,
        easing: SIDEBAR_FLIP_EASING,
      },
    );
    activeFlipAnimations.set(el, anim);
    const cleanup = () => {
      if (activeFlipAnimations.get(el) === anim) activeFlipAnimations.delete(el);
    };
    anim.onfinish = cleanup;
    anim.oncancel = cleanup;
    animated += 1;
  }

  return animated;
}
