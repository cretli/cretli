/**
 * Bulk import of Google Play upload keys, embedded in a `settings` chat widget (section `android-play`).
 *
 * The card reads nothing on mount: the human clicks "Check import folder" (bulk preview), reviews the
 * project folder and SHA-256 fingerprint of every app, and approves all ready keys with one click
 * (bulk apply). Both calls are the owner-only Play routes (session + CSRF); an agent cannot make them.
 */
import { html, nothing, render } from 'lit';
import '../../components/ui/index.js';
import { getCurrentLang, t } from '../../i18n/index.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';

const BASE = '/api/devices/android/play';

/** @param {string} route @param {Record<string, any>} body */
async function post(route, body) {
  const response = await cretliApiFetch(`${BASE}/${route}`, {
    method: 'POST',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.ok === false) throw new Error(result.error || 'play-request-failed');
  return result;
}

/** @param {Record<string, any>} item */
function statusLabel(item) {
  if (item.status === 'ready') return t('devices.play.bulkReady');
  if (item.status === 'current') return t('devices.play.bulkCurrent');
  if (item.status === 'unmatched') return item.error === 'import-folder-ambiguous' ? t('devices.play.bulkAmbiguous') : t('devices.play.bulkUnmatched');
  if (item.status === 'imported') return t('devices.play.bulkImported');
  if (item.status === 'partial') return t('devices.play.bulkPartial');
  if (item.status === 'failed') return t('devices.play.bulkFailed', { error: item.error || '' });
  return t('devices.play.bulkError', { error: item.error || '' });
}

/** Button label with the plural form of the current language. @param {number} count */
function applyLabel(count) {
  const category = new Intl.PluralRules(getCurrentLang()).select(count);
  if (category === 'one') return t('devices.play.bulkApplyOne', { count });
  if (category === 'few') return t('devices.play.bulkApplyFew', { count });
  return t('devices.play.bulkApplyMany', { count });
}

/**
 * Mount the card into `root`; returns the unmount function.
 *
 * @param {HTMLElement} root
 * @param {{ tab?: string, chatId?: string }} [_options]
 * @returns {() => void}
 */
export function mountPlayImportEmbed(root, _options = {}) {
  /** @type {{ busy: boolean, error: string, preview: any, results: any[] | null, alive: boolean }} */
  const state = { busy: false, error: '', preview: null, results: null, alive: true };

  const draw = () => {
    if (!state.alive) return;
    const preview = state.preview;
    const ready = preview ? preview.items.filter((item) => item.status === 'ready').length : 0;
    const rows = state.results || preview?.items || [];
    const done = state.results ? state.results.filter((item) => item.status === 'imported').length : 0;
    render(html`
      <section class="cr-form" data-play-bulk-import>
        <h4 class="cr-section-title">${t('devices.play.bulkTitle')}</h4>
        <p class="cr-hint">${t('devices.play.bulkHint')}</p>
        ${rows.length ? html`<ul class="cr-list" data-play-bulk-items>${rows.map((item) => html`
          <li class="cr-list-item" data-slug=${item.slug} data-status=${item.status}><div class="cr-list-item-main">
            <strong>${item.slug}</strong> · ${statusLabel(item)}
            ${item.folder ? html`<br><code>${item.folder}</code>${item.packageName ? html` · ${item.packageName}` : nothing}` : nothing}
            ${item.fingerprint ? html`<br><span class="cr-meta-text">${t('devices.play.importFingerprint', { value: item.fingerprint })}${item.alias ? html` · ${item.alias}` : nothing}</span>` : nothing}
            ${item.replacesFingerprint ? html`<cr-alert>${t('devices.play.bulkReplaces')}</cr-alert>` : nothing}
          </div></li>`)}</ul>` : nothing}
        ${preview?.skipped ? html`<p class="cr-hint">${t('devices.play.bulkSkipped', { count: preview.skipped })}</p>` : nothing}
        ${preview && !state.results && !ready ? html`<p class="cr-hint" data-play-bulk-nothing>${t('devices.play.bulkNothing')}</p>` : nothing}
        ${state.results ? html`<p class="cr-hint" data-play-bulk-done>${t('devices.play.bulkDone', { count: done, total: state.results.length })}</p>` : nothing}
        ${state.error ? html`<cr-alert tone="error" role="alert">${state.error === 'import-not-configured' ? t('devices.play.bulkNotConfigured') : state.error}</cr-alert>` : nothing}
        <div class="cr-row">
          <cr-bar-button data-play-bulk-preview ?disabled=${state.busy} @click=${() => void check()}>${t('devices.play.bulkPreview')}</cr-bar-button>
          ${ready && !state.results && preview?.bulkId ? html`<cr-bar-button variant="primary" data-play-bulk-apply ?disabled=${state.busy} @click=${() => void approve()}>${applyLabel(ready)}</cr-bar-button>` : nothing}
        </div>
      </section>`, root);
  };

  /** @param {() => Promise<void>} work */
  const run = async (work) => {
    if (state.busy) return;
    state.busy = true; state.error = ''; draw();
    try { await work(); } catch (error) { state.error = error instanceof Error ? error.message : String(error); }
    finally { state.busy = false; draw(); }
  };

  const check = () => run(async () => {
    state.preview = null; state.results = null; draw();
    state.preview = await post('import/bulk-preview', {});
  });

  const approve = () => run(async () => {
    const bulkId = state.preview?.bulkId;
    if (!bulkId) return;
    // A preview is single-use: drop it before the call so a failure cannot leave it approvable.
    state.preview = { ...state.preview, bulkId: null };
    const result = await post('import/bulk-apply', { bulkId });
    state.results = result.results || [];
  });

  draw();
  return () => { state.alive = false; render(nothing, root); };
}
