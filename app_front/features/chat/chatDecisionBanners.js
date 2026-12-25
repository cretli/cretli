/**
 * Pending decision cards of one chat, pinned under the task banner; one row per card.
 * A row shows only once its inline card has been scrolled past (or when the transcript
 * holds no card for it), so rows pile up as the reader moves below more decisions.
 */

/** A card counts as seen while at least this much of it is still below the banners. */
const SEEN_MARGIN_PX = 48;

/**
 * Ids of the decisions whose inline card is still in view or further down. `unknown` is set
 * while a widget there is still loading, because it may be one of the pending cards.
 */
function decisionsNotPassed(container, stackBottom) {
  const ids = new Set();
  let unknown = false;
  for (const host of container.querySelectorAll('cr-chat-widget')) {
    const rect = host.getBoundingClientRect();
    // A collapsed or hidden card has no box and cannot be seen.
    if (!rect.height || rect.bottom <= stackBottom + SEEN_MARGIN_PX) continue;
    const card = host.shadowRoot?.querySelector('cr-decision-widget');
    if (card) ids.add(card.getAttribute('decision-id'));
    else if (!host.item && !host.error) unknown = true;
  }
  return { ids, unknown };
}

export function createChatDecisionBanners(chat, { t, getDecisions, subscribe, onOpen, onVisible = null }) {
  const root = document.createElement('div');
  root.className = 'chat-decision-banners';
  root.hidden = true;
  let warmedId = '';
  let container = null;
  let frame = 0;
  let resizeObserver = null;

  function row({ id, title }) {
    const banner = document.createElement('div');
    banner.className = 'chat-pinned-banner chat-decision-banner';
    banner.dataset.decisionId = id;
    const icon = document.createElement('span');
    icon.className = 'mdi mdi-help-circle-outline';
    icon.setAttribute('aria-hidden', 'true');
    const label = document.createElement('span');
    label.className = 'chat-pinned-banner-title';
    label.textContent = `${t('sendBar.decisionBannerLabel')} · ${title || id.slice(0, 8)}`;
    label.title = title || id;
    const open = document.createElement('cr-bar-button');
    open.textContent = t('sendBar.decisionBannerOpen');
    if (onVisible) {
      open.addEventListener('pointerenter', () => onVisible(id));
      open.addEventListener('focusin', () => onVisible(id));
    }
    open.addEventListener('click', () => onOpen(id));
    banner.append(icon, label, open);
    return banner;
  }

  function place() {
    const rows = /** @type {HTMLElement[]} */ ([...root.children]);
    if (!rows.length) { root.hidden = true; return; }
    // The list hangs below the sticky stack without taking height, so this never moves the content.
    const stack = root.closest('.chat-pinned-stack');
    const onScreen = container && stack?.getClientRects().length;
    const { ids, unknown } = onScreen
      ? decisionsNotPassed(container, stack.getBoundingClientRect().bottom)
      : { ids: new Set(), unknown: false };
    for (const banner of rows) banner.hidden = unknown || ids.has(banner.dataset.decisionId);
    root.hidden = rows.every((banner) => banner.hidden);
    const first = onScreen && rows.find((banner) => !banner.hidden);
    const id = first?.dataset?.decisionId || '';
    if (id && id !== warmedId) onVisible?.(id);
    warmedId = id;
  }

  function schedulePlace() {
    if (frame) return;
    frame = requestAnimationFrame(() => { frame = 0; place(); });
  }

  function sync() {
    root.replaceChildren(...getDecisions(chat.id).map(row));
    place();
  }

  /** Follow the transcript once the stack is mounted in its scroll container. */
  function watch(scroller) {
    container = scroller;
    scroller.addEventListener('scroll', schedulePlace, { passive: true });
    // Cards load and grow after mount without any scroll event.
    const notices = root.parentElement;
    const stack = notices?.parentElement;
    resizeObserver = new ResizeObserver(() => {
      // The overlay is out of flow. Reserve its actual height for sticky action headers.
      if (stack && notices) {
        const height = stack.offsetHeight + notices.offsetHeight;
        scroller.style.setProperty('--cr-notices-bottom', `calc(${height}px + var(--cr-space-1))`);
      }
      schedulePlace();
    });
    if (notices) resizeObserver.observe(notices);
    resizeObserver.observe(scroller);
    for (const child of scroller.children) resizeObserver.observe(child);
    window.addEventListener('cr-chat-widget-loaded', schedulePlace);
    schedulePlace();
  }

  // The dictionary may arrive after the pane, so labels are repainted on language change.
  window.addEventListener('cr-lang-changed', sync);
  const unsubscribe = subscribe(sync);
  sync();

  /** Called with the pane teardown; the subscriptions would otherwise keep the transcript alive. */
  function destroy() {
    unsubscribe();
    resizeObserver?.disconnect();
    container?.removeEventListener('scroll', schedulePlace);
    window.removeEventListener('cr-lang-changed', sync);
    window.removeEventListener('cr-chat-widget-loaded', schedulePlace);
    if (frame) cancelAnimationFrame(frame);
    container = null;
  }

  return { root, sync, watch, destroy };
}
