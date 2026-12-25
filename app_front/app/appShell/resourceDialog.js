import { LitElement, html, svg } from 'lit';
import { classMap } from 'lit/directives/class-map.js';
import { styleMap } from 'lit/directives/style-map.js';
import '../../components/ui/cr-bar-button.js';
import '../../components/ui/cr-dialog.js';
import { t } from '../../i18n/index.js';
import { gaugeAngle, gaugeColor, gaugeReading } from './resourceGauge.js';
import './resource-dialog.scss';

const POLL_MS = 3000;
const LEVELS = ['ok', 'limited', 'wait', 'critical'];
const ARC = 'M5.64 19.36a9 9 0 1 1 12.72 0';
const TICKS = Array.from({ length: 11 }, (_, i) => i / 10);

/** @param {number | null | undefined} bytes */
const gib = (bytes) => (bytes == null ? '—' : (bytes / 2 ** 30).toFixed(1));
/** @param {number | null} share */
const percent = (share) => (share == null ? '—' : `${Math.round(share * 100)}%`);

/**
 * Live server resources: a large dial, one tile per measurement and the biggest process groups.
 * Light DOM, so the tiles can use the icon font.
 */
export class CrResourceDialog extends LitElement {
  static properties = {
    data: { attribute: false },
    ready: { state: true },
  };

  constructor() {
    super();
    /** @type {any} */
    this.data = null;
    /** @type {null | (() => Promise<any>)} Fetches the next snapshot while the dialog is open. */
    this.load = null;
    // The first paint shows an empty dial, so everything sweeps up from zero on opening.
    this.ready = false;
    this._timer = 0;
  }

  createRenderRoot() {
    return this;
  }

  disconnectedCallback() {
    clearTimeout(this._timer);
    super.disconnectedCallback();
  }

  firstUpdated() {
    requestAnimationFrame(() => requestAnimationFrame(() => { this.ready = true; }));
    this._schedule();
  }

  _schedule() {
    this._timer = window.setTimeout(async () => {
      // A failed poll keeps the last values; the next one may succeed.
      if (!document.hidden) this.data = await this.load?.().catch(() => null) || this.data;
      if (this.isConnected) this._schedule();
    }, POLL_MS);
  }

  _close() {
    /** @type {any} */ (this.querySelector('cr-dialog'))?.hide();
  }

  /**
   * @param {{ icon: string, label: string, value: string, note: string, share: number | null, color: string }} tile
   */
  _tile({ icon, label, value, note, share, color }) {
    const width = this.ready ? Math.min(1, Math.max(0, share || 0)) * 100 : 0;
    return html`
      <div class="resource-tile" style=${styleMap({ '--tile-color': color })}>
        <div class="resource-tile-label"><span class="mdi ${icon}" aria-hidden="true"></span>${label}</div>
        <div class="resource-tile-value">${value}</div>
        <div class="resource-bar" aria-hidden="true"><i style=${styleMap({ width: `${width}%` })}></i></div>
        <div class="resource-tile-note">${note}</div>
      </div>`;
  }

  _dial(value) {
    const shown = this.ready ? value : 0;
    return html`
      <svg class="resource-gauge resource-dial" viewBox="0 0 24 24" aria-hidden="true"
        style=${styleMap({ '--gauge-value': String(shown), '--gauge-angle': `${gaugeAngle(shown)}deg` })}>
        <path class="resource-gauge-track" d=${ARC}></path>
        <path class="resource-gauge-fill" pathLength="100" d=${ARC}></path>
        ${TICKS.map((tick) => svg`<path class=${classMap({ 'resource-dial-tick': true, 'is-lit': tick <= shown })}
          d="M12 6.6v0.9" transform="rotate(${gaugeAngle(tick)} 12 13)"></path>`)}
        <path class="resource-gauge-needle" d="M12 13V8.4"></path>
        <circle class="resource-gauge-hub" cx="12" cy="13" r="1.3"></circle>
      </svg>`;
  }

  render() {
    const { data } = this;
    if (!data) return null;
    const { value, memory, cpu, parts } = gaugeReading(data);
    const state = LEVELS[data.level] || LEVELS[0];
    const groups = data.groups || [];
    const largest = groups[0]?.[1] || 1;
    return html`
      <cr-dialog open closable .heading=${t('resources.title')} .closeLabel=${t('common.close')}
        @cr-dialog-close=${() => this.remove()}>
        <div class="resource-dialog" style=${styleMap({ '--level-color': gaugeColor(value) })}>
          <section class="resource-hero">
            ${this._dial(value)}
            <div class="resource-hero-text">
              <strong>${t(`resources.headline.${state}`)}</strong>
              <span>${t(`resources.${state}`)}</span>
            </div>
          </section>
          <section class="resource-tiles">
            ${this._tile({
              icon: 'mdi-memory', label: 'RAM', value: percent(memory), share: memory, color: gaugeColor(parts.memory),
              note: t('resources.ramNote', { free: gib(data.availableBytes), total: gib(data.totalBytes) }),
            })}
            ${this._tile({
              icon: 'mdi-chip', label: 'CPU', value: percent(cpu), share: cpu, color: gaugeColor(parts.cpu),
              note: t('resources.cpuNote', { load: data.load.toFixed(1), cores: data.cores }),
            })}
            ${this._tile({
              // Occupied swap alone is not pressure, so it never turns red.
              icon: 'mdi-swap-horizontal', label: 'Swap', value: percent(data.swapRatio), share: data.swapRatio,
              color: 'var(--cr-accent)', note: t('resources.swapNote'),
            })}
            ${this._tile({
              icon: 'mdi-timer-sand', label: t('resources.stall'), value: `${data.psi}%`, share: data.psi / 100,
              color: gaugeColor(parts.psi), note: t('resources.stallNote'),
            })}
          </section>
          <p class="resource-builds">
            <span class="mdi mdi-android" aria-hidden="true"></span>
            ${t('resources.builds', { active: data.active, max: data.maxConcurrency, queued: data.queued })}
          </p>
          <section>
            <h3 class="resource-top-title">${t('resources.top')}</h3>
            <ol class="resource-top">
              ${groups.map(([name, kb]) => html`
                <li>
                  <span class="resource-top-name">${name}</span>
                  <span class="resource-top-size">${gib(kb * 1024)} GiB</span>
                  <span class="resource-bar" aria-hidden="true"><i style=${styleMap({ width: `${this.ready ? (kb / largest) * 100 : 0}%` })}></i></span>
                </li>`)}
            </ol>
          </section>
        </div>
        <cr-bar-button slot="actions" variant="primary" @click=${this._close}>${t('common.close')}</cr-bar-button>
      </cr-dialog>`;
  }
}

if (!customElements.get('cr-resource-dialog')) customElements.define('cr-resource-dialog', CrResourceDialog);

/**
 * @param {any} data First snapshot, with process groups.
 * @param {() => Promise<any>} load
 */
export function openResourceDialog(data, load) {
  if (document.querySelector('cr-resource-dialog')) return;
  const dialog = /** @type {CrResourceDialog} */ (document.createElement('cr-resource-dialog'));
  dialog.data = data;
  dialog.load = load;
  document.body.append(dialog);
}
