import { css } from 'lit';

// Keep the original article, section or details element and its native semantics.
export const cardSurface = css`
  box-sizing: border-box;
  min-width: 0;
  border: 1px solid var(--cr-border);
  border-radius: var(--cr-radius-md);
  background: var(--cr-surface);
  color: var(--cr-text);
`;

export const cardBody = css`
  display: flex;
  flex-direction: column;
  gap: var(--cr-space-2);
  min-width: 0;
`;

/** Header, title, actions and secondary text of every card; the single source for chat widgets. */
export const cardContentStyles = css`
  .head, .actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--cr-space-1) var(--cr-space-2);
    min-width: 0;
  }
  .head .title { flex: 1 1 10rem; }
  .title {
    min-width: 0;
    overflow-wrap: anywhere;
    color: var(--cr-text);
    font-size: var(--cr-font-size-md);
    line-height: 1.4;
    font-weight: 600;
  }
  .muted { color: var(--cr-text-muted); }
`;
