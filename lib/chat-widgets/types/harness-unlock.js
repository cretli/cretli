/**
 * `harness_unlock` chat widget: asks the human to lift the active usage-limit lockouts of one
 * harness. Pure (no Node imports) so the browser renderer reuses the view model. Showing the widget
 * clears nothing: only the human's click calls `POST /api/harnesses/:id/usage-limit/clear`.
 */

export const HARNESS_UNLOCK_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** @param {unknown} value */
function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * @param {Record<string, any> | null | undefined} props
 * @returns {{ harness: string }}
 */
export function readHarnessUnlockWidgetProps(props) {
  return { harness: text(props?.harness).toLowerCase() };
}

/**
 * @param {Record<string, any> | null | undefined} planLimitsResponse `GET /api/usage/plan-limits`
 * @param {string} harness
 * @returns {{ available: boolean, harness: string, lockouts: Array<{ scope: 'model' | 'pool' | 'harness', name: string, resetAt: string, code: string }> }}
 */
export function buildHarnessUnlockWidgetModel(planLimitsResponse, harness) {
  const rows = planLimitsResponse?.ok === false ? null : planLimitsResponse?.lockouts;
  if (!Array.isArray(rows)) return { available: false, harness, lockouts: [] };
  const lockouts = rows.filter((row) => text(row?.harness).toLowerCase() === harness).map((row) => {
    const model = text(row.model);
    const pool = text(row.quotaPool);
    return {
      scope: /** @type {'model' | 'pool' | 'harness'} */ (model ? 'model' : pool ? 'pool' : 'harness'),
      name: model || pool,
      resetAt: text(row.resetAt),
      code: text(row.code),
    };
  });
  return { available: true, harness, lockouts };
}

/**
 * Plain-text fallback returned by `widget_show` above the `cretli-widget id=` marker.
 *
 * @param {ReturnType<typeof buildHarnessUnlockWidgetModel>} model
 * @returns {string}
 */
export function describeHarnessUnlockWidgetLine(model) {
  const base = `Unlock harness ${model.harness}`;
  if (!model.available) return `${base} — lockout details unavailable`;
  if (!model.lockouts.length) return `${base} — no active lockout`;
  const rows = model.lockouts.map((row) => `${row.scope === 'harness' ? 'whole harness' : `${row.scope} ${row.name}`} until ${row.resetAt}`);
  return `${base} — ${rows.join('; ')}. Only the human can unlock.`;
}
