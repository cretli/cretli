/** @param {unknown} value */
function escapeHtml(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * Small usage bars for light-DOM lists (`.cr-usage-meter` in the toolbar/modal styles).
 *
 * @param {Array<{ percent: number, tone?: string, label?: string, title?: string,
 *   pace?: { state: string, elapsed: number, text: string } | null }>} meters `pace` adds a mark at the elapsed share of the window
 * @returns {string} HTML; empty without meters
 */
export function renderUsageMeters(meters) {
  if (!meters?.length) return '';
  return `<span class="cr-usage-meters">${meters.map((meter) => {
    const percent = Math.min(100, Math.max(0, Number(meter.percent) || 0));
    const pace = meter.pace;
    const mark = pace ? `<i style="left:${Math.min(100, Math.max(0, Number(pace.elapsed) || 0)).toFixed(1)}%"></i>` : '';
    const paceText = pace ? `<span class="cr-usage-meter-pace" data-pace="${escapeHtml(pace.state)}">${escapeHtml(pace.text)}</span>` : '';
    return `<span class="cr-usage-meter" data-tone="${escapeHtml(meter.tone || 'ok')}" role="img"
      title="${escapeHtml(meter.title)}" aria-label="${escapeHtml(meter.title)}">${
      meter.label ? `<span class="cr-usage-meter-label">${escapeHtml(meter.label)}</span>` : ''
    }<span class="cr-usage-meter-track"><span style="width:${percent}%"></span>${mark}</span><span>${percent}%</span>${paceText}</span>`;
  }).join('')}</span>`;
}
