/**
 * Keeps project names, icons, colours and folders current in an open window.
 * The server announces a registry change with a `workspacesChanged` frame. A window that was
 * hidden (a suspended phone app) may have missed it, so it re-reads the list when it returns.
 * Consumers are told only about a real difference, through `cretli-workspace-updated`.
 */

const REFRESH_DELAY_MS = 300;

/**
 * @param {{
 *   getWorkspacesList: () => Array<Record<string, any>>,
 *   ensureWorkspacesListLoaded: (options: { refresh: boolean }) => Promise<unknown>,
 *   invalidateCache?: () => void,
 *   onChanged: () => void,
 *   delayMs?: number,
 * }} deps
 */
export function initWorkspacesLiveRefresh({ getWorkspacesList, ensureWorkspacesListLoaded, invalidateCache = () => {}, onChanged, delayMs = REFRESH_DELAY_MS }) {
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;
  let running = false;
  let again = false;
  const read = () => JSON.stringify(getWorkspacesList() || []);

  async function refresh() {
    if (running) { again = true; return; }
    running = true;
    try {
      // A save in this window has already updated the list and announced itself.
      const shown = read();
      invalidateCache();
      await ensureWorkspacesListLoaded({ refresh: true });
      if (read() !== shown) onChanged();
    } catch {
      // Offline or restarting: the next frame or return to the window retries.
    } finally {
      running = false;
      if (again) { again = false; schedule(); }
    }
  }

  function schedule() {
    if (timer) return;
    timer = setTimeout(() => { timer = null; void refresh(); }, delayMs);
  }

  const onVisible = () => { if (document.visibilityState !== 'hidden') schedule(); };
  window.addEventListener('cretli-workspaces-changed', schedule);
  window.addEventListener('online', schedule);
  document.addEventListener('visibilitychange', onVisible);
}
