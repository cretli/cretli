import { LitElement, css, html } from 'lit';

/**
 * Placeholder for pending content. The parent owns aria-busy and the localized
 * status message. Use variant="card" for a panel or lines="1" for inline refresh.
 */
class CrSkeleton extends LitElement {
  static properties = {
    lines: { type: Number },
    variant: { type: String, reflect: true },
  };

  static styles = css`
    :host {
      display: grid;
      gap: var(--cr-space-3);
      min-width: 0;
      pointer-events: none;
    }
    :host([variant="card"]) {
      padding: var(--cr-space-3);
      background: var(--cr-surface-2);
      border: 1px solid var(--cr-border);
      border-radius: var(--cr-radius-lg);
    }
    span {
      display: block;
      height: 0.75rem;
      border-radius: var(--cr-radius-sm);
      background: linear-gradient(100deg, transparent 30%, color-mix(in srgb, var(--cr-text) 12%, transparent) 50%, transparent 70%) var(--cr-border);
      background-size: 250% 100%;
    }
    span:first-child:not(:only-child) { width: 52%; height: 1rem; }
    span:last-child:not(:only-child) { width: 76%; }
    @media (prefers-reduced-motion: no-preference) {
      span { animation: loading 1.6s ease-in-out infinite; }
    }
    @keyframes loading {
      from { background-position: 100% 0; }
      to { background-position: 0 0; }
    }
  `;

  constructor() {
    super();
    this.lines = 3;
    this.variant = '';
  }

  render() {
    const count = Math.max(1, Math.min(20, Math.floor(this.lines) || 1));
    return html`${Array.from({ length: count }, () => html`<span aria-hidden="true"></span>`)}`;
  }
}

if (!customElements.get('cr-skeleton')) customElements.define('cr-skeleton', CrSkeleton);
export { CrSkeleton };
