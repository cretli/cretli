/**
 * On a phone the header keeps only the chat title, connection dot and "+": the server resources,
 * notifications and decisions buttons move to the drawer footer. The elements themselves move, so
 * their listeners, badges and ids stay the same.
 */

/** Same breakpoint as the mobile rules of the header title (`_sidebar.scss`). */
const COMPACT_QUERY = '(max-width: 768px)';

/** From this level new builds wait for memory, which has to be visible without opening the drawer. */
const RESOURCES_WARNING_LEVEL = 2;

let compact = false;

/**
 * @param {HTMLElement} button
 * @param {Element} parent
 * @param {{ first?: boolean }} [options]
 */
function move(button, parent, { first = false } = {}) {
  // Re-inserting a node drops its focus, so leave it alone when it is already in place.
  if (button.parentElement === parent) return;
  const inDrawer = Boolean(parent.closest('#sidebar-footer'));
  button.classList.toggle('sidebar-footer-btn', inDrawer);
  button.classList.toggle('header-settings-btn', !inDrawer);
  if (first) parent.prepend(button);
  else parent.append(button);
}

/** Put the buttons where the current viewport and resource level want them. */
export function placeHeaderActions() {
  const header = document.querySelector('.header-right');
  const drawer = document.getElementById('sidebar-footer-status');
  const buttons = ['header-notifications-btn', 'header-decisions-btn', 'header-resources-btn'].map((id) => document.getElementById(id));
  const [notifications, decisions, resources] = buttons;
  if (!header || !drawer || !notifications || !decisions || !resources) return;
  if (compact) {
    move(notifications, drawer);
    move(decisions, drawer);
    // First in the row, so the connection dot and "+" do not shift when the warning appears.
    if (Number(resources.dataset.level) >= RESOURCES_WARNING_LEVEL) move(resources, header, { first: true });
    else move(resources, drawer);
    return;
  }
  if (resources.parentElement === header && resources.nextElementSibling === notifications) return;
  // Restore the markup order: resources, notifications, decisions.
  for (const button of [resources, notifications, decisions]) {
    if (button.parentElement === header) header.append(button);
    else move(button, header);
  }
}

export function initHeaderCompactActions() {
  // The embedded widget has no drawer.
  if (document.body.classList.contains('embed-mode') || typeof window.matchMedia !== 'function') return;
  const query = window.matchMedia(COMPACT_QUERY);
  const apply = () => {
    compact = query.matches;
    placeHeaderActions();
  };
  query.addEventListener('change', apply);
  apply();
}
