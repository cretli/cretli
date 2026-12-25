import { css } from 'lit';

export const choiceListStyles = css`
    .cr-choice-list {
      display: flex;
      flex-direction: column;
      gap: var(--cr-space-2);
    }
    .cr-choice-item {
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      gap: 0.2rem;
      width: 100%;
      box-sizing: border-box;
      margin: 0;
      padding: var(--cr-space-2) var(--cr-space-3);
      text-align: left;
      cursor: pointer;
      font-family: var(--cr-font-ui);
      color: var(--cr-text);
      background: var(--cr-field-bg);
      border: 1px solid var(--cr-field-border);
      border-radius: var(--cr-radius-sm);
      transition: background var(--cr-transition), border-color var(--cr-transition);
    }
    .cr-choice-item:hover,
    .cr-choice-item:focus-visible {
      background: var(--cr-hover);
      border-color: var(--cr-border-strong);
      outline: none;
    }
    .cr-choice-item:focus-visible {
      border-color: var(--cr-input-focus-border);
      box-shadow: 0 0 0 2px var(--cr-focus-ring);
    }
    .cr-choice-item[data-variant='primary'] {
      background: var(--cr-primary);
      color: var(--cr-text-inverse);
      border-color: var(--cr-primary-hover);
    }
    .cr-choice-item[data-variant='primary']:hover,
    .cr-choice-item[data-variant='primary']:focus-visible {
      background: var(--cr-primary-hover);
    }
    .cr-choice-item[data-variant='danger'] {
      background: var(--cr-danger-bg);
      color: var(--cr-danger-text);
      border-color: var(--cr-danger-border);
    }
    .cr-choice-item[data-variant='danger']:hover,
    .cr-choice-item[data-variant='danger']:focus-visible {
      background: var(--cr-danger-hover);
    }
    .cr-choice-item-label {
      font-size: var(--cr-font-size-legacy-09);
      font-weight: 600;
    }
    .cr-choice-item-hint {
      font-size: var(--cr-font-size-legacy-078);
      font-weight: 400;
      opacity: 0.85;
      line-height: 1.35;
      white-space: normal;
    }
`;
