import './cr-badge.js';
import { LitElement, css, html } from 'lit';

class CrScopeBadge extends LitElement {
  static properties = {
    scope: { type: String, reflect: true },
    label: { type: String },
    name: { type: String },
    emptyLabel: { type: String, attribute: 'empty-label' },
  };

  static styles = css`
    :host { display: block; max-width: 100%; margin-block: var(--cr-space-2); }
  `;

  constructor() {
    super();
    this.scope = 'global';
    this.label = '';
    this.name = '';
    this.emptyLabel = '';
  }

  render() {
    const scoped = this.scope === 'workspace' || this.scope === 'folder';
    return html`<cr-badge outlined>${this.label}${scoped ? html`: ${this.name.trim() || this.emptyLabel}` : ''}</cr-badge>`;
  }
}

if (!customElements.get('cr-scope-badge')) customElements.define('cr-scope-badge', CrScopeBadge);
export { CrScopeBadge };
