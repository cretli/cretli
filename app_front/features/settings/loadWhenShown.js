/**
 * Settings sections live in the static shell and are wired at boot, while the
 * Settings panel is hidden. Loading their data then costs startup requests for
 * nothing on screen. `loadWhenShown` runs `load` each time `el` becomes visible
 * (panel opened, sub-tab switched, scrolled into view) and never while hidden.
 */

/**
 * @param {Element | null | undefined} el Element that is visible exactly when the section is.
 * @param {() => unknown} load Loader; errors are the caller's concern.
 * @returns {() => void} `reload`: loads now when the section is visible; a hidden
 *   section loads on its next show anyway, so the call is dropped.
 */
export function loadWhenShown(el, load) {
  if (!el || typeof IntersectionObserver === 'undefined') {
    load();
    return () => { load(); };
  }
  let visible = false;
  const observer = new IntersectionObserver((entries) => {
    const nowVisible = entries.some((entry) => entry.isIntersecting);
    if (nowVisible && !visible) load();
    visible = nowVisible;
  });
  observer.observe(el);
  return () => {
    if (visible) load();
  };
}
