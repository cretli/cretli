/**
 * CAS conflict of a scope-request call. The scope-request routes answer
 * `{ code: 'CONFLICT' }`, while jsonTodosError answers `{ conflict: true }`
 * without a code, so both shapes (and HTTP 409) count.
 *
 * @param {any} result
 */
export function isScopeRequestConflict(result) {
  return Boolean(result && (result.code === 'CONFLICT' || result.conflict === true || result.status === 409));
}

/**
 * Run one scope-request decision. Dependencies are injected so the flow
 * (API call, list refresh, status message) is unit-testable without a DOM.
 *
 * @param {{
 *   api: { acceptTodoScopeRequest: Function, rejectTodoScopeRequest: Function },
 *   workspaceFolder: string,
 *   refresh: () => Promise<void>,
 *   afterSuccess?: (id: string) => Promise<void> | void,
 *   setStatus: (msg: string, isErr?: boolean) => void,
 *   t: (key: string, vars?: object) => string,
 *   askReject?: () => string | null | Promise<string | null>,
 * }} deps
 * @param {any} detail
 */
export async function runScopeRequestDecision(deps, detail) {
  const { api, workspaceFolder, refresh, setStatus, t } = deps;
  const id = String(detail?.id || '').trim();
  const revision = String(detail?.revision || '').trim();
  const action = detail?.action === 'reject' ? 'reject' : 'accept';
  try {
    if (!id || !workspaceFolder) return;
    let reason = '';
    if (action === 'reject') {
      const supplied = deps.askReject ? await deps.askReject() : '';
      if (supplied == null) return;
      reason = supplied.trim();
    }
    setStatus(t('todo.scopeRequestSaving'));
    const result = action === 'reject'
      ? await api.rejectTodoScopeRequest(id, workspaceFolder, { reason, expectedUpdatedAt: revision })
      : await api.acceptTodoScopeRequest(id, workspaceFolder, {
        files: Array.isArray(detail.files) ? detail.files : undefined,
        expectedUpdatedAt: revision,
      });
    if (!result?.ok) {
      const conflict = isScopeRequestConflict(result);
      const message = conflict
        ? t('todo.scopeRequestConflict')
        : t('todo.scopeRequestFailed', { error: String(result?.error || '') });
      // Refresh first: the list refresh clears the status line.
      if (conflict) await refresh();
      setStatus(message, true);
      return;
    }
    await refresh();
    await deps.afterSuccess?.(id);
    setStatus(action === 'reject' ? t('todo.scopeRequestRejected') : t('todo.scopeRequestAccepted'));
  } catch (err) {
    setStatus(t('todo.scopeRequestFailed', { error: String(/** @type {any} */ (err)?.message || err) }), true);
  } finally {
    if (typeof detail?.done === 'function') detail.done();
  }
}
