/**
 * Settings → Model selection: read-only overview of where models are used.
 * It only reads existing endpoints and device preferences; every change is made
 * in the editor a row links to.
 */
import { html, render } from 'lit';
import { t, getCurrentLang } from '../../../i18n/index.js';
import { cretliApiFetch } from '../../../lib/cretliApiRequest.js';
import { whenViewContextRuntimeReady } from '../../../app/appShell/viewContextBridge.js';
import { getWatcherWorkspaceFolder, scopeWatcherRequestToWorkspace } from '../../watcher/watcherWorkspaceScope.js';
import { readLastNewChatExecutor } from '../../chat/services/newChatLastSelection.js';
import { getDeviceDictationEngine } from '../../voice/crejtVoiceTrigger.js';
import * as voicePrefs from '../../voice/voicePrefs.js';
import { loadWhenShown } from '../loadWhenShown.js';
import { settingsScopeLabel } from '../settingsScopeBadges.js';
import { modelEditorPath, openModelEditor } from './modelRoleShortcut.js';
import { buildModelExceptions, buildModelUsageRows } from './modelUsageModel.js';

const HOST_ID = 'model-usage-overview';
const key = (name) => `settings.aiUsage.${name}`;

/**
 * GET only. A failed or unusable answer is `null`, shown as "no data".
 *
 * @param {string} path
 * @param {string} [folder] adds the workspace scope of the tab
 * @returns {Promise<any>}
 */
async function read(path, folder = '') {
  try {
    const scoped = folder ? scopeWatcherRequestToWorkspace(path, {}, folder).path : path;
    const res = await cretliApiFetch(scoped, {
      headers: { Accept: 'application/json', 'Accept-Language': getCurrentLang() },
      credentials: 'include',
    });
    const json = await res.json();
    return res.status === 200 && json && json.ok !== false ? json : null;
  } catch {
    return null;
  }
}

/** Preferences kept in this browser only. */
export function readDeviceModelPrefs() {
  const ttsEngine = voicePrefs.getTtsEngineId();
  const realtimeProvider = voicePrefs.getRealtimeProvider();
  const ttsVoice = {
    openai: () => voicePrefs.getOpenAiVoice(),
    azure: () => voicePrefs.getAzureVoice(getCurrentLang()),
    browser: () => voicePrefs.getBrowserVoiceName(),
  }[ttsEngine];
  return {
    lastExecutor: readLastNewChatExecutor(),
    dictation: getDeviceDictationEngine(),
    ttsEngine,
    ttsVoice: ttsVoice ? ttsVoice() : '',
    realtimeProvider,
    realtimeVoice: realtimeProvider === 'gemini' ? voicePrefs.getGeminiLiveVoice() : voicePrefs.getRealtimeVoice(),
  };
}

/** Everything the overview shows. Per-folder reads are skipped without a folder. */
export async function loadModelUsageData() {
  await whenViewContextRuntimeReady();
  const folder = getWatcherWorkspaceFolder();
  const perFolder = (path) => (folder ? read(path, folder) : Promise.resolve(null));
  const [settings, titles, global, delegation, watcher, scouts, overrides] = await Promise.all([
    read('/api/settings'),
    read('/api/settings/auto-title/providers'),
    read('/api/harness-model-role-config/overrides'),
    perFolder('/api/delegation-settings'),
    perFolder('/api/workspace-watcher'),
    perFolder('/api/workspace-watcher/scout/profiles'),
    perFolder('/api/workspace-watcher/overrides'),
  ]);
  return {
    folder,
    settings,
    titles,
    delegation,
    watcher: watcher?.watcher || null,
    scouts: scouts?.profiles || null,
    globalOverrides: global && !global.error ? global.overrides : null,
    folderOverrides: overrides && !overrides.error ? overrides.overrides : null,
    device: readDeviceModelPrefs(),
  };
}

/** @param {import('./modelUsageModel.js').UsageScope | null} scope */
function scopeBadge(scope) {
  let text = t(key('noData'));
  if (scope) {
    const label = scope.kind === 'local' ? t(key('scopeLocal')) : settingsScopeLabel(scope.kind);
    text = scope.name ? `${label}: ${scope.name}` : label;
  }
  return html`<span class="model-usage-scope" data-scope=${scope?.kind || 'none'}>${text}</span>`;
}

/** A plain link to the owning editor; modified clicks keep the browser behaviour. */
function editorLink(editor) {
  const open = (event) => {
    if (event.button || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    void openModelEditor(editor.tab);
  };
  return html`<a href="${modelEditorPath(editor.tab)}" data-model-usage-editor="${editor.tab}" @click=${open}>${t(key(editor.labelKey))}</a>`;
}

/** @param {import('./modelUsageModel.js').UsageRow} row */
function rowTemplate(row) {
  const cell = (column, content) => html`<td data-label="${t(key(column))}">${content}</td>`;
  return html`<tr data-model-usage="${row.id}">
    <th scope="row">${t(key(`use_${row.id}`))}</th>
    ${cell('columnValue', row.value)}
    ${cell('columnScope', scopeBadge(row.scope))}
    ${cell('columnSource', row.source)}
    ${cell('columnEdit', row.editor ? editorLink(row.editor) : html`<span class="cr-hint">${row.note}</span>`)}
  </tr>`;
}

/** @param {ReturnType<typeof buildModelExceptions>} exceptions */
function exceptionsTemplate({ items, missing }) {
  return html`<h4 class="settings-section-title">${t(key('exceptionsTitle'))}</h4>
    ${missing.map((scope) => html`<p class="cr-hint">${scopeBadge(scope)} ${t(key('noData'))}</p>`)}
    ${items.length ? html`<ul class="model-usage-exceptions">${items.map((item) => html`<li>
      ${scopeBadge(item.scope)}
      <strong>${item.action}</strong> ${item.target}
      <span class="cr-hint">${t(key('exceptionDetail'), { reason: item.reason, until: new Date(item.expiresAt).toLocaleString(getCurrentLang()) })}</span>
    </li>`)}</ul>` : missing.length ? '' : html`<p class="cr-hint">${t(key('exceptionsNone'))}</p>`}`;
}

/** @param {Record<string, any> | null} data null while the first read is pending */
export function modelUsageTemplate(data) {
  const heading = html`<h3 class="settings-section-title">${t(key('title'))}</h3>
    <p class="settings-hint">${t(key('hint'))}</p>
    <nav class="model-editor-links" aria-label=${t(key('title'))}>
      ${editorLink({ tab: 'harness', labelKey: 'use_newChats' })}
      ${editorLink({ tab: 'delegations-models', labelKey: 'delegationModels' })}
      ${editorLink({ tab: 'harness-overview-roles', labelKey: 'planAndCode' })}
      ${editorLink({ tab: 'delegations-review', labelKey: 'review' })}
    </nav>`;
  if (!data) return html`${heading}<p class="cr-status" aria-live="polite">${t(key('loading'))}</p>`;
  const columns = ['columnUse', 'columnValue', 'columnScope', 'columnSource', 'columnEdit'];
  return html`${heading}
    <table class="model-usage-table">
      <thead><tr>${columns.map((column) => html`<th scope="col">${t(key(column))}</th>`)}</tr></thead>
      <tbody>${buildModelUsageRows(data).map(rowTemplate)}</tbody>
    </table>
    ${exceptionsTemplate(buildModelExceptions(data))}
    <p class="cr-hint">${t(key('diagnosticsHint'))} ${editorLink({ tab: 'harness-overview-diagnostics', labelKey: 'openDiagnostics' })}</p>`;
}

/** Wires the overview; it loads each time the section is shown. */
export function initModelUsageOverview() {
  const host = document.getElementById(HOST_ID);
  if (!host) return;
  let data = null;
  let generation = 0;
  const paint = () => render(modelUsageTemplate(data), host);
  const load = async () => {
    const current = ++generation;
    const next = await loadModelUsageData();
    // A newer load (folder or language switch) wins over a slow older one.
    if (current !== generation) return;
    data = next;
    paint();
  };
  paint();
  const reload = loadWhenShown(host, () => { void load(); });
  window.addEventListener('cretli-view-context-changed', () => {
    // Another folder: never leave the previous folder's values on screen.
    generation += 1;
    data = null;
    paint();
    reload();
  });
  window.addEventListener('cr-lang-changed', paint);
}
