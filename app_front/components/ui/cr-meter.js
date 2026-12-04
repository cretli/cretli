import { LitElement, css, html } from 'lit';

/**
 * Horizontal meter for a bounded 0–100 value (plan window usage, pass rate,
 * remaining credit). Presentational only: the caller owns the number and the
 * visible text; the meter exposes `role="meter"` with the value for assistive
 * technology.
 *
 * Tone: `auto` colours by the value with `warn-at` / `error-at` thresholds
 * (higher = worse, e.g. usage). Set `inverse` when higher is better (pass
 * rate): the thresholds then read as "below this is a warning / an error".
 * An explicit `ok | warn | error | accent | muted` tone skips the thresholds.
 */
class CrMeter extends LitElement {
  static properties = {
    value: { type: Number },
    tone: { type: String, reflect: true },
    warnAt: { type: Number, attribute: 'warn-at' },
    errorAt: { type: Number, attribute: 'error-at' },
    inverse: { type: Boolean, reflect: true },
    label: { type: String },
    size: { type: String, reflect: true },
  };

  static styles = css`
    :host {
      display: block;
      min-width: 0;
      --cr-meter-height: 0.4rem;
    }
    :host([size='lg']) { --cr-meter-height: 0.55rem; }
    :host([size='sm']) { --cr-meter-height: 0.3rem; }
    .track {
      position: relative;
      height: var(--cr-meter-height);
      border-radius: 999px;
      background: var(--cr-control-track, var(--cr-border));
      overflow: hidden;
    }
    .fill {
      height: 100%;
      min-width: 2px;
      border-radius: inherit;
      background: var(--cr-accent);
      transition: width var(--cr-transition, 120ms ease);
    }
    .fill[data-zero] { min-width: 0; }
    .fill[data-tone='ok'] { background: var(--cr-success); }
    .fill[data-tone='warn'] { background: var(--cr-warn); }
    .fill[data-tone='error'] { background: var(--cr-error); }
    .fill[data-tone='muted'] { background: var(--cr-text-muted); }
  `;

  constructor() {
    super();
    /** @type {number|null} */
    this.value = null;
    this.tone = 'auto';
    this.warnAt = 70;
    this.errorAt = 90;
    this.inverse = false;
    this.label = '';
    this.size = '';
  }

  /** @returns {number} value clamped to 0..100 (0 when unknown) */
  get clamped() {
    const num = Number(this.value);
    if (this.value == null || !Number.isFinite(num)) return 0;
    return Math.max(0, Math.min(100, num));
  }

  /** @returns {'ok'|'warn'|'error'|'accent'|'muted'} */
  resolvedTone() {
    if (this.tone && this.tone !== 'auto') return /** @type {any} */ (this.tone);
    const v = this.clamped;
    if (this.inverse) {
      if (v < this.errorAt) return 'error';
      if (v < this.warnAt) return 'warn';
      return 'ok';
    }
    if (v >= this.errorAt) return 'error';
    if (v >= this.warnAt) return 'warn';
    return 'ok';
  }

  render() {
    const v = this.clamped;
    return html`<div class="track" role="meter" aria-valuemin="0" aria-valuemax="100"
      aria-valuenow=${String(Math.round(v * 10) / 10)} aria-label=${this.label || ''}>
      <div class="fill" data-tone=${this.resolvedTone()} ?data-zero=${v === 0} style=${`width:${v}%`}></div>
    </div>`;
  }
}

if (!customElements.get('cr-meter')) customElements.define('cr-meter', CrMeter);
export { CrMeter };
