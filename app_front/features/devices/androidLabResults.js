import { html, nothing } from 'lit';
import { getCurrentLang, t } from '../../i18n/index.js';
import { buildMatrix, compareRuns, formatRunTime, isActiveRun, retryTargets, runProgress, statusKey, statusTone } from './androidLabModel.js';

/** Before/after/diff artifacts always need human assessment. */
export function renderVisualComparison(s, report) {
  return html`${report ? html`<p data-android-visual-summary>${t('androidLab.visualSummary', { status: t(`androidLab.visualState.${report.status}`) })}</p>
    ${report.reason ? html`<p data-android-visual-reason>${t('androidLab.visualSkipped', { reason: report.reason })}</p>` : nothing}
    ${report.execution ? html`<p data-android-visual-execution>${t('androidLab.visualExecution', { before: t(statusKey(report.execution.beforeStatus)), after: t(statusKey(report.execution.afterStatus)), crashes: report.execution.crashes ?? 0, anrs: report.execution.anrs ?? 0 })}</p>` : nothing}
    <p class="cr-hint">${t('androidLab.visualReview')}</p>
        ${(report.rows || []).map(row => html`<article class="cr-card" data-android-visual-status=${row.status}>
          <p>${row.deviceKey} · ${row.name || ''} · ${t('androidLab.visualStatus', { status: t(`androidLab.visualState.${row.status}`), pixels: row.changedPixels ?? 0 })}</p>
          ${row.execution ? html`<p data-android-visual-execution>${t('androidLab.visualExecution', { before: t(statusKey(row.execution.beforeStatus)), after: t(statusKey(row.execution.afterStatus)), crashes: row.execution.crashes, anrs: row.execution.anrs })}</p>` : nothing}
          ${row.configuration ? html`<p class="cr-hint">${t('androidLab.visualConfiguration', { api: row.configuration.api, font: row.configuration.fontScale, configuration: row.configuration.configuration })}</p>` : nothing}
          ${row.reason ? html`<p class="cr-hint">${t('androidLab.visualSkipped', { reason: row.reason })}</p>` : nothing}
          <div class="android-lab-row">${['before', 'after', 'diff'].filter(side => row[side]).map(side => html`<a href=${s.api.artifactUrl(row[side].runId, row.deviceKey, row[side].name)} target="_blank" rel="noopener">
            ${t(`androidLab.visualImage.${side}`)}<img width="160" loading="lazy" src=${s.api.artifactUrl(row[side].runId, row.deviceKey, row[side].name)} alt=${t(`androidLab.visualImage.${side}`)}></a>`)}</div>
        </article>`)}` : nothing}`;
}

/** Status pill; the tone maps to `--cr-*` tokens in android-lab.scss. */
export const statusPill = (status) => html`<span class="android-lab-pill" data-tone=${statusTone(status)}>${t(statusKey(status))}</span>`;

/**
 * Current run: progress, warnings, actions and the device × step matrix.
 * @param {import('./androidLabState.js').AndroidLabState} s
 * @param {{ openShot: (columnKey: string, rowKey: string) => void }} handlers
 */
export function renderRun(s, { openShot }) {
  const run = s.run;
  if (!run) return nothing;
  const matrix = buildMatrix(run);
  const progress = runProgress(run);
  const active = isActiveRun(run);
  const retry = retryTargets(run);
  return html`<section class="android-lab-run" aria-label=${t('androidLab.runTitle')} data-android-lab-run=${run.id}>
    <div class="android-lab-row"><h4 class="cr-section-title">${t('androidLab.runTitle')}</h4>
      ${run.operationTarget?.moduleId ? html`<span class="cr-hint" data-android-lab-run-target>${t('androidLab.operationTarget', { module: run.operationTarget.moduleId, path: run.operationTarget.path || run.workspace || '' })}</span>` : nothing}
<span>${run.suite}${run.profileName ? ` · ${run.profileName}` : ''}</span>${statusPill(run.status)}
      <span class="cr-hint" role="status">${t('androidLab.progress', { done: progress.done, total: progress.total })}</span>
      <span class="devices-spacer"></span>
      ${active ? html`<cr-bar-button data-android-lab-cancel variant="danger" @click=${() => s.cancel()}>${t('androidLab.cancel')}</cr-bar-button>` : nothing}
      ${!active && retry.length ? html`<cr-bar-button data-android-lab-retry ?disabled=${s.runBusy} @click=${() => s.retryFailed()}>${t('androidLab.retryFailed', { count: retry.length })}</cr-bar-button>` : nothing}
    </div>
    ${s.pollError ? html`<p class="cr-status" data-tone="error" role="alert" data-android-lab-poll-error>${t('androidLab.pollStopped', { code: s.pollError })}</p>` : nothing}
    ${run.error ? html`<p class="cr-status" data-tone="error">${t('androidLab.error', { code: run.error })}</p>` : nothing}
    ${(run.warnings || []).map((w) => html`<p class="cr-status" data-tone="warning" data-android-lab-warning=${w}>${w === 'min-sdk-not-covered' ? t('androidLab.minSdkNotCovered', { sdk: run.apk?.minSdk ?? '?' }) : t('androidLab.warning', { code: w })}</p>`)}
    ${matrix.rows.length ? html`<div class="android-lab-matrix-scroll" data-android-lab-matrix-scroll>
      <table class="android-lab-matrix">
        <thead><tr><th scope="col">${t('androidLab.matrixDevice')}</th><th scope="col">${t('androidLab.matrixStatus')}</th>
          ${matrix.columns.map((c) => html`<th scope="col" title=${c.key}>${c.label}</th>`)}</tr></thead>
        <tbody>${matrix.rows.map((row) => html`<tr data-device-key=${row.key}>
          <th scope="row">${row.name}</th>
          <td>${statusPill(row.status)}${row.reason ? html`<div class="android-lab-reason" data-android-lab-reason>${t(row.reason.key, row.reason.params)}</div>` : nothing}</td>
          ${matrix.columns.map((c) => {
            const cell = row.cells[c.key];
            if (!cell) return html`<td class="android-lab-empty">—</td>`;
            return html`<td data-tone=${cell.tone}>${statusPill(cell.status)}${cell.error ? html`<div class="android-lab-reason">${cell.error}</div>` : nothing}
              ${cell.screenshot ? html`<button type="button" class="android-lab-shot" data-android-lab-shot=${c.key} aria-label=${t('androidLab.openScreenshot', { step: c.label, device: row.name })} @click=${() => openShot(c.key, row.key)}>
                <img loading="lazy" src=${s.artifactUrl(row.key, cell.screenshot)} alt=""></button>` : nothing}</td>`;
          })}
        </tr>`)}</tbody>
      </table></div>` : html`<p class="cr-hint">${t('androidLab.noResults')}</p>`}
    ${renderVisualComparison(s, run.comparisons?.at(-1))}
    ${matrix.rows.filter((row) => row.logcatTail).map((row) => html`<details class="android-lab-logcat cr-disclosure" data-android-lab-logcat=${row.key}>
      <summary>${t('androidLab.logcat', { device: row.name, crashes: row.crashes.length, anrs: row.anrs.length })}</summary><pre>${row.logcatTail}</pre></details>`)}
  </section>`;
}

/**
 * Full screenshot of one step with switching between the devices that have it.
 * @param {import('./androidLabState.js').AndroidLabState} s
 * @param {{ columnKey: string, rowKey: string } | null} preview
 * @param {{ setPreview: (p: { columnKey: string, rowKey: string } | null) => void }} handlers
 */
export function renderPreview(s, preview, { setPreview }) {
  const matrix = buildMatrix(s.run);
  const column = preview ? matrix.columns.find((c) => c.key === preview.columnKey) : null;
  const shots = preview ? matrix.rows.filter((row) => row.cells[preview.columnKey]?.screenshot) : [];
  const index = preview ? shots.findIndex((row) => row.key === preview.rowKey) : -1;
  const current = index >= 0 ? shots[index] : null;
  const go = (delta) => { if (shots.length) setPreview({ columnKey: preview.columnKey, rowKey: shots[(index + delta + shots.length) % shots.length].key }); };
  return html`<cr-dialog class="android-lab-preview" ?open=${Boolean(current)} .heading=${current && column ? t('androidLab.previewTitle', { step: column.label, device: current.name }) : ''} @cr-dialog-close=${() => setPreview(null)}>
    ${current ? html`<div class="android-lab-preview-body">
      <div class="android-lab-row">
        <cr-bar-button data-android-lab-prev ?disabled=${shots.length < 2} @click=${() => go(-1)}>${t('androidLab.previous')}</cr-bar-button>
        <cr-bar-select data-android-lab-preview-device aria-label=${t('androidLab.previewDevice')} .value=${current.key}
          .options=${shots.map((row) => ({ value: row.key, label: row.name }))} @cr-change=${(e) => setPreview({ columnKey: preview.columnKey, rowKey: e.detail.value })}></cr-bar-select>
        <cr-bar-button data-android-lab-next ?disabled=${shots.length < 2} @click=${() => go(1)}>${t('androidLab.next')}</cr-bar-button>
      </div>
      <img data-android-lab-preview-image=${current.key} src=${s.artifactUrl(current.key, current.cells[preview.columnKey].screenshot)} alt=${t('androidLab.screenshotAlt', { step: column?.label || '', device: current.name })}>
    </div>` : nothing}
  </cr-dialog>`;
}

/**
 * Run history with "open" and a two-run comparison.
 * @param {import('./androidLabState.js').AndroidLabState} s
 * @param {{ before: string, after: string, setCompare: (side: 'before'|'after', id: string) => void }} handlers
 */
export function renderHistory(s, { before, after, setCompare }) {
  const options = s.runs.map((run) => ({ value: run.id, label: `${formatRunTime(run.createdAt, getCurrentLang())} · ${run.suite} · ${t(statusKey(run.status))}` }));
  const rows = s.comparison ? compareRuns(s.comparison.before, s.comparison.after) : [];
  return html`<section class="android-lab-history" aria-label=${t('androidLab.historyTitle')}>
    <h4 class="cr-section-title">${t('androidLab.historyTitle')}</h4>
    ${s.runs.length ? html`<ul class="android-lab-history-list">${s.runs.slice(0, 20).map((run) => html`<li>
      <button type="button" class="android-lab-link" data-android-lab-open=${run.id} aria-current=${s.run?.id === run.id ? 'true' : 'false'} @click=${() => s.openRun(run.id)}>${formatRunTime(run.createdAt, getCurrentLang())} · ${run.suite}</button>
      ${statusPill(run.status)}</li>`)}</ul>
      ${s.runs.length > 1 ? html`<div class="android-lab-row android-lab-compare">
        <cr-bar-select data-android-lab-compare="before" aria-label=${t('androidLab.compareBefore')} .value=${before} .options=${[{ value: '', label: t('androidLab.compareBefore') }, ...options]} @cr-change=${(e) => setCompare('before', e.detail.value)}></cr-bar-select>
        <cr-bar-select data-android-lab-compare="after" aria-label=${t('androidLab.compareAfter')} .value=${after} .options=${[{ value: '', label: t('androidLab.compareAfter') }, ...options]} @cr-change=${(e) => setCompare('after', e.detail.value)}></cr-bar-select>
      </div><label class="cr-field"><span>${t('androidLab.visualMasks')}</span><cr-bar-textarea .value=${s.compareMaskText} @input=${e => { s.compareMaskText = e.target.value; }}></cr-bar-textarea></label>
        <cr-bar-button ?disabled=${!before || !after || before === after} @click=${() => s.compare(before, after)}>${t('androidLab.visualCompare')}</cr-bar-button>` : nothing}
      ${s.comparison?.visualError ? html`<p data-android-visual-error class="cr-status" data-tone="error">${t('androidLab.visualSkipped', { reason: s.comparison.visualError })}</p>` : nothing}
      ${renderVisualComparison(s, s.comparison?.visual)}
      ${rows.length ? html`<div class="android-lab-matrix-scroll"><table class="android-lab-matrix" data-android-lab-comparison>
        <thead><tr><th scope="col">${t('androidLab.matrixDevice')}</th><th scope="col">${t('androidLab.compareBefore')}</th><th scope="col">${t('androidLab.compareAfter')}</th><th scope="col">${t('androidLab.compareChange')}</th></tr></thead>
        <tbody>${rows.map((row) => html`<tr data-changed=${row.changed ? 'true' : 'false'}><th scope="row">${row.name}</th>
          <td>${row.before ? statusPill(row.before) : t('androidLab.compareMissing')}</td><td>${row.after ? statusPill(row.after) : t('androidLab.compareMissing')}</td>
          <td>${row.changed ? t('androidLab.compareChanged') : t('androidLab.compareSame')}</td></tr>`)}</tbody></table></div>` : nothing}`
      : html`<p class="cr-hint">${t('androidLab.historyEmpty')}</p>`}
  </section>`;
}
