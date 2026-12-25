import { css } from 'lit';

export const actionHeaderStyles = css`
  :host { white-space: normal; overflow-wrap: anywhere; }
  .head, .bar {
    display: flex;
    align-items: center;
    gap: var(--cr-space-2);
    min-width: 0;
    padding: var(--cr-space-2);
    background: color-mix(in srgb, var(--cr-accent) 10%, var(--cr-surface));
  }
  .head {
    position: sticky;
    top: var(--cr-notices-bottom, 0px);
    z-index: 1;
    flex-wrap: wrap;
    justify-content: space-between;
    margin: calc(-1 * var(--cr-space-3)) calc(-1 * var(--cr-space-3)) var(--cr-space-2);
    border-radius: var(--cr-radius-lg) var(--cr-radius-lg) 0 0;
    border-bottom: 1px solid var(--cr-border-strong);
  }
  .title {
    box-sizing: border-box;
    min-width: 0;
    max-width: 100%;
    margin: 0;
    padding: 0.12rem 0.38rem;
    border-radius: var(--cr-radius-sm);
    background: var(--cr-info-bg);
    color: var(--cr-info);
    font-size: var(--cr-font-size-xs);
    font-weight: 600;
    overflow-wrap: anywhere;
  }
`;
