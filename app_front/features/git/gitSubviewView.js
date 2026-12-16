/**
 * Pure DOM view helper for Git panel sub-views (`main` | `worktrees` | `github`).
 * Kept free of heavy chat/panel imports so unit tests can exercise subview painting directly.
 */

/**
 * @param {unknown} subview
 * @returns {'main' | 'worktrees' | 'github'}
 */
export function normalizeGitSubview(subview) {
  if (subview === 'worktrees') return 'worktrees';
  if (subview === 'github') return 'github';
  return 'main';
}

/**
 * Paints the active Git sub-view tab, toolbar, and content section.
 *
 * @param {unknown} subview
 * @param {Document | null} [doc]
 * @returns {'main' | 'worktrees' | 'github'}
 */
export function paintGitSubviewDom(subview, doc = typeof document !== 'undefined' ? document : null) {
  const view = normalizeGitSubview(subview);
  if (!doc) return view;
  doc.querySelectorAll('[data-git-view]').forEach((node) => {
    const tab = /** @type {HTMLElement} */ (node);
    const tabView = tab.getAttribute?.('data-git-view') || tab.dataset?.gitView || '';
    const isActive = tabView === view;
    tab.classList?.toggle('active', isActive);
    tab.setAttribute?.('aria-selected', String(isActive));
  });
  doc.getElementById('git-main-view')?.toggleAttribute('hidden', view !== 'main');
  doc.getElementById('git-worktrees')?.toggleAttribute('hidden', view !== 'worktrees');
  doc.getElementById('git-github-view')?.toggleAttribute('hidden', view !== 'github');
  doc.getElementById('git-main-toolbar-actions')?.toggleAttribute('hidden', view !== 'main');
  doc.getElementById('git-worktrees-toolbar')?.toggleAttribute('hidden', view !== 'worktrees');
  doc.getElementById('git-github-toolbar')?.toggleAttribute('hidden', view !== 'github');
  const searchExpanded = doc.getElementById('git-worktrees-search-toggle')?.getAttribute('aria-expanded') === 'true';
  doc.getElementById('git-worktrees-search-row')?.toggleAttribute('hidden', view !== 'worktrees' || !searchExpanded);
  return view;
}
