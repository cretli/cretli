/**
 * The live regions of the Watcher settings panel. Each one is a Lit element that
 * reads the store and renders a single card; none of them touches the policy
 * form, so a live update can never drop unsaved edits.
 */

import { html } from 'lit';
import '../../../../components/ui/cr-segmented-control.js';
import { watcherFragment } from '../safeHtml.js';
import { getTodoTitle } from '../api.js';
import { escapeHtml } from '../format.js';
import { t } from '../../../../i18n/index.js';
import { renderWatcherAlertsHtml, renderWatcherDecisionsHtml, renderWatcherLiveHtml, renderWatcherScheduleHtml, renderWatcherStatsHtml } from '../../../watcher/watcherDashboard.js';
import { renderScoutInboxHtml } from '../../../watcher/scoutFindingsInboxView.js';
import { renderScoutHistoryHtml } from '../../../watcher/scoutHistoryView.js';
import { renderScoutEditorHtml, renderScoutPreviewHtml, renderScoutRestoreHtml, renderScoutTemplatesHtml } from '../../../watcher/scoutProfileEditorView.js';
import { renderScoutProfilesHtml } from '../../../watcher/scoutProfilesView.js';
import { renderWatcherTimelineParts, WATCHER_TIMELINE_RANGES } from '../../../watcher/watcherTimeline.js';
import { bindRuntimeToggle, tickWatcherTimes } from '../runtime.js';
import { bindScoutEditor } from '../scoutEditor.js';
import { ws } from '../store.js';
import { renderScoutScheduleHtml, renderWatcherLoadHtml, renderWatcherRuntimeControlHtml, renderWatcherStatusCardHtml, restoreView } from '../views.js';
import { defineWatcherRegion } from './watcherRegion.js';

/** Refresh the per-second countdown nodes a region just rendered. */
const tickAfterRender = (region) => tickWatcherTimes(region.panelRoot);

export const CrWatcherStatusCard = defineWatcherRegion(
  'cr-watcher-status-card',
  () => (ws.lastView ? renderWatcherStatusCardHtml(ws.lastView) : ''),
  { afterRender: tickAfterRender },
);

export const CrWatcherRuntimeControl = defineWatcherRegion(
  'cr-watcher-runtime-control',
  () => `<h4 class="watcher-section-title">${escapeHtml(t('settings.watcherRuntimeTitle'))} <span class="watcher-section-hint">${escapeHtml(t('settings.watcherRuntimeScopeHint'))}</span></h4>${renderWatcherRuntimeControlHtml(ws.runtimeControl || {})}`,
  { afterRender: (region) => bindRuntimeToggle(region) },
);

export const CrWatcherLoadMetrics = defineWatcherRegion(
  'cr-watcher-load-metrics',
  () => (ws.loadMetrics.loaded
    ? `<h4 class="watcher-section-title">${escapeHtml(t('settings.watcherLoadTitle'))}</h4>${renderWatcherLoadHtml({ ...ws.loadMetrics.load, hostResources: ws.lastView?.host_resources || ws.loadMetrics.load?.hostResources })}`
    : ''),
);

export const CrWatcherSchedule = defineWatcherRegion(
  'cr-watcher-schedule',
  () => renderWatcherScheduleHtml(ws.lastView?.schedule || {}, Date.now()),
  { afterRender: tickAfterRender },
);

export const CrWatcherScoutSchedule = defineWatcherRegion(
  'cr-watcher-scout-schedule',
  () => renderScoutScheduleHtml(ws.lastView?.scout || {}, Date.now()),
  { afterRender: tickAfterRender },
);

export const CrWatcherDashboard = defineWatcherRegion(
  'cr-watcher-dashboard',
  () => {
    const view = ws.lastView || { watcher: {} };
    const stats = ws.lastStats || {};
    const dash = ws.dash;
    void ws.todoTitles;
    const now = Date.now();
    const timeline = renderWatcherTimelineParts(stats, view, {
      now, rangeKey: dash.range, selectedId: dash.selectedCycleId, getTodoTitle,
    });
    // Keep the control mounted while live chart fragments refresh, preserving focus and animation.
    return html`
      <h3 class="watcher-dashboard-title">${t('settings.watcherDashboardTitle')}</h3>
      <p class="cr-hint">${t('settings.watcherDashboardHint')}</p>
      ${watcherFragment(renderWatcherAlertsHtml(view, { now }) + renderWatcherLiveHtml(view, { stats, getTodoTitle, now }))}
      <div class="cr-card watcher-dash-section watcher-dash-timeline">
        <h4>${t('settings.watcherDashTimeline')}</h4>
        <div class="watcher-tl-toolbar">
          <cr-segmented-control data-watcher-ranges .value=${timeline.rangeKey} aria-label=${t('settings.watcherDashRange')}>
            ${WATCHER_TIMELINE_RANGES.map(({ key }) => html`<button type="button" value=${key} data-watcher-range=${key}>${t(`settings.watcherDashRange_${key}`)}</button>`)}
          </cr-segmented-control>
          ${watcherFragment(timeline.notes)}
        </div>
        ${watcherFragment(timeline.body)}
      </div>
      ${watcherFragment(renderWatcherStatsHtml(stats) + renderWatcherDecisionsHtml(view.watcher?.decisions || [], {
        kinds: stats.decisionKinds, filterKind: dash.decisionsFilter,
      }))}`;
  },
  { afterRender: tickAfterRender },
);

export const CrWatcherScoutProfiles = defineWatcherRegion(
  'cr-watcher-scout-profiles',
  () => renderScoutProfilesHtml(/** @type {any} */ ({ ...ws.scoutProfilesState, now: Date.now() })),
  { afterRender: tickAfterRender },
);

export const CrWatcherScoutHistory = defineWatcherRegion(
  'cr-watcher-scout-history',
  () => renderScoutHistoryHtml(/** @type {any} */ ({ ...ws.scoutHistoryState, profiles: ws.scoutProfilesState.profiles })),
);

export const CrWatcherScoutInbox = defineWatcherRegion(
  'cr-watcher-scout-inbox',
  () => renderScoutInboxHtml(/** @type {any} */ ({
    ...ws.scoutInboxState,
    profiles: ws.scoutProfilesState.profiles,
    autoCreate: (ws.lastView?.watcher?.policy ?? ws.lastView?.policy)?.scoutAutoCreate === true,
    getTodoTitle,
  })),
);

/**
 * The editor regions read only the editor state. The profile list is read with
 * `peek` and the language is not tracked: a reload of the list or a language
 * change must never rebuild a draft the operator is typing into.
 */
export const CrWatcherScoutEditor = defineWatcherRegion(
  'cr-watcher-scout-editor',
  () => renderScoutEditorHtml(/** @type {any} */ ({
    ...ws.scoutEditorState,
    profiles: ws.peek('scoutProfilesState').profiles,
    now: Date.now(),
  })),
  { trackLanguage: false, afterRender: (region) => bindScoutEditor(region.panelRoot) },
);

export const CrWatcherScoutTemplates = defineWatcherRegion(
  'cr-watcher-scout-templates',
  () => renderScoutTemplatesHtml({ templates: ws.scoutEditorState.templates, busy: ws.scoutEditorState.busy }),
  { trackLanguage: false },
);

export const CrWatcherScoutPreview = defineWatcherRegion(
  'cr-watcher-scout-preview',
  () => renderScoutPreviewHtml({ preview: ws.scoutEditorState.preview, error: ws.scoutEditorState.previewError }),
  { trackLanguage: false },
);

export const CrWatcherScoutRestore = defineWatcherRegion(
  'cr-watcher-scout-restore',
  () => renderScoutRestoreHtml(restoreView()),
  { trackLanguage: false },
);
