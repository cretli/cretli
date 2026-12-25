/**
 * Settings → Google Play: installs of every app of the developer account, read from Google's monthly reports.
 * Installation-level: it does not depend on the selected project folder.
 */
import { LitElement, html, nothing, svg } from 'lit';
import '../../components/ui/index.js';
import './play-stats.scss';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import { getCurrentLang, t } from '../../i18n/index.js';
import { METRICS, PERIODS, chartGeometry, periodView } from './playStatsModel.js';

const BASE = '/api/devices/android/play/stats/';
const REPORTS_URL = 'https://play.google.com/console/developers/download-reports/statistics';
const CHART = Object.freeze({ width: 600, height: 140 });
const ERRORS = Object.freeze({
  'invalid-reports-bucket': 'devices.play.statsErrBucket',
  'reports-bucket-not-found': 'devices.play.statsErrNotFound',
  'reports-access-denied': 'devices.play.statsErrDenied',
  'reports-api-disabled': 'devices.play.statsErrApi',
  'reports-unavailable': 'devices.play.statsErrUnavailable',
  'invalid-oauth-url': 'devices.play.globalCallbackInvalid',
  'invalid-or-expired-oauth-state': 'devices.play.globalCallbackExpired',
});
const LABELS = Object.freeze({ active: 'devices.play.statsActive', installs: 'devices.play.statsNew', upgrades: 'devices.play.statsUpdated', uninstalls: 'devices.play.statsRemoved' });
/** Format example, the same in every language. */
const BUCKET_EXAMPLE = 'gs://pubsite_prod_…/stats/installs/';
const BREAKDOWNS = Object.freeze([['versions', 'devices.play.statsVersions'], ['countries', 'devices.play.statsCountries'], ['devices', 'devices.play.statsDevices'], ['systems', 'devices.play.statsSystems']]);

export class CrPlayStats extends LitElement {
  static properties = { status: { state: true }, apps: { state: true }, detail: { state: true }, selected: { state: true }, period: { state: true }, metric: { state: true }, busy: { state: true }, error: { state: true }, focusDay: { state: true }, waiting: { state: true }, loadedAt: { state: true } };
  constructor() {
    super();
    this.status = null; this.apps = null; this.detail = null; this.selected = ''; this.period = 30; this.metric = 'installs';
    this.busy = false; this.error = ''; this.focusDay = null; this.waiting = false; this.loadedAt = null; this.sequence = 0;
    // Back from the Google consent tab: read the new state without asking for another click.
    this.onReturn = () => { if (this.waiting && !document.hidden && !this.busy) void this.refresh(); };
  }
  createRenderRoot() { return this; }
  connectedCallback() {
    super.connectedCallback();
    window.addEventListener('focus', this.onReturn); document.addEventListener('visibilitychange', this.onReturn);
    void this.refresh();
  }
  disconnectedCallback() {
    this.sequence++;
    window.removeEventListener('focus', this.onReturn); document.removeEventListener('visibilitychange', this.onReturn);
    super.disconnectedCallback();
  }
  async api(route, body) {
    const response = await cretliApiFetch(BASE + route, { method: body ? 'POST' : 'GET', cache: 'no-store', ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || 'play-request-failed');
    return result;
  }
  /** Runs one task; a later task or an unmount drops its late results. @param {(current: () => boolean) => Promise<void>} task */
  async run(task) {
    const sequence = ++this.sequence, current = () => sequence === this.sequence;
    this.busy = true; this.error = '';
    try { await task(current); } catch (error) { if (current()) this.error = error.message; }
    finally { if (current()) this.busy = false; }
  }
  async load(current) {
    const status = await this.api('status');
    if (!current()) return;
    this.status = status;
    if (status.connected) this.waiting = false;
    if (!status.connected || !status.bucket) { this.apps = null; this.detail = null; return; }
    const { apps } = await this.api('apps');
    if (!current()) return;
    this.apps = apps;
    const selected = apps.find((app) => app.packageName === this.selected && app.overview) || apps.find((app) => app.overview);
    this.selected = selected?.packageName || '';
    await this.loadDetail(current);
    if (current()) this.loadedAt = new Date();
  }
  /** The previous figures stay visible (dimmed) until the new ones arrive, so the page does not jump. */
  async loadDetail(current) {
    if (!this.selected) { this.detail = null; return; }
    const detail = await this.api('app?' + new URLSearchParams({ packageName: this.selected }));
    if (current()) { this.detail = detail; this.focusDay = null; }
  }
  refresh() { return this.run((current) => this.load(current)); }
  select(packageName) {
    if (packageName === this.selected && this.detail?.packageName === packageName) return undefined;
    this.selected = packageName;
    return this.run((current) => this.loadDetail(current));
  }
  value(name) { return String(/** @type {any} */ (this.querySelector(`[name="${name}"]`))?.value || '').trim(); }
  save(route, body) { return this.run(async (current) => { await this.api(route, body); if (current()) await this.load(current); }); }
  connect() {
    // Open during the click so mobile browsers do not block the tab.
    const tab = window.open('about:blank', '_blank');
    if (tab) tab.opener = null;
    return this.run(async () => {
      try {
        const { authorizationUrl } = await this.api('connect', {});
        this.waiting = true;
        if (tab && !tab.closed) tab.location.replace(authorizationUrl); else window.location.assign(authorizationUrl);
      } catch (error) { tab?.close(); throw error; }
    });
  }
  number(value) { return value === null || value === undefined ? '—' : new Intl.NumberFormat(getCurrentLang()).format(value); }
  signed(value) { return new Intl.NumberFormat(getCurrentLang(), { signDisplay: 'exceptZero' }).format(value); }
  date(value) { return new Intl.DateTimeFormat(getCurrentLang(), { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(value + 'T00:00:00Z')); }
  itemLabel(key, item) {
    if (key === 'versions') return item.name ? `${item.name} (${item.key})` : item.key;
    if (key === 'countries' && /^[A-Z]{2}$/.test(item.key)) { try { return new Intl.DisplayNames([getCurrentLang()], { type: 'region' }).of(item.key) || item.key; } catch { return item.key; } }
    return item.key || t('devices.play.statsUnknown');
  }
  errorView() {
    return this.error ? html`<p class="cr-alert" role="alert" data-tone="error">${Object.hasOwn(ERRORS, this.error) ? t(ERRORS[this.error]) : this.error}</p>` : nothing;
  }
  bucketForm() {
    return html`
      <p>${t('devices.play.statsBucketHint')} <a href=${REPORTS_URL} target="_blank" rel="noopener noreferrer">${t('devices.play.statsBucketOpen')}</a></p>
      <div class="play-stats-inline">
        <label class="cr-field"><span class="cr-field-label">${t('devices.play.statsBucket')}</span><cr-bar-input name="statsBucket" type="text" autocomplete="off" placeholder=${BUCKET_EXAMPLE}></cr-bar-input></label>
        <cr-bar-button variant="primary" ?disabled=${this.busy} @click=${() => this.save('bucket', { bucket: this.value('statsBucket') })}>${t('devices.play.statsBucketSave')}</cr-bar-button>
      </div>`;
  }
  /** Two numbered steps; the finished one collapses to a single line and the later one waits for it. */
  setup() {
    const s = this.status, connected = s.connected;
    const step = (number, done, active, title, content) => html`<li data-stats-step=${number} data-state=${done ? 'done' : active ? 'active' : 'next'} aria-current=${active ? 'step' : nothing}>
      <span class="play-stats-step-mark" aria-hidden="true">${done ? '✓' : number}</span>
      <div><span><strong>${title}</strong>${done ? html` <span class="play-stats-muted">${t('devices.play.statsStepDone')}</span>` : nothing}</span>${active ? content : nothing}</div></li>`;
    return html`<ol class="play-stats-steps">
      ${step(1, connected, !connected, t('devices.play.statsStepConnect'), html`
        ${!s.clientConfigured ? html`<p class="cr-alert" role="status" data-tone="warn" data-stats-no-client>${t('devices.play.statsNoClient')}</p>` : nothing}
        ${s.reconnect ? html`<p class="cr-alert" role="status" data-tone="warn">${t('devices.play.statsReconnect')}</p>` : nothing}
        <p>${t('devices.play.statsConnectHint')}</p>
        <cr-bar-button variant="primary" data-stats-connect ?disabled=${this.busy || !s.clientConfigured} @click=${() => this.connect()}>${t('devices.play.statsConnect')}</cr-bar-button>
        ${this.waiting ? html`<p role="status" data-stats-waiting>${t('devices.play.statsWaiting')}</p>` : nothing}
        <details class="cr-disclosure" ?open=${this.waiting}><summary>${t('devices.play.statsPasteTitle')}</summary>
          <p>${t('devices.play.callbackHint')}</p>
          <div class="play-stats-inline">
            <label class="cr-field"><span class="cr-field-label">${t('devices.play.globalCallbackLabel')}</span><cr-bar-input name="statsCallback" type="password" autocomplete="off"></cr-bar-input></label>
            <cr-bar-button data-stats-paste ?disabled=${this.busy || !s.clientConfigured} @click=${() => this.save('complete', { callbackUrl: this.value('statsCallback') })}>${t('devices.play.globalCallbackSubmit')}</cr-bar-button>
          </div>
        </details>`)}
      ${step(2, !!s.bucket, connected && !s.bucket, t('devices.play.statsStepBucket'), this.bucketForm())}
    </ol>`;
  }
  onChartKey(event, count) {
    const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key], now = this.focusDay ?? count;
    if (event.key === 'Escape') this.focusDay = null;
    else if (event.key === 'Home') this.focusDay = 0;
    else if (event.key === 'End') this.focusDay = count - 1;
    else if (step) this.focusDay = Math.min(count - 1, Math.max(0, now + step));
    else return;
    event.preventDefault();
  }
  onChartPointer(event, count) {
    const box = event.currentTarget.getBoundingClientRect();
    this.focusDay = Math.min(count - 1, Math.max(0, Math.floor((event.clientX - box.left) / box.width * count)));
  }
  chart(days) {
    const { width, height } = CHART, label = t(LABELS[this.metric]), line = this.metric === 'active';
    const { max, slot, bar, points, path } = chartGeometry(days.map((day) => day[this.metric]), CHART);
    const index = this.focusDay === null ? null : Math.min(this.focusDay, days.length - 1), day = index === null ? null : days[index], point = index === null ? null : points[index];
    const left = index === null ? 0 : (index + 0.5) / days.length * 100;
    const text = day ? t('devices.play.statsDay', { date: this.date(day.date), count: this.number(day[this.metric]) }) : '';
    return html`<figure class="play-stats-chart" data-stats-chart=${this.metric}>
      <figcaption>${t(line ? 'devices.play.statsChartLevel' : 'devices.play.statsChartDaily', { metric: label })}</figcaption>
      <div class="play-stats-plot" tabindex="0" role="group" aria-label=${t('devices.play.statsChartHelp', { metric: label })}
        @keydown=${(event) => this.onChartKey(event, days.length)} @blur=${() => { this.focusDay = null; }}
        @pointermove=${(event) => this.onChartPointer(event, days.length)} @pointerdown=${(event) => this.onChartPointer(event, days.length)}
        @pointerleave=${(event) => { if (event.pointerType === 'mouse') this.focusDay = null; }}>
        <span class="play-stats-scale" aria-hidden="true"><span>${this.number(max)}</span><span>0</span></span>
        <svg viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" aria-hidden="true">
          <line class="play-stats-grid" x1="0" x2=${width} y1="0" y2="0"></line>
          <line class="play-stats-axis" x1="0" x2=${width} y1=${height} y2=${height}></line>
          ${index === null ? nothing : svg`<rect class="play-stats-focus" x=${index * slot} y="0" width=${slot} height=${height}></rect>`}
          ${line ? svg`<path class="play-stats-line" d=${path}></path>` : points.map((p) => p.value ? svg`<rect class="play-stats-bar" x=${p.center - bar / 2} y=${p.y} width=${bar} height=${height - p.y}></rect>` : nothing)}
        </svg>
        ${line && point && point.y !== null ? html`<span class="play-stats-dot" style=${`left:${left}%;top:${point.y / height * 100}%`}></span>` : nothing}
        ${day ? html`<output class="play-stats-tip" aria-live="polite" style=${`left:${left}%;transform:translate(-${left}%, -100%)`}>${text}</output>` : nothing}
      </div>
      <div class="play-stats-range"><span>${this.date(days[0].date)}</span><span>${this.date(days[days.length - 1].date)}</span></div>
    </figure>`;
  }
  table(days) {
    return html`<details class="cr-disclosure play-stats-table"><summary>${t('devices.play.statsTable')}</summary><div class="play-stats-scroll" tabindex="0">
      <table><thead><tr><th scope="col">${t('devices.play.statsDate')}</th>${METRICS.map((metric) => html`<th scope="col">${t(LABELS[metric])}</th>`)}</tr></thead>
        <tbody>${[...days].reverse().map((day) => html`<tr><th scope="row">${this.date(day.date)}</th>${METRICS.map((metric) => html`<td>${this.number(day[metric])}</td>`)}</tr>`)}</tbody></table></div></details>`;
  }
  breakdown(key, labelKey) {
    const data = this.detail[key];
    if (!data?.items.length) return nothing;
    const total = data.items.reduce((sum, item) => sum + item.active, data.rest || 0);
    const row = (name, value) => html`<li><span class="play-stats-name">${name}</span><span><strong>${this.number(value)}</strong> <span class="play-stats-muted">${new Intl.NumberFormat(getCurrentLang(), { style: 'percent' }).format(value / total)}</span></span><span class="play-stats-share" aria-hidden="true"><span style=${`width:${value / total * 100}%`}></span></span></li>`;
    return html`<section data-stats-breakdown=${key}><h4>${t(labelKey)}</h4><ul>${data.items.map((item) => row(this.itemLabel(key, item), item.active))}${data.rest ? row(t('devices.play.statsRest'), data.rest) : nothing}</ul></section>`;
  }
  details() {
    const overview = this.detail?.overview;
    if (!overview) return nothing;
    const { days, totals } = periodView(overview.days, this.period), stale = this.detail.packageName !== this.selected;
    const breakdowns = BREAKDOWNS.map(([key, labelKey]) => this.breakdown(key, labelKey)).filter((view) => view !== nothing);
    return html`<div data-stats-detail=${this.detail.packageName} ?data-stale=${stale}>
      <div class="play-stats-bar-row">
        <div class="play-stats-segments" role="group" aria-label=${t('devices.play.statsPeriod')}>${PERIODS.map((period) => html`<button type="button" data-stats-period=${period} aria-pressed=${period === this.period} @click=${() => { this.period = period; this.focusDay = null; }}>${t('devices.play.statsDays', { count: period })}</button>`)}</div>
        <span class="play-stats-muted">${t('devices.play.statsAsOf', { date: this.date(overview.date) })}</span>
      </div>
      <div class="play-stats-tiles" role="group" aria-label=${t('devices.play.statsMetric')}>${METRICS.map((metric) => {
        const { value, change } = totals[metric];
        return html`<button type="button" data-stats-metric=${metric} aria-pressed=${metric === this.metric} @click=${() => { this.metric = metric; this.focusDay = null; }}>
          <span>${t(LABELS[metric])}</span><strong>${this.number(value)}</strong>
          <span class="play-stats-muted">${change === null ? t('devices.play.statsNoCompare') : change === 0 ? t('devices.play.statsSame') : t('devices.play.statsChange', { change: this.signed(change) })}</span></button>`;
      })}</div>
      ${this.chart(days)}${this.table(days)}
      ${breakdowns.length ? html`<p class="play-stats-muted">${t('devices.play.statsBreakdownHint')}</p><div class="play-stats-breakdowns">${breakdowns}</div>` : nothing}
    </div>`;
  }
  results() {
    // A release Cretli sent stays visible as a tile until Google writes its first report; the rest is only listed.
    const withData = this.apps.filter((app) => app.overview), pending = this.apps.filter((app) => !app.overview && app.published), without = this.apps.filter((app) => !app.overview && !app.published);
    return html`
      ${withData.length || pending.length ? html`<div class="play-stats-apps" role="group" aria-label=${t('devices.play.statsApps')}>${withData.map((app) => html`<button type="button" data-stats-app=${app.packageName} title=${app.packageName} aria-pressed=${app.packageName === this.selected} @click=${() => this.select(app.packageName)}><span>${app.name}</span><span class="play-stats-muted">${t('devices.play.statsAppActive', { count: this.number(app.overview.active) })}</span></button>`)}${pending.map((app) => html`<button type="button" data-stats-pending=${app.packageName} title=${t('devices.play.statsAppPendingHint', { packageName: app.packageName })} disabled><span>${app.name}</span><span class="play-stats-muted">${t('devices.play.statsAppPending')}</span></button>`)}</div>` : nothing}
      ${withData.length ? nothing : html`<p>${t('devices.play.statsNoApps')}</p>`}
      ${this.details()}
      ${without.length ? html`<p class="play-stats-muted" data-stats-empty>${t('devices.play.statsWithout', { apps: without.map((app) => app.name).join(', ') })}</p>` : nothing}`;
  }
  connection() {
    return html`<details class="cr-disclosure play-stats-connection"><summary>${t('devices.play.statsConnection')}</summary>
      <p class="play-stats-muted">${t('devices.play.statsBucketCurrent', { bucket: this.status.bucket })}</p>
      ${this.bucketForm()}
      <p>${t('devices.play.statsDisconnectHint')}</p>
      <cr-bar-button variant="danger" ?disabled=${this.busy} @click=${() => this.save('disconnect', {})}>${t('devices.play.statsDisconnect')}</cr-bar-button>
    </details>`;
  }
  render() {
    const s = this.status, ready = s?.connected && s.bucket;
    return html`<section class="cr-card cr-settings-card cr-form" aria-label=${t('devices.play.statsTitle')} aria-busy=${this.busy}>
      <div class="cr-card-head"><h3 class="cr-section-title">${t('devices.play.statsTitle')}</h3>${ready || this.error ? html`<cr-bar-button data-stats-refresh ?disabled=${this.busy} title=${this.loadedAt ? t('devices.play.statsLoadedAt', { time: this.loadedAt.toLocaleTimeString(getCurrentLang(), { hour: '2-digit', minute: '2-digit' }) }) : ''} @click=${() => this.refresh()}>${t(this.busy ? 'devices.play.statsLoading' : 'devices.play.statsRefresh')}</cr-bar-button>` : nothing}</div>
      <p class="cr-hint">${t('devices.play.statsHint')}</p>
      ${s && !ready ? this.setup() : nothing}
      ${this.errorView()}
      ${this.apps ? this.results() : this.busy && (!s || ready) ? html`<div class="play-stats-skeleton" role="status"><span class="play-stats-muted">${t('devices.play.statsLoading')}</span><span></span><span></span></div>` : nothing}
      ${ready ? this.connection() : nothing}
    </section>`;
  }
}
if (!customElements.get('cr-play-stats')) customElements.define('cr-play-stats', CrPlayStats);
