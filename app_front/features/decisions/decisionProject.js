/**
 * Project (workspace) label of a decision card: the same name, icon and colour as the Chats sidebar,
 * so a card from another project is recognisable at a glance in the all-workspaces view.
 */
import { css, html, nothing } from 'lit';
import { workspaceIconImageUrl } from '../sidebar/sidebarWorkspaceMarker.js';
import { decisionProjectLabel } from './decisionLogic.js';

const WORKSPACE_COLORS = new Set(['red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink', 'gray']);

/**
 * Small marker (uploaded image, emoji or a dot in the workspace colour) followed by the project name.
 *
 * @param {Record<string, any>} card
 * @param {string} className
 */
export function renderDecisionProject(card, className) {
  const name = String(card?.projectName || '').trim() || decisionProjectLabel(card);
  if (!name) return nothing;
  const icon = String(card?.projectIcon || '').trim();
  const imageUrl = workspaceIconImageUrl(icon);
  const color = WORKSPACE_COLORS.has(String(card?.projectColor || '')) ? String(card.projectColor) : '';
  const marker = imageUrl
    ? html`<img class="project-marker image" src=${imageUrl} alt="" decoding="async" draggable="false">`
    : icon
      ? html`<span class="project-marker emoji" aria-hidden="true">${icon}</span>`
      : html`<span class="project-marker dot" aria-hidden="true" style=${color ? `background: var(--cr-ws-${color})` : ''}></span>`;
  return html`<span class=${className} title=${name} data-decision-project>${marker}<span class="project-name">${name}</span></span>`;
}

/** Shared styles for the marker inside the card shadow roots. */
export const decisionProjectStyles = css`
  .project-marker { flex:none; display:inline-flex; align-items:center; justify-content:center; }
  .project-marker.dot { width:8px; height:8px; border-radius:50%; background:var(--cr-text-muted); }
  .project-marker.emoji { font-size:1em; line-height:1; }
  .project-marker.image { width:14px; height:14px; border-radius:var(--cr-radius-sm, 3px); object-fit:cover; }
  .project-name { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; min-width:0; }
`;
