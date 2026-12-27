import { css } from 'lit';

// Keep native details semantics, toggle events, find-in-page and form state.
// Use the same sheet in the shell and in Lit components with shadow roots.
export const disclosureStyles = css`
  details.cr-disclosure > summary:not([hidden]) {
    display: flex;
    align-items: center;
    box-sizing: border-box;
    min-width: 0;
    min-height: var(--cr-control-height);
    gap: var(--cr-space-2);
    padding: var(--cr-space-1) var(--cr-space-2);
    border-radius: var(--cr-radius-md);
    list-style: none;
    cursor: pointer;
    user-select: none;
    overflow-wrap: anywhere;
    transition: background-color var(--cr-transition);
  }
  details.cr-disclosure > summary::-webkit-details-marker { display: none; }
  details.cr-disclosure > summary::before {
    content: '';
    flex: none;
    box-sizing: border-box;
    width: 0.5rem;
    height: 0.5rem;
    margin-inline: var(--cr-space-1);
    border-right: 2px solid currentColor;
    border-bottom: 2px solid currentColor;
    transform: rotate(-45deg);
    transition: transform var(--cr-transition);
  }
  /* The rotated corner points down below its box centre; lift it back to the text line. */
  details.cr-disclosure[open] > summary::before { transform: translateY(-0.125rem) rotate(45deg); }
  details.cr-disclosure[open] > summary:not([hidden]) {
    background-color: color-mix(in srgb, var(--cr-accent) 9%, transparent);
  }
  details.cr-disclosure > summary:focus-visible {
    outline: 2px solid var(--cr-field-focus-border);
    outline-offset: -2px;
  }
  @media (hover: hover) {
    details.cr-disclosure > summary:not([hidden]):hover { background-color: var(--cr-hover); }
  }
  @media (pointer: coarse) {
    details.cr-disclosure > summary:not([hidden]) { min-height: 2.75rem; }
  }
  details.cr-disclosure--compact > summary:not([hidden]) {
    min-height: 0;
    padding: 0;
    gap: var(--cr-space-1);
  }
  @media (prefers-reduced-motion: reduce) {
    details.cr-disclosure > summary:not([hidden]),
    details.cr-disclosure > summary::before { transition: none; }
  }
`;

export function installDisclosureStyles(doc) {
  const sheet = disclosureStyles.styleSheet;
  if (sheet && 'adoptedStyleSheets' in doc) {
    if (!doc.adoptedStyleSheets.includes(sheet)) doc.adoptedStyleSheets = [...doc.adoptedStyleSheets, sheet];
  } else {
    const style = doc.createElement('style');
    style.textContent = disclosureStyles.cssText;
    doc.head.append(style);
  }
}
