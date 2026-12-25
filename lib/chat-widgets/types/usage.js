/**
 * `usage` chat widget: read-only usage totals and plan limits, the same data as the MCP tools
 * `usage_summary` (`GET /api/usage/summary`) and `usage_plan_limits` (`GET /api/usage/plan-limits`).
 * Pure (no Node imports) so the browser renderer reuses the view model.
 */

/** Window of the totals the widget shows. */
export const USAGE_WIDGET_RANGE = '7d';

/** @param {unknown} value */
function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** @param {unknown} value */
function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

/**
 * @param {Record<string, any> | null | undefined} props
 * @returns {{ chatId: string }}
 */
export function readUsageWidgetProps(props) {
  return { chatId: text(props?.chat_id) };
}

/**
 * Query of the summary request (same filter names as `usage_summary`).
 *
 * @param {{ chatId: string }} props
 * @returns {Record<string, string>}
 */
export function usageWidgetSummaryQuery({ chatId }) {
  return { range: USAGE_WIDGET_RANGE, ...(chatId ? { chatId } : {}) };
}

/** @param {Record<string, any> | null | undefined} row */
function kpi(row) {
  return { tokens: num(row?.tokens), usd: num(row?.usd), estimatedUsd: num(row?.estimatedUsd), runs: num(row?.runs) };
}

/**
 * View model from the summary and plan-limit payloads. Either payload may be missing (a failed
 * read): its part is then marked unavailable instead of shown as zero.
 *
 * @param {Record<string, any> | null | undefined} summaryResponse
 * @param {Record<string, any> | null | undefined} planLimitsResponse
 */
export function buildUsageWidgetModel(summaryResponse, planLimitsResponse) {
  const summary = summaryResponse?.ok === false ? null : summaryResponse?.summary || null;
  const limitsOk = Boolean(planLimitsResponse) && planLimitsResponse?.ok !== false;
  const limits = (limitsOk && Array.isArray(planLimitsResponse?.planLimits) ? planLimitsResponse.planLimits : []).map((row) => {
    const known = row?.scopeMismatch !== true && row?.expired !== true && row?.utilization != null && Number.isFinite(Number(row.utilization));
    return {
      harness: text(row?.harness),
      window: text(row?.rateLimitType),
      utilization: known ? Math.max(0, Math.min(100, Number(row.utilization))) : null,
      status: text(row?.status),
      resetsAt: row?.expired === true ? '' : text(row?.resetsAt),
      expired: row?.expired === true,
      stale: row?.stale === true,
    };
  });
  const lockouts = (limitsOk && Array.isArray(planLimitsResponse?.lockouts) ? planLimitsResponse.lockouts : []).map((row) => ({
    harness: text(row?.harness), model: text(row?.model) || text(row?.quotaPool), resetAt: text(row?.resetAt),
  }));
  return {
    summaryAvailable: Boolean(summary),
    limitsAvailable: limitsOk,
    range: USAGE_WIDGET_RANGE,
    total: summary ? {
      tokens: num(summary.buckets?.totalTokens),
      usd: num(summary.cost?.actualUsd ?? summary.totalUsd),
      estimatedUsd: num(summary.cost?.estimatedUsd ?? summary.estimatedUsd),
      runs: num(summary.runs),
    } : null,
    today: summary?.kpi?.today ? kpi(summary.kpi.today) : null,
    month: summary?.kpi?.month ? kpi(summary.kpi.month) : null,
    limits,
    lockouts,
  };
}

/** @param {number} usd */
function money(usd) {
  return `$${usd.toFixed(2)}`;
}

/**
 * Plain-text fallback for `widget_show`, one fact per line.
 *
 * @param {ReturnType<typeof buildUsageWidgetModel>} model
 * @returns {string}
 */
export function describeUsageWidgetFallback(model) {
  const lines = [];
  if (model.total) {
    lines.push(`Usage ${model.range}: ${model.total.tokens} tokens, ${money(model.total.usd)} measured, ${money(model.total.estimatedUsd)} estimated, ${model.total.runs} runs`);
  } else {
    lines.push('Usage totals unavailable');
  }
  if (model.today) lines.push(`Today: ${model.today.tokens} tokens, ${money(model.today.usd)} measured`);
  if (!model.limitsAvailable) lines.push('Plan limits unavailable');
  else if (!model.limits.length) lines.push('No plan-limit readings');
  for (const limit of model.limits) {
    const used = limit.utilization == null ? 'usage unknown' : `${Math.round(limit.utilization)}% used`;
    lines.push(`Limit ${limit.harness}${limit.window ? ` ${limit.window}` : ''}: ${used}${limit.resetsAt ? `, resets ${limit.resetsAt}` : ''}${limit.expired ? ' (expired)' : ''}`);
  }
  for (const lockout of model.lockouts) {
    lines.push(`Locked: ${lockout.harness}${lockout.model ? `/${lockout.model}` : ''}${lockout.resetAt ? ` until ${lockout.resetAt}` : ''}`);
  }
  return lines.join('\n');
}
