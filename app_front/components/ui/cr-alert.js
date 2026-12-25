import { LitElement, css, html } from 'lit';

/** Inline notice. The caller chooses live region semantics for the message. */
class CrAlert extends LitElement {
  static styles = css`
    :host {
      display: block;
      box-sizing: border-box;
      min-width: 0;
      padding: var(--cr-space-2) var(--cr-space-3);
      overflow-wrap: anywhere;
      border: 1px solid var(--cr-warn-border);
      border-radius: var(--cr-radius-sm);
      background: var(--cr-warn-bg);
      color: var(--cr-warn);
      font-size: var(--cr-font-size-sm);
      line-height: 1.4;
    }
    :host([hidden]) { display: none; }
    :host([tone="error"]) {
      border-color: var(--cr-error-border);
      background: var(--cr-error-bg);
      color: var(--cr-error);
    }
    :host([tone="info"]) {
      border-color: var(--cr-info-border);
      background: var(--cr-info-bg);
      color: var(--cr-info);
    }
    :host([tone="success"]) {
      border-color: var(--cr-success-border);
      background: var(--cr-success-bg);
      color: var(--cr-success);
    }
  `;

  render() {
    return html`<slot></slot>`;
  }
}

if (!customElements.get('cr-alert')) customElements.define('cr-alert', CrAlert);
export { CrAlert };
