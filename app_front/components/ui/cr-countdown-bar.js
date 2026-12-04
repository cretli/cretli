import { LitElement, css, html } from 'lit';

/**
 * Reusable countdown banner with a live progress bar and optional action button (e.g. Undo).
 * Pure UI primitive with no app-level dependencies; emits `cr-action` when the button is clicked.
 */
class CrCountdownBar extends LitElement {
  static properties = {
    durationMs: { type: Number, attribute: 'duration-ms' },
    startedAt: { type: Number, attribute: 'started-at' },
    label: { type: String },
    secondsTemplate: { type: String, attribute: 'seconds-template' },
    summary: { type: String },
    actionLabel: { type: String, attribute: 'action-label' },
    tone: { type: String, reflect: true },
    _remainingMs: { state: true },
  };

  static styles = css`
    :host {
      display: block;
      width: 100%;
      font-family: var(--cr-font-ui);
      color: var(--cr-text);
    }

    .shell {
      position: relative;
      display: flex;
      flex-direction: column;
      background: var(--cr-bg);
      border: 1px solid var(--cr-border-strong);
      border-radius: var(--cr-radius-md, 6px);
      overflow: hidden;
    }

    :host([tone='accent']) .shell,
    :host(:not([tone])) .shell {
      border-color: var(--cr-accent);
    }

    .row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--cr-space-3, 0.75rem);
      padding: var(--cr-space-2, 0.5rem) var(--cr-space-3, 0.75rem);
      min-height: 2.5rem;
      box-sizing: border-box;
    }

    .content {
      display: flex;
      align-items: center;
      gap: var(--cr-space-2, 0.5rem);
      min-width: 0;
      flex: 1 1 auto;
    }

    .dot {
      flex: 0 0 auto;
      width: 0.5rem;
      height: 0.5rem;
      border-radius: 999px;
      background: var(--cr-accent);
      animation: cr-countdown-pulse 1.2s ease-in-out infinite;
    }

    .text {
      display: flex;
      flex-direction: column;
      gap: 0.1rem;
      min-width: 0;
    }

    .primary {
      font-size: var(--cr-font-size-sm, 0.8rem);
      font-weight: 600;
      color: var(--cr-text);
      font-variant-numeric: tabular-nums;
      line-height: 1.3;
    }

    .summary {
      font-size: var(--cr-font-size-xs, 0.72rem);
      color: var(--cr-text-muted);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      line-height: 1.25;
    }

    .action {
      flex: 0 0 auto;
      min-height: var(--cr-control-height, 1.75rem);
      padding: 0 var(--cr-space-3, 0.75rem);
      border: 1px solid var(--cr-border-strong);
      border-radius: var(--cr-radius-sm, 4px);
      background: var(--cr-surface);
      color: var(--cr-text);
      font: inherit;
      font-size: var(--cr-font-size-sm, 0.8rem);
      font-weight: 600;
      cursor: pointer;
      transition: border-color var(--cr-transition, 120ms ease), background var(--cr-transition, 120ms ease);
    }

    .action:hover {
      border-color: var(--cr-accent);
      background: var(--cr-bg);
    }

    .action:focus-visible {
      outline: 2px solid var(--cr-accent);
      outline-offset: 2px;
    }

    .track {
      width: 100%;
      height: 3px;
      background: var(--cr-surface);
      overflow: hidden;
    }

    .fill {
      width: 100%;
      height: 100%;
      background: var(--cr-accent);
      transform-origin: left center;
      will-change: transform;
    }

    @keyframes cr-countdown-pulse {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.4; transform: scale(0.82); }
    }

    @media (prefers-reduced-motion: reduce) {
      .dot { animation: none; }
    }
  `;

  constructor() {
    super();
    this.durationMs = 5000;
    this.startedAt = 0;
    this.label = '';
    this.secondsTemplate = '';
    this.summary = '';
    this.actionLabel = '';
    this.tone = 'accent';
    this._remainingMs = 5000;
    this._rafId = 0;
    this._fallbackStart = 0;
  }

  connectedCallback() {
    super.connectedCallback();
    this._fallbackStart = Date.now();
    this._startTick();
  }

  disconnectedCallback() {
    this._stopTick();
    super.disconnectedCallback();
  }

  /** @param {Map<string, unknown>} changed */
  willUpdate(changed) {
    if (changed.has('startedAt') || changed.has('durationMs')) {
      if (!this.startedAt) this._fallbackStart = Date.now();
      this._syncRemaining();
      this._startTick();
    }
  }

  _effectiveDuration() {
    return Math.max(100, Number(this.durationMs) || 5000);
  }

  _effectiveStart() {
    return Number(this.startedAt) > 0 ? Number(this.startedAt) : (this._fallbackStart || Date.now());
  }

  _syncRemaining() {
    const duration = this._effectiveDuration();
    const elapsed = Math.max(0, Date.now() - this._effectiveStart());
    this._remainingMs = Math.max(0, duration - elapsed);
  }

  _startTick() {
    this._stopTick();
    this._syncRemaining();
    if (typeof requestAnimationFrame !== 'function' || this._remainingMs <= 0) return;
    const step = () => {
      this._syncRemaining();
      if (this._remainingMs > 0 && this.isConnected) {
        this._rafId = requestAnimationFrame(step);
      } else {
        this._rafId = 0;
      }
    };
    this._rafId = requestAnimationFrame(step);
  }

  _stopTick() {
    if (this._rafId && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this._rafId);
    }
    this._rafId = 0;
  }

  _onAction() {
    this.dispatchEvent(new CustomEvent('cr-action', { bubbles: true, composed: true }));
  }

  render() {
    const duration = this._effectiveDuration();
    const ratio = Math.max(0, Math.min(1, this._remainingMs / duration));
    const seconds = Math.max(1, Math.ceil(this._remainingMs / 1000));
    const primaryText = this.secondsTemplate
      ? this.secondsTemplate.replace('{seconds}', String(seconds))
      : this.label;

    return html`<div class="shell" role="status" aria-live="polite">
      <div class="row">
        <div class="content">
          <span class="dot" aria-hidden="true"></span>
          <div class="text">
            <span class="primary">${primaryText}</span>
            ${this.summary ? html`<span class="summary">${this.summary}</span>` : ''}
          </div>
        </div>
        ${this.actionLabel ? html`<button type="button" class="action" part="action" @click=${this._onAction}>${this.actionLabel}</button>` : ''}
      </div>
      <div class="track" aria-hidden="true">
        <div class="fill" style=${`transform: scaleX(${ratio.toFixed(4)})`}></div>
      </div>
    </div>`;
  }
}

if (!customElements.get('cr-countdown-bar')) customElements.define('cr-countdown-bar', CrCountdownBar);
export { CrCountdownBar };
