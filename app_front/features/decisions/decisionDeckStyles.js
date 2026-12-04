import { css } from 'lit';

/** Shadow styles of `cr-decision-deck`; kept apart so the component file stays small. */
export const decisionDeckStyles = css`
  :host {
    display: block;
    color: var(--cr-text);
    font-family: var(--cr-font-ui);
  }

  .deck-shell {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--cr-space-3);
    max-width: 34rem;
    margin: 0 auto;
  }

  :host([fullscreen]) .deck-shell {
    position: fixed;
    inset: 0;
    z-index: 15000;
    max-width: none;
    width: 100%;
    height: 100dvh;
    margin: 0;
    box-sizing: border-box;
    padding: max(var(--cr-space-3), env(safe-area-inset-top)) var(--cr-space-3) max(var(--cr-space-3), env(safe-area-inset-bottom));
    gap: var(--cr-space-2);
    background: var(--cr-bg);
    overflow: hidden;
    overscroll-behavior: none;
  }

  :host([fullscreen]) .deck-topbar,
  :host([fullscreen]) .deck-undo-bar,
  :host([fullscreen]) .deck-stage,
  :host([fullscreen]) .deck-actions,
  :host([fullscreen]) .deck-empty {
    max-width: 34rem;
  }

  :host([fullscreen]) .deck-stage {
    flex: 1 1 auto;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }

  :host([fullscreen]) .deck-card {
    flex: 1 1 auto;
    min-height: 0;
    height: 100%;
    display: flex;
    flex-direction: column;
    border-radius: 1rem;
  }

  :host([fullscreen]) .deck-peek {
    border-radius: 1rem;
  }

  :host([fullscreen]) .deck-media {
    flex: 0 0 auto;
  }

  :host([fullscreen]) .deck-media img {
    max-height: 36dvh;
  }

  :host([fullscreen]) .deck-body {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    -webkit-overflow-scrolling: touch;
  }

  :host([fullscreen]) .deck-actions {
    flex: 0 0 auto;
    padding: var(--cr-space-2) 0 0;
  }

  :host([fullscreen]) .deck-action-btn.reject,
  :host([fullscreen]) .deck-action-btn.approve {
    width: 4.25rem;
    height: 4.25rem;
    font-size: 1.6rem;
  }

  :host([fullscreen]) .deck-action-btn.skip {
    width: 3.25rem;
    height: 3.25rem;
    margin-top: 0.5rem;
  }

  .deck-topbar {
    width: 100%;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--cr-space-2);
    font-size: var(--cr-font-size-sm);
    color: var(--cr-text-muted);
  }

  .deck-topbar-right {
    display: inline-flex;
    align-items: center;
    gap: var(--cr-space-2);
  }

  .deck-counter {
    display: inline-flex;
    align-items: center;
    gap: var(--cr-space-2);
    font-weight: 600;
    color: var(--cr-text);
  }

  .deck-counter-pill {
    padding: 0.1rem var(--cr-space-2);
    border-radius: 999px;
    background: var(--cr-surface-2);
    border: 1px solid var(--cr-border-strong);
    font-size: var(--cr-font-size-xs);
  }

  .deck-undo-bar {
    width: 100%;
    box-sizing: border-box;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--cr-space-2);
    padding: var(--cr-space-2) var(--cr-space-3);
    background: var(--cr-surface);
    border: 1px solid var(--cr-accent);
    border-radius: var(--cr-radius-md);
    font-size: var(--cr-font-size-sm);
  }

  .deck-undo-label {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    flex: 1 1 10rem;
  }

  .deck-stage {
    position: relative;
    width: 100%;
    min-height: 20rem;
    padding-bottom: 18px;
    box-sizing: border-box;
  }

  .deck-peek {
    position: absolute;
    inset: 0 0 18px 0;
    border-radius: 1rem;
    background: var(--cr-surface-2);
    border: 1px solid var(--cr-border-strong);
    box-shadow: var(--cr-shadow-soft);
    pointer-events: none;
    transition: transform 180ms ease, opacity 180ms ease;
  }

  .deck-peek.second {
    transform: scale(0.91) translateY(20px);
    opacity: 0.48;
    z-index: 1;
  }

  .deck-peek.first {
    opacity: 0.82;
    z-index: 2;
    padding: var(--cr-space-4);
    box-sizing: border-box;
    overflow: hidden;
  }

  .deck-peek-title {
    font-size: var(--cr-font-size-md);
    font-weight: 600;
    color: var(--cr-text-muted);
    margin: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .deck-card {
    position: relative;
    z-index: 3;
    width: 100%;
    box-sizing: border-box;
    background: var(--cr-surface);
    border: 1px solid var(--cr-border-strong);
    border-top: 3px solid var(--cr-accent);
    border-radius: 1rem;
    box-shadow: var(--cr-shadow-elevated);
    overflow: hidden;
    touch-action: pan-y;
    user-select: none;
    will-change: transform;
    transition: transform 220ms cubic-bezier(0.22, 1, 0.36, 1), opacity 220ms ease;
  }

  .deck-card[data-risk="high"] {
    border-top-color: var(--cr-error);
  }

  .deck-card[data-risk="medium"] {
    border-top-color: var(--cr-warn);
  }

  .deck-card.dragging {
    transition: none;
    cursor: grabbing;
  }

  .deck-card.binary {
    cursor: grab;
  }

  .deck-card.fly-right {
    transform: translateX(135%) rotate(16deg) !important;
    opacity: 0;
  }

  .deck-card.fly-left {
    transform: translateX(-135%) rotate(-16deg) !important;
    opacity: 0;
  }

  .deck-card.fly-skip {
    transform: translateY(-28px) scale(0.94) !important;
    opacity: 0;
  }

  .deck-stamp {
    position: absolute;
    top: var(--cr-space-4);
    z-index: 6;
    padding: var(--cr-space-1) var(--cr-space-3);
    border-radius: var(--cr-radius-sm);
    border: 3px solid currentColor;
    font-size: var(--cr-font-size-lg);
    font-weight: 700;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    pointer-events: none;
    background: var(--cr-surface);
    max-width: 70%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .deck-stamp.right {
    left: var(--cr-space-4);
    color: var(--cr-success);
    transform: rotate(-10deg);
  }

  .deck-stamp.left {
    right: var(--cr-space-4);
    color: var(--cr-error);
    transform: rotate(10deg);
  }

  .deck-media {
    position: relative;
    background: var(--cr-surface-inset);
    border-bottom: 1px solid var(--cr-border);
  }

  .deck-media-bars {
    position: absolute;
    top: var(--cr-space-2);
    left: var(--cr-space-3);
    right: var(--cr-space-3);
    display: flex;
    gap: var(--cr-space-1);
    z-index: 2;
  }

  .deck-media-bar {
    flex: 1 1 0;
    height: 3px;
    border-radius: 2px;
    background: var(--cr-border-strong);
    border: 0;
    padding: 0;
    cursor: pointer;
  }

  .deck-media-bar.active {
    background: var(--cr-accent);
  }

  .deck-media img {
    display: block;
    width: 100%;
    max-height: 16rem;
    object-fit: contain;
    background: var(--cr-surface-inset);
    cursor: zoom-in;
  }

  .deck-media-option-badge {
    position: absolute;
    left: var(--cr-space-3);
    bottom: var(--cr-space-2);
    z-index: 2;
    padding: 0.15rem var(--cr-space-2);
    border-radius: var(--cr-radius-sm);
    background: var(--cr-overlay-surface);
    border: 1px solid var(--cr-accent);
    color: var(--cr-text-strong);
    font-size: var(--cr-font-size-xs);
    font-weight: 600;
  }

  .deck-media-frame {
    position: relative;
  }

  .deck-media-tabs {
    display: flex;
    flex-wrap: wrap;
    gap: var(--cr-space-1);
    padding: 0 var(--cr-space-3) var(--cr-space-2);
  }

  .deck-media-tab {
    min-height: 1.6rem;
    padding: 0 var(--cr-space-2);
    border-radius: 999px;
    border: 1px solid var(--cr-border-strong);
    background: var(--cr-bg);
    color: var(--cr-text-muted);
    font: inherit;
    font-size: var(--cr-font-size-xs);
    font-weight: 600;
    cursor: pointer;
  }

  .deck-media-tab.active {
    background: var(--cr-primary);
    border-color: var(--cr-accent);
    color: var(--cr-text-strong);
  }

  .deck-lightbox {
    position: fixed;
    inset: 0;
    z-index: 16000;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: var(--cr-space-3);
    padding: var(--cr-space-4);
    background: var(--cr-overlay-strong);
    box-sizing: border-box;
  }

  .deck-lightbox-head {
    width: 100%;
    max-width: 64rem;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--cr-space-2);
    color: var(--cr-text-strong);
    font-size: var(--cr-font-size-sm);
  }

  .deck-lightbox img {
    max-width: 100%;
    max-height: 78dvh;
    object-fit: contain;
    border-radius: var(--cr-radius-md);
    border: 1px solid var(--cr-border-strong);
    background: var(--cr-surface-inset);
  }

  .deck-lightbox-foot {
    display: flex;
    align-items: center;
    gap: var(--cr-space-2);
    color: var(--cr-text-muted);
    font-size: var(--cr-font-size-sm);
  }

  .deck-media-caption {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--cr-space-2);
    padding: var(--cr-space-2) var(--cr-space-3);
    font-size: var(--cr-font-size-xs);
    color: var(--cr-text-muted);
  }

  .deck-media-nav {
    display: flex;
    gap: var(--cr-space-1);
  }

  .deck-body {
    padding: var(--cr-space-4);
    display: flex;
    flex-direction: column;
    gap: var(--cr-space-3);
    user-select: text;
  }

  .deck-badges {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--cr-space-1);
  }

  .deck-badge {
    display: inline-flex;
    align-items: center;
    padding: 0.1rem var(--cr-space-2);
    border-radius: var(--cr-radius-sm);
    font-size: var(--cr-font-size-xs);
    font-weight: 600;
    border: 1px solid var(--cr-border-strong);
    background: var(--cr-bg);
    color: var(--cr-text-muted);
  }

  .deck-badge.kind {
    color: var(--cr-info);
    border-color: var(--cr-info-border);
    background: var(--cr-info-bg);
  }

  .deck-badge.risk-high {
    color: var(--cr-error);
    border-color: var(--cr-error-border);
    background: var(--cr-error-bg);
  }

  .deck-badge.risk-medium {
    color: var(--cr-warn);
    border-color: var(--cr-warn-border);
    background: var(--cr-warn-bg);
  }

  .deck-title {
    margin: 0;
    font-size: var(--cr-font-size-xl);
    line-height: 1.25;
    color: var(--cr-text-strong);
    overflow-wrap: anywhere;
  }

  .deck-meta {
    margin: 0;
    font-size: var(--cr-font-size-sm);
    color: var(--cr-text-muted);
    overflow-wrap: anywhere;
  }

  .deck-section {
    display: flex;
    flex-direction: column;
    gap: var(--cr-space-1);
    padding: var(--cr-space-2) var(--cr-space-3);
    border-radius: var(--cr-radius-md);
    background: var(--cr-surface-translucent);
    border-inline-start: 2px solid var(--cr-border-strong);
  }

  .deck-section.proposal {
    padding: var(--cr-space-3);
    border: 1px solid var(--cr-info-border);
    background: var(--cr-info-bg);
  }

  .deck-section.ai {
    padding: var(--cr-space-2) var(--cr-space-3);
    border: 1px solid var(--cr-border);
    background: var(--cr-bg);
  }

  .deck-section-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--cr-space-2);
  }

  .deck-section-label {
    margin: 0;
    font-size: var(--cr-font-size-xs);
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--cr-text-muted);
  }

  .deck-section.proposal .deck-section-label {
    color: var(--cr-info);
  }

  .deck-section p {
    margin: 0;
    font-size: var(--cr-font-size-md);
    line-height: 1.45;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }

  .deck-context-grid {
    display: flex;
    flex-direction: column;
    gap: var(--cr-space-2);
  }

  .deck-context-item-label {
    display: block;
    font-size: var(--cr-font-size-xs);
    font-weight: 600;
    color: var(--cr-text-muted);
    margin-bottom: 0.1rem;
  }

  .deck-context-item.risk .deck-context-item-label {
    color: var(--cr-warn);
  }

  .deck-proposal-title {
    font-size: var(--cr-font-size-md);
    font-weight: 600;
    color: var(--cr-text-strong);
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--cr-space-2);
  }

  .deck-rec-pill {
    font-size: var(--cr-font-size-xs);
    font-weight: 600;
    text-transform: uppercase;
    padding: 0 var(--cr-space-1);
    border-radius: var(--cr-radius-sm);
    border: 1px solid var(--cr-accent);
    color: var(--cr-info);
  }

  .deck-proposal-effect {
    font-size: var(--cr-font-size-sm);
    color: var(--cr-text-muted);
  }

  .deck-swipe-legend {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    gap: var(--cr-space-2);
    padding-top: var(--cr-space-1);
    border-top: 1px solid var(--cr-border);
    font-size: var(--cr-font-size-xs);
  }

  .deck-legend-side {
    display: flex;
    flex-direction: column;
    gap: 0.1rem;
    min-width: 0;
  }

  .deck-legend-side.left {
    color: var(--cr-error);
  }

  .deck-legend-side.right {
    color: var(--cr-success);
    text-align: right;
  }

  .deck-legend-dir {
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.03em;
  }

  .deck-legend-label {
    color: var(--cr-text);
    overflow-wrap: anywhere;
  }

  /* The shared options block; the deck always stacks options in one column. */
  .deck-section .decision-options {
    grid-template-columns: minmax(0, 1fr);
    margin: 0;
  }

  .deck-action-btn:focus-visible {
    outline: 2px solid var(--cr-accent);
    outline-offset: 2px;
  }

  .deck-extras {
    display: flex;
    flex-direction: column;
    gap: var(--cr-space-2);
  }

  .deck-details {
    border-color: var(--cr-border);
    background: var(--cr-bg);
    color: var(--cr-text-muted);
    font-size: var(--cr-font-size-sm);
  }

  .deck-details[open] {
    color: var(--cr-text);
  }

  .deck-extras .decision-other {
    margin: 0;
  }

  .deck-evidence-list {
    display: flex;
    flex-direction: column;
    gap: var(--cr-space-2);
    font-size: var(--cr-font-size-sm);
    overflow-wrap: anywhere;
  }

  .deck-evidence-list pre {
    white-space: pre-wrap;
    font: inherit;
    margin: var(--cr-space-1) 0 0;
  }

  .deck-evidence-list a {
    color: var(--cr-link);
  }

  .deck-actions {
    width: 100%;
    display: flex;
    align-items: flex-start;
    justify-content: center;
    gap: var(--cr-space-5);
    padding: var(--cr-space-2) 0 var(--cr-space-1);
  }

  .deck-action-slot {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--cr-space-1);
    max-width: 7.5rem;
    text-align: center;
  }

  .deck-action-btn {
    width: 3.75rem;
    height: 3.75rem;
    border-radius: 50%;
    border: 2px solid var(--cr-border-strong);
    background: var(--cr-surface);
    color: var(--cr-text);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    box-shadow: var(--cr-shadow-elevated);
    transition: transform var(--cr-transition), border-color var(--cr-transition), background var(--cr-transition);
  }

  .deck-action-btn svg {
    width: 1.5rem;
    height: 1.5rem;
    display: block;
  }

  .deck-action-btn.skip svg {
    width: 1.2rem;
    height: 1.2rem;
  }

  .deck-action-btn:hover:not([disabled]) {
    transform: scale(1.07);
  }

  .deck-action-btn:active:not([disabled]) {
    transform: scale(0.95);
  }

  .deck-action-btn.reject {
    border-color: var(--cr-error);
    color: var(--cr-error);
    background: var(--cr-error-bg);
  }

  .deck-action-btn.approve {
    border-color: var(--cr-success);
    color: var(--cr-success);
    background: var(--cr-success-bg);
  }

  .deck-action-btn.skip {
    width: 3rem;
    height: 3rem;
    margin-top: 0.375rem;
    color: var(--cr-text-muted);
  }

  .deck-action-caption {
    font-size: var(--cr-font-size-xs);
    font-weight: 600;
    color: var(--cr-text-muted);
    overflow-wrap: anywhere;
    line-height: 1.25;
  }

  .deck-hint {
    margin: 0;
    font-size: var(--cr-font-size-xs);
    color: var(--cr-text-muted);
    text-align: center;
  }

  .deck-empty {
    width: 100%;
    box-sizing: border-box;
    text-align: center;
    padding: var(--cr-space-6) var(--cr-space-4);
    background: var(--cr-surface);
    border: 1px solid var(--cr-border-strong);
    border-radius: var(--cr-radius-lg);
  }

  .deck-empty h3 {
    margin: 0 0 var(--cr-space-2);
    font-size: var(--cr-font-size-lg);
    color: var(--cr-text-strong);
  }

  .deck-empty p {
    margin: 0;
    color: var(--cr-text-muted);
    font-size: var(--cr-font-size-sm);
  }

  @media (prefers-reduced-motion: reduce) {
    .deck-card, .deck-peek, .deck-action-btn {
      transition: none;
    }
  }

  @media (max-width: 600px) {
    .deck-body {
      padding: var(--cr-space-3);
    }
    .deck-actions {
      gap: var(--cr-space-4);
    }
  }
`;
