/**
 * User-visible toast and notice banner (missing deep-linked resources,
 * auto-save confirmations, undoable actions, PWA notices).
 */

import { html, render, nothing } from 'lit';
import { t } from '../../i18n/index.js';

const BANNER_ID = 'cr-navigation-resource-notice';
const EXIT_ANIMATION_MS = 180;
const MIN_LOADING_MS = 280;
const WIDTH_MORPH_MS = 280;

const CHECK_SVG = html`<svg class="cr-toast-check-svg" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M4.5 10.5L8.2 14.2L15.5 6.8" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const SPINNER_SVG = html`<svg class="cr-toast-spinner-svg" viewBox="0 0 20 20" fill="none" aria-hidden="true"><circle cx="10" cy="10" r="7" stroke="currentColor" stroke-width="2" stroke-opacity="0.22"/><path d="M17 10a7 7 0 0 0-7-7" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>`;

const TONE_ICONS = {
  success: 'svg-check',
  error: 'mdi-alert-circle-outline',
  warn: 'mdi-alert-outline',
  info: 'mdi-information-outline',
  loading: 'svg-spinner',
};

/** @type {ReturnType<typeof setTimeout> | 0} */
let hideTimer = 0;
/** @type {ReturnType<typeof setTimeout> | 0} */
let removeTimer = 0;
/** @type {ReturnType<typeof setTimeout> | 0} */
let morphDelayTimer = 0;
/** @type {ReturnType<typeof setTimeout> | 0} */
let widthUnlockTimer = 0;
let remainingMs = 0;
let timerStartedAt = 0;
let activeDurationMs = 0;
let loadingShownAt = 0;

function clearTimers() {
  if (hideTimer) {
    clearTimeout(hideTimer);
    hideTimer = 0;
  }
  if (removeTimer) {
    clearTimeout(removeTimer);
    removeTimer = 0;
  }
  if (morphDelayTimer) {
    clearTimeout(morphDelayTimer);
    morphDelayTimer = 0;
  }
  if (widthUnlockTimer) {
    clearTimeout(widthUnlockTimer);
    widthUnlockTimer = 0;
  }
}

/**
 * @param {HTMLElement} banner
 * @param {boolean} [immediate]
 * @param {{ x: number, y: number } | null} [fling] swipe exit offset in px
 */
function dismissBanner(banner, immediate = false, fling = null) {
  clearTimers();
  activeDurationMs = 0;
  loadingShownAt = 0;
  if (!banner || !banner.isConnected) return;
  if (immediate || banner.classList.contains('is-leaving')) {
    banner.remove();
    return;
  }
  if (fling) {
    banner.style.setProperty('--cr-toast-drag-x', `${fling.x}px`);
    banner.style.setProperty('--cr-toast-drag-y', `${fling.y}px`);
    banner.classList.add('is-swiped');
  }
  banner.classList.remove('is-dragging');
  banner.classList.add('is-leaving');
  removeTimer = setTimeout(() => {
    banner.remove();
    removeTimer = 0;
  }, EXIT_ANIMATION_MS);
}

function startBannerTimer(banner, ms) {
  if (ms <= 0) return;
  remainingMs = ms;
  timerStartedAt = Date.now();
  hideTimer = setTimeout(() => {
    hideTimer = 0;
    dismissBanner(banner);
  }, ms);
}

/** The icon slot is only ever written here, so Lit owns its children. */
function renderToneIcon(iconWrap, iconSpec) {
  if (!iconWrap) return;
  if (!iconSpec) {
    iconWrap.hidden = true;
    render(nothing, iconWrap);
    return;
  }
  iconWrap.hidden = false;
  if (iconSpec === 'svg-check') {
    render(CHECK_SVG, iconWrap);
  } else if (iconSpec === 'svg-spinner') {
    render(SPINNER_SVG, iconWrap);
  } else {
    render(html`<span class="mdi ${iconSpec}"></span>`, iconWrap);
  }
}

const SWIPE_START_PX = 8;
const SWIPE_DISMISS_PX = 72;
const SWIPE_DISMISS_RATIO = 0.35;
const SWIPE_FLING_VELOCITY = 0.45; // px per ms

function resetDragOffset(banner) {
  banner.style.removeProperty('--cr-toast-drag-x');
  banner.style.removeProperty('--cr-toast-drag-y');
  banner.style.removeProperty('--cr-toast-drag-opacity');
}

/**
 * Let the toast follow a finger (or mouse) sideways or downwards and dismiss
 * it when released far or fast enough; otherwise it springs back.
 *
 * @param {HTMLElement} banner
 * @param {() => void} pauseTimer
 * @param {() => void} resumeTimer
 */
function attachSwipeToDismiss(banner, pauseTimer, resumeTimer) {
  let pointerId = -1;
  let startX = 0;
  let startY = 0;
  /** @type {'' | 'x' | 'y'} */
  let axis = '';
  let lastX = 0;
  let lastY = 0;
  let lastT = 0;
  let velocity = 0;
  let suppressClick = false;

  const offsetFor = (e) => {
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;
    // Vertical drags only travel downwards (off screen); upwards resists.
    return axis === 'x' ? { x: dx, y: 0 } : { x: 0, y: dy > 0 ? dy : dy * 0.2 };
  };

  banner.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (banner.classList.contains('is-leaving')) return;
    pointerId = e.pointerId;
    startX = lastX = e.clientX;
    startY = lastY = e.clientY;
    lastT = e.timeStamp;
    velocity = 0;
    axis = '';
  });

  banner.addEventListener('pointermove', (e) => {
    if (e.pointerId !== pointerId) return;
    if (!axis) {
      const ax = Math.abs(e.clientX - startX);
      const ay = Math.abs(e.clientY - startY);
      if (Math.max(ax, ay) < SWIPE_START_PX) return;
      axis = ax >= ay ? 'x' : 'y';
      try { banner.setPointerCapture(pointerId); } catch { /* pointer already gone */ }
      banner.classList.add('is-dragging');
      pauseTimer();
    }
    const dt = Math.max(1, e.timeStamp - lastT);
    const delta = axis === 'x' ? e.clientX - lastX : e.clientY - lastY;
    velocity = delta / dt;
    lastX = e.clientX;
    lastY = e.clientY;
    lastT = e.timeStamp;
    const { x, y } = offsetFor(e);
    const width = banner.offsetWidth || 1;
    const progress = axis === 'x' ? Math.abs(x) / width : Math.max(0, y) / (banner.offsetHeight * 2 || 1);
    banner.style.setProperty('--cr-toast-drag-x', `${x}px`);
    banner.style.setProperty('--cr-toast-drag-y', `${y}px`);
    banner.style.setProperty('--cr-toast-drag-opacity', String(Math.max(0.25, 1 - progress)));
  });

  const finish = (e, cancelled) => {
    if (e.pointerId !== pointerId) return;
    pointerId = -1;
    if (!axis) return;
    suppressClick = true;
    const { x, y } = offsetFor(e);
    const width = banner.offsetWidth || 1;
    let dismiss = false;
    if (!cancelled) {
      if (axis === 'x') {
        dismiss = Math.abs(x) > Math.min(SWIPE_DISMISS_PX, width * SWIPE_DISMISS_RATIO)
          || (Math.abs(velocity) > SWIPE_FLING_VELOCITY && Math.sign(velocity) === Math.sign(x));
      } else {
        dismiss = y > SWIPE_DISMISS_PX * 0.5 || (velocity > SWIPE_FLING_VELOCITY && y > 0);
      }
    }
    axis = '';
    setTimeout(() => { suppressClick = false; }, 400);
    if (dismiss) {
      const fling = x !== 0
        ? { x: Math.sign(x) * (window.innerWidth || width * 2), y: 0 }
        : { x: 0, y: banner.offsetHeight + 48 };
      dismissBanner(banner, false, fling);
      return;
    }
    banner.classList.remove('is-dragging');
    resetDragOffset(banner);
    if (e.pointerType !== 'mouse' || !banner.matches(':hover')) resumeTimer();
  };

  banner.addEventListener('pointerup', (e) => finish(e, false));
  banner.addEventListener('pointercancel', (e) => finish(e, true));

  // A drag that ends over the action or close button must not trigger it.
  banner.addEventListener('click', (e) => {
    if (!suppressClick) return;
    suppressClick = false;
    e.stopPropagation();
    e.preventDefault();
  }, true);
  banner.addEventListener('pointerdown', () => { suppressClick = false; }, true);
}

function createBannerShell() {
  const banner = document.createElement('div');
  banner.id = BANNER_ID;
  banner.className = 'cr-pwa-update-banner';
  // Built with DOM calls (not a Lit render) because the progress bar is later
  // appended and removed directly on the banner.
  const icon = document.createElement('span');
  icon.className = 'cr-pwa-update-banner__icon';
  icon.setAttribute('aria-hidden', 'true');
  icon.hidden = true;
  const text = document.createElement('span');
  text.className = 'cr-pwa-update-banner__text';
  const action = document.createElement('button');
  action.type = 'button';
  action.className = 'cr-pwa-update-banner__action';
  action.hidden = true;
  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.className = 'cr-pwa-update-banner__dismiss';
  dismiss.setAttribute('aria-label', t('common.close'));
  const closeIcon = document.createElement('span');
  closeIcon.className = 'mdi mdi-close';
  closeIcon.setAttribute('aria-hidden', 'true');
  dismiss.appendChild(closeIcon);
  banner.append(icon, text, action, dismiss);

  banner.querySelector('.cr-pwa-update-banner__dismiss')?.addEventListener('click', () => {
    dismissBanner(banner);
  });

  // Pause auto-dismiss while the user hovers or focuses the toast.
  const pauseTimer = () => {
    if (!hideTimer) return;
    clearTimeout(hideTimer);
    hideTimer = 0;
    remainingMs = Math.max(400, remainingMs - (Date.now() - timerStartedAt));
    banner.classList.add('is-paused');
  };
  const resumeTimer = () => {
    if (!activeDurationMs || hideTimer || !banner.isConnected || banner.classList.contains('is-leaving')) return;
    banner.classList.remove('is-paused');
    startBannerTimer(banner, remainingMs);
  };

  banner.addEventListener('pointerenter', pauseTimer);
  banner.addEventListener('pointerleave', resumeTimer);
  banner.addEventListener('focusin', pauseTimer);
  banner.addEventListener('focusout', resumeTimer);

  attachSwipeToDismiss(banner, pauseTimer, resumeTimer);

  return banner;
}

function applyToastContent(options) {
  const text = typeof options?.message === 'string' ? options.message.trim() : '';
  if (!text) return;

  clearTimers();
  const existing = document.getElementById(BANNER_ID);
  const isMorph = Boolean(existing && existing.isConnected && !existing.classList.contains('is-leaving'));
  if (existing && !isMorph) existing.remove();

  const tone = typeof options?.tone === 'string' && options.tone in TONE_ICONS
    ? options.tone
    : '';
  const iconSpec = tone ? TONE_ICONS[tone] : '';
  const actionLabel = typeof options?.actionLabel === 'string' ? options.actionLabel.trim() : '';
  const onAction = typeof options?.onAction === 'function' ? options.onAction : null;
  const durationMs = Number(options?.durationMs) > 0 ? Number(options.durationMs) : 0;
  activeDurationMs = durationMs;
  loadingShownAt = tone === 'loading' ? Date.now() : 0;

  const banner = isMorph ? existing : createBannerShell();
  const prevTone = banner.dataset.tone || '';
  const textEl = /** @type {HTMLElement | null} */ (banner.querySelector('.cr-pwa-update-banner__text'));
  const prevText = textEl?.textContent || '';

  // Snapshot current width before mutating DOM so the pill expands/contracts smoothly.
  const prevWidth = isMorph ? banner.getBoundingClientRect().width : 0;
  if (isMorph && prevWidth > 0) {
    banner.style.transition = 'none';
    banner.style.width = '';
  }

  banner.classList.remove('is-leaving', 'is-paused', 'is-morphing-width', 'is-dragging', 'is-swiped');
  resetDragOffset(banner);
  banner.setAttribute('role', tone === 'error' ? 'alert' : 'status');
  banner.setAttribute('aria-live', tone === 'error' ? 'assertive' : 'polite');
  if (tone) banner.dataset.tone = tone;
  else delete banner.dataset.tone;

  const iconWrap = /** @type {HTMLElement | null} */ (banner.querySelector('.cr-pwa-update-banner__icon'));
  if (iconWrap) {
    if (!isMorph || prevTone !== tone) {
      renderToneIcon(iconWrap, iconSpec);
      if (isMorph && iconSpec) {
        iconWrap.classList.remove('is-popping');
        void iconWrap.offsetWidth;
        iconWrap.classList.add('is-popping');
      }
    }
  }

  if (textEl) {
    textEl.textContent = text;
    if (isMorph && prevText !== text) {
      textEl.classList.remove('is-swapping');
      void textEl.offsetWidth;
      textEl.classList.add('is-swapping');
    }
  }

  const actionEl = /** @type {HTMLButtonElement | null} */ (banner.querySelector('.cr-pwa-update-banner__action'));
  if (actionEl) {
    if (actionLabel && onAction) {
      actionEl.hidden = false;
      actionEl.textContent = actionLabel;
      actionEl.onclick = () => {
        dismissBanner(banner, true);
        onAction();
      };
    } else {
      actionEl.hidden = true;
      actionEl.textContent = '';
      actionEl.onclick = null;
    }
  }

  // Recreate the progress bar only when auto-dismiss is active so the CSS
  // countdown cleanly starts from 100% after morphing from a loading state.
  banner.querySelector('.cr-pwa-update-banner__progress')?.remove();
  if (durationMs > 0) {
    banner.style.setProperty('--cr-toast-duration', `${durationMs}ms`);
    const progress = document.createElement('span');
    progress.className = 'cr-pwa-update-banner__progress';
    progress.setAttribute('aria-hidden', 'true');
    banner.appendChild(progress);
  } else {
    banner.style.removeProperty('--cr-toast-duration');
  }

  if (!isMorph) {
    document.body.appendChild(banner);
  } else if (prevWidth > 0) {
    const nextWidth = banner.getBoundingClientRect().width;
    if (Math.abs(nextWidth - prevWidth) > 2) {
      banner.classList.add('is-morphing-width');
      banner.style.width = `${prevWidth}px`;
      void banner.offsetWidth;
      banner.style.transition = '';
      banner.style.width = `${nextWidth}px`;
      widthUnlockTimer = setTimeout(() => {
        banner.style.width = '';
        banner.classList.remove('is-morphing-width');
        widthUnlockTimer = 0;
      }, WIDTH_MORPH_MS + 30);
    } else {
      banner.style.transition = '';
    }
  }

  if (durationMs > 0) startBannerTimer(banner, durationMs);
}

/**
 * Show or morph a single floating toast banner in place.
 *
 * @param {{
 *   message: string,
 *   tone?: 'success' | 'error' | 'warn' | 'info' | 'loading' | '',
 *   actionLabel?: string,
 *   onAction?: () => void,
 *   durationMs?: number,
 * }} options
 */
export function showToast(options) {
  if (typeof document === 'undefined') return;
  const text = typeof options?.message === 'string' ? options.message.trim() : '';
  if (!text) return;

  const tone = typeof options?.tone === 'string' ? options.tone : '';
  const existing = document.getElementById(BANNER_ID);
  const isCurrentlyLoading = Boolean(
    existing
    && existing.isConnected
    && !existing.classList.contains('is-leaving')
    && existing.dataset.tone === 'loading'
    && loadingShownAt > 0,
  );

  // Hold the loading spinner briefly so fast saves morph smoothly instead of flashing.
  if (isCurrentlyLoading && tone && tone !== 'loading') {
    const elapsed = Date.now() - loadingShownAt;
    const waitMs = MIN_LOADING_MS - elapsed;
    if (waitMs > 16) {
      if (morphDelayTimer) clearTimeout(morphDelayTimer);
      morphDelayTimer = setTimeout(() => {
        morphDelayTimer = 0;
        applyToastContent(options);
      }, waitMs);
      return;
    }
  }

  applyToastContent(options);
}

/**
 * @param {string} messageKey i18n key under navigation.*
 * @param {string} [detail] optional diagnostic suffix (not shown when empty)
 */
export function showNavigationResourceNotice(messageKey, detail) {
  if (typeof document === 'undefined') return;
  const key = typeof messageKey === 'string' ? messageKey.trim() : '';
  if (!key) return;
  let message = '';
  try {
    message = t(key);
  } catch {
    message = key;
  }
  const suffix = typeof detail === 'string' ? detail.trim() : '';
  showToast({
    message: suffix ? `${message} (${suffix})` : message,
    tone: 'warn',
    durationMs: 8000,
  });
}

/**
 * Listen for lightweight toasts (e.g. auto-save, undo, PWA installed).
 */
export function initNavigationResourceNoticeListener() {
  if (typeof window === 'undefined') return;
  window.addEventListener('cretli:toast', (/** @type {CustomEvent} */ event) => {
    const detail = event?.detail;
    if (!detail || typeof detail.message !== 'string' || !detail.message.trim()) return;
    showToast({
      message: detail.message,
      tone: detail.tone,
      actionLabel: detail.actionLabel,
      onAction: detail.onAction,
      durationMs: detail.durationMs,
    });
  });
}
