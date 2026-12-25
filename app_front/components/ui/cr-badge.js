import { LitElement, css, html } from 'lit';

/** Compact label for short statuses, categories and counts. */
class CrBadge extends LitElement {
  static styles = css`
    :host {
      display: inline-flex;
      align-items: center;
      gap: var(--cr-space-1);
      box-sizing: border-box;
      max-width: 100%;
      min-width: 0;
      padding: 0.12rem 0.38rem;
      border-radius: var(--cr-radius-sm);
      font: 600 var(--cr-font-size-xs)/1.25 var(--cr-font-ui);
      letter-spacing: normal;
      white-space: normal;
      overflow-wrap: anywhere;
      vertical-align: middle;
      background: var(--cr-neutral-bg);
      color: var(--cr-neutral);
    }
    :host([hidden]) { display: none; }
    :host([mono]) { font-family: var(--cr-font-mono); }
    :host([pill]) { border-radius: 1em; padding-inline: var(--cr-space-2); }
    :host([tone="info"]) { background: var(--cr-info-bg); color: var(--cr-info); }
    :host([tone="status"]) { background: var(--cr-status-bg); color: var(--cr-status); }
    :host([tone="plan"]) { background: var(--cr-plan-bg); color: var(--cr-plan); }
    :host([tone="success"]) { background: var(--cr-success-bg); color: var(--cr-success); }
    :host([tone="warn"]) { background: var(--cr-warn-bg); color: var(--cr-warn); }
    :host([tone="error"]) { background: var(--cr-error-bg); color: var(--cr-error); }
    :host([outlined]) {
      background: transparent;
      border: 1px solid var(--cr-border-strong);
      color: var(--cr-text);
      font-weight: 400;
    }
    ::slotted(a) { color: inherit; }
  `;

  render() {
    return html`<slot></slot>`;
  }
}

if (!customElements.get('cr-badge')) customElements.define('cr-badge', CrBadge);
export { CrBadge };
