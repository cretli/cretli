import { projectTodoPicker } from './projectTodoPicker.js';
import { LitElement, html, nothing } from 'lit';
import '../../components/ui/cr-bar-button.js';
import '../../components/ui/cr-bar-textarea.js';
import '../../components/ui/cr-countdown-bar.js';
import '../../components/ui/cr-collapsible.js';
import { getCurrentLang, t } from '../../i18n/index.js';
import { DISMISS_OPTION_ID, OTHER_OPTION_ID, canAbandonQuestion, formatDecisionTimestamp } from './decisionLogic.js';
import { decisionEvidenceStyles, renderEvidence } from './decisionEvidence.js';
import { decisionDeckStyles } from './decisionDeckStyles.js';
import { decisionProjectStyles, renderDecisionProject } from './decisionProject.js';
import { decisionOptionStyles, renderDecisionOptions, renderDecisionOther } from './decisionOptions.js';
import { decisionExplainStyles, renderDecisionExplanation, requestDecisionExplanation } from './decisionExplain.js';
import {
  classifyDeckOptions,
  computeDragTransform,
  extractDeckContextFallback,
  extractDeckMedia,
  isDuplicateSummary,
  orderDeckCards,
  parseDeckSummary,
  resolveSwipeCommit,
} from './decisionDeckModel.js';
import { decisionContextStyles, renderDecisionContext } from '../chat/widgets/decision/decisionContextView.js';

const SWIPE_THRESHOLD_PX = 90;
const FLY_OUT_MS = 220;

/**
 * Tinder-style swipe deck for the Decisions panel.
 * Shows one decision at a time with explanation, structured context, on-demand AI summary,
 * proposed solution, optional screenshot gallery, and either left/right swipe (for 2-option
 * decisions) or a tappable option list (for 3+ option decisions).
 *
 * All resolutions flow through the host (`CrDecisionStack` / `DecisionCardHostMixin`),
 * preserving the 5-second undo queue and the single human-session POST path.
 */
class CrDecisionDeck extends LitElement {
  /** @type {import('lit').PropertyDeclarations} */
  static properties = {
    cards: { attribute: false },
    host: { attribute: false },
    pending: { attribute: false },
    sending: { attribute: false },
    explanations: { attribute: false },
    sortMode: { type: String },
    fullscreen: { type: Boolean, reflect: true },
    dragX: { state: true },
    dragging: { state: true },
    flyDirection: { state: true },
    skippedIds: { state: true },
    mediaIndex: { state: true },
    showEvidence: { state: true },
  };

  static styles = [decisionOptionStyles, decisionEvidenceStyles, ...decisionExplainStyles, decisionProjectStyles, decisionDeckStyles, decisionContextStyles];

  constructor() {
    super();
    this.cards = [];
    this.host = null;
    this.fullscreen = false;
    this.dragX = 0;
    this.dragging = false;
    /** @type {'' | 'left' | 'right' | 'skip'} */
    this.flyDirection = '';
    /** @type {Array<string>} */
    this.skippedIds = [];
    this.mediaIndex = 0;
    this.showEvidence = false;
    this.activeCardId = '';
    this.dragState = null;
    this.flyTimer = null;
    this.onWindowKeyDown = (event) => this.handleKeyDown(event);
  }

  connectedCallback() {
    super.connectedCallback();
    window.addEventListener('keydown', this.onWindowKeyDown);
  }

  disconnectedCallback() {
    window.removeEventListener('keydown', this.onWindowKeyDown);
    if (this.flyTimer) clearTimeout(this.flyTimer);
    super.disconnectedCallback();
  }

  /**
   * Ordered pending cards without the ones whose answer is queued (undo window) or in flight.
   * The card on screen stays on top until it is answered or skipped.
   */
  get deckCards() {
    const available = (Array.isArray(this.cards) ? this.cards : [])
      .filter((card) => !this.host?.isAnswerInProgress?.(card.id));
    return orderDeckCards(available, this.skippedIds, Date.now(), this.sortMode || 'priority', this.activeCardId);
  }

  resetCardView() {
    this.mediaIndex = 0;
    this.showEvidence = false;
    this.dragX = 0;
    this.dragging = false;
  }

  /** @param {Map<string, unknown>} changed */
  willUpdate(changed) {
    // An explicit sort change re-orders the deck from scratch instead of keeping the current card.
    if (changed.has('sortMode') && changed.get('sortMode') !== undefined) this.activeCardId = '';
    const top = this.deckCards[0];
    const nextId = top?.id || '';
    if (nextId !== this.activeCardId) {
      this.activeCardId = nextId;
      this.resetCardView();
      if (top && this.host) {
        // Record when the human started viewing the full deck card so `detailsOpened` / `openedMs` are accurate.
        this.host.opened = this.host.opened || new Map();
        if (!this.host.opened.has(top.id)) this.host.opened.set(top.id, Date.now());
      }
    }
  }

  /** @param {KeyboardEvent} event */
  handleKeyDown(event) {
    if (event.key === 'Escape' && this.fullscreen) {
      event.preventDefault();
      this.fullscreen = false;
      return;
    }
    if (this.flyDirection) return;
    const target = /** @type {HTMLElement | null} */ (event.composedPath?.()[0] || event.target);
    if (target && (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT' || target.isContentEditable)) return;
    if ((event.key === 'f' || event.key === 'F') && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      this.toggleFullscreen();
      return;
    }
    const card = this.deckCards[0];
    if (!card) return;
    const classified = classifyDeckOptions(card);
    if (event.key === 'ArrowRight' && classified.mode === 'binary' && classified.rightOption) {
      event.preventDefault();
      this.commitChoice(card, classified.rightOption.id, 'right');
    } else if (event.key === 'ArrowLeft' && classified.mode === 'binary' && classified.leftOption) {
      event.preventDefault();
      this.commitChoice(card, classified.leftOption.id, 'left');
    } else if (event.key === 'ArrowDown' && this.deckCards.length > 1) {
      event.preventDefault();
      this.skipCurrent(card);
    }
  }

  toggleFullscreen() {
    this.fullscreen = !this.fullscreen;
  }

  /** @param {PointerEvent} event @param {Record<string, any>} card @param {boolean} isBinary */
  onCardPointerDown(event, card, isBinary) {
    if (!isBinary || this.flyDirection || event.button !== 0) return;
    const target = /** @type {HTMLElement | null} */ (event.target);
    if (target?.closest('button, a, summary, details, textarea, cr-bar-textarea, cr-bar-button, cr-collapsible, input')) return;
    this.dragState = {
      cardId: card.id,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      lastTime: Date.now(),
      velocityX: 0,
      locked: /** @type {'' | 'horizontal' | 'vertical'} */ (''),
    };
  }

  /** @param {PointerEvent} event */
  onCardPointerMove(event) {
    const state = this.dragState;
    if (!state || state.pointerId !== event.pointerId) return;
    const dx = event.clientX - state.startX;
    const dy = event.clientY - state.startY;
    if (!state.locked) {
      if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
      state.locked = Math.abs(dx) > Math.abs(dy) ? 'horizontal' : 'vertical';
      if (state.locked === 'horizontal') {
        this.dragging = true;
        /** @type {HTMLElement} */ (event.currentTarget).setPointerCapture?.(event.pointerId);
      }
    }
    if (state.locked !== 'horizontal') return;
    const now = Date.now();
    const dt = Math.max(1, now - state.lastTime);
    state.velocityX = (event.clientX - state.lastX) / dt;
    state.lastX = event.clientX;
    state.lastTime = now;
    this.dragX = dx;
  }

  /** @param {PointerEvent} event @param {Record<string, any>} card @param {ReturnType<typeof classifyDeckOptions>} classified */
  onCardPointerUp(event, card, classified) {
    const state = this.dragState;
    this.dragState = null;
    if (!state || state.pointerId !== event.pointerId) return;
    const wasHorizontal = state.locked === 'horizontal';
    this.dragging = false;
    if (!wasHorizontal) { this.dragX = 0; return; }
    const dx = event.clientX - state.startX;
    const dy = event.clientY - state.startY;
    const direction = resolveSwipeCommit({ dx, dy, velocityX: state.velocityX, threshold: SWIPE_THRESHOLD_PX });
    if (direction === 'right' && classified.rightOption) {
      this.commitChoice(card, classified.rightOption.id, 'right');
      return;
    }
    if (direction === 'left' && classified.leftOption) {
      this.commitChoice(card, classified.leftOption.id, 'left');
      return;
    }
    this.dragX = 0;
  }

  onCardPointerCancel() {
    this.dragState = null;
    this.dragging = false;
    this.dragX = 0;
  }

  /**
   * Animates the card off-screen and enqueues the decision through the shared host undo queue.
   *
   * @param {Record<string, any>} card
   * @param {string} optionId
   * @param {'left' | 'right' | 'skip'} direction
   * @param {string} [reason]
   */
  commitChoice(card, optionId, direction, reason = '') {
    if (!card || !optionId || this.flyDirection) return;
    this.dragging = false;
    const { selectedTodoId } = projectTodoPicker(this, card);
    this.flyDirection = direction;
    if (this.flyTimer) clearTimeout(this.flyTimer);
    this.flyTimer = setTimeout(() => {
      this.flyTimer = null;
      this.flyDirection = '';
      this.dragX = 0;
      // Pass gesture=false: the human reviewed the full card in deck mode and can still undo for 5s.
      this.host?.select(card, optionId, reason, false, selectedTodoId);
      this.requestUpdate();
    }, FLY_OUT_MS);
  }

  /**
   * Sends the ticked options of a multiple-choice card with the same fly-out as a single choice.
   *
   * @param {Record<string, any>} card
   * @param {string[]} optionIds
   */
  commitMany(card, optionIds) {
    if (!card || !optionIds.length || this.flyDirection) return;
    this.dragging = false;
    this.flyDirection = 'right';
    if (this.flyTimer) clearTimeout(this.flyTimer);
    this.flyTimer = setTimeout(() => {
      this.flyTimer = null;
      this.flyDirection = '';
      this.dragX = 0;
      this.host?.selectMany(card, optionIds);
      this.requestUpdate();
    }, FLY_OUT_MS);
  }

  /** Moves the current card to the back of the deck without deciding it. */
  skipCurrent(card) {
    if (!card || this.flyDirection || this.deckCards.length <= 1) return;
    this.dragging = false;
    this.flyDirection = 'skip';
    if (this.flyTimer) clearTimeout(this.flyTimer);
    this.flyTimer = setTimeout(() => {
      this.flyTimer = null;
      this.flyDirection = '';
      this.dragX = 0;
      // Unpin first, otherwise the skipped card would stay on top.
      this.activeCardId = '';
      this.skippedIds = [...this.skippedIds.filter((id) => id !== card.id), card.id];
    }, FLY_OUT_MS);
  }

  kindLabel(kind) {
    const key = `decisions.deck.kind.${kind}`;
    const label = t(key);
    return label === key ? String(kind || '') : label;
  }

  renderUndoBar() {
    const pendingEntries = this.host?.pending ? [...this.host.pending.values()] : [];
    if (!pendingEntries.length) return nothing;
    const latest = pendingEntries[pendingEntries.length - 1];
    const chosen = latest.optionId === DISMISS_OPTION_ID ? t('decisions.abandon') : latest.card?.options?.find((opt) => opt.id === latest.optionId)?.label || latest.optionId;
    const summary = latest.card?.title ? `${chosen} · ${latest.card.title}` : chosen;
    return html`<div class="deck-undo-bar" data-deck-undo-bar>
      <cr-countdown-bar
        data-deck-undo
        .durationMs=${latest.delay || 5000}
        .startedAt=${latest.enqueuedAt || 0}
        .secondsTemplate=${t('decisions.waitingCountdown')}
        .summary=${summary}
        .actionLabel=${t('decisions.undo')}
        .secondaryLabel=${t('decisions.sendNow')}
        @cr-secondary-action=${() => {
          this.host?.sendNow(latest.card.id);
          this.requestUpdate();
        }}
        @cr-action=${() => {
          this.host?.undo(latest.card.id);
          this.skippedIds = this.skippedIds.filter((id) => id !== latest.card.id);
          // The undone card comes back on top, where the human just left it.
          this.activeCardId = latest.card.id;
          this.resetCardView();
          this.requestUpdate();
        }}
      ></cr-countdown-bar>
    </div>`;
  }

  /** @param {Record<string, any>} card @param {string} optionId */
  optionLabelFor(card, optionId) {
    if (!optionId) return '';
    return card?.options?.find((opt) => opt.id === optionId)?.label || optionId;
  }

  /** @param {Array<{ url: string, label: string, caption: string, optionId?: string }>} images @param {Record<string, any>} card */
  renderMedia(images, card) {
    if (!images.length) return nothing;
    const index = Math.min(this.mediaIndex, images.length - 1);
    const current = images[index];
    const optLabel = this.optionLabelFor(card, current.optionId || '');
    return html`<div class="deck-media" data-deck-media>
      ${images.length > 1 ? html`<div class="deck-media-bars">
        ${images.map((_, idx) => html`<button type="button" class=${`deck-media-bar${idx === index ? ' active' : ''}`}
          aria-label=${`${idx + 1} / ${images.length}`} @click=${() => { this.mediaIndex = idx; }}></button>`)}
      </div>` : nothing}
      <div class="deck-media-frame">
        <img src=${current.url} alt=${current.label || t('decisions.screenshot')}
          title=${t('decisions.deck.zoomScreenshot')}
          @click=${() => this.openLightbox(images, index, card)}>
        ${optLabel ? html`<span class="deck-media-option-badge" data-deck-media-option=${current.optionId}>${t('decisions.deck.optionPreview', { label: optLabel })}</span>` : nothing}
      </div>
      <div class="deck-media-caption">
        <span>${current.caption || current.label || t('decisions.screenshot')}</span>
        <div class="deck-media-nav">
          ${images.length > 1 ? html`
            <cr-bar-button ?disabled=${index <= 0} @click=${() => { this.mediaIndex = Math.max(0, index - 1); }}>‹</cr-bar-button>
            <cr-bar-button ?disabled=${index >= images.length - 1} @click=${() => { this.mediaIndex = Math.min(images.length - 1, index + 1); }}>›</cr-bar-button>
          ` : nothing}
        </div>
      </div>
      ${images.length > 1 ? html`<div class="deck-media-tabs">
        ${images.map((img, idx) => {
          const tabLabel = this.optionLabelFor(card, img.optionId || '') || img.label || `${idx + 1}`;
          return html`<button type="button" class=${`deck-media-tab${idx === index ? ' active' : ''}`}
            @click=${() => { this.mediaIndex = idx; }}>${tabLabel}</button>`;
        })}
      </div>` : nothing}
    </div>`;
  }

  /** @param {Array<{ url: string, label: string, caption: string, optionId?: string }>} images @param {number} index @param {Record<string, any>} card */
  openLightbox(images, index, card) {
    const gallery = images.map((img) => {
      const optLabel = this.optionLabelFor(card, img.optionId || '');
      const label = optLabel ? t('decisions.deck.optionPreview', { label: optLabel }) : (img.label || t('decisions.screenshot'));
      return { href: img.url, caption: [label, img.caption].filter((part, i, all) => part && all.indexOf(part) === i).join(' — ') };
    });
    void import('../chat/history/services/inlineImages.js')
      .then((mod) => mod.openSdkImageLightbox(images[index].url, gallery[index].caption, { gallery, index }))
      .catch(() => { window.open(images[index].url, '_blank', 'noopener'); });
  }

  /** @param {Record<string, any>} card */
  renderContext(card) {
    if (['chat_send', 'project_todo_start'].includes(card.kind)) return html`<section class="deck-section" data-deck-section="context">
      <h4 class="deck-section-label">${t('decisions.deck.context')}</h4>
      <p>${card.summary}</p>
    </section>`;
    const parsed = parseDeckSummary(card.summary);
    if (parsed.structured) {
      return html`<section class="deck-section" data-deck-section="context">
        <h4 class="deck-section-label">${t('decisions.deck.context')}</h4>
        <div class="deck-context-grid">
          ${parsed.sections.map((section) => html`<div class=${`deck-context-item ${section.key}`}>
            <span class="deck-context-item-label">${t(`decisions.deck.contextSection.${section.key}`)}</span>
            <p>${section.text}</p>
          </div>`)}
        </div>
      </section>`;
    }
    const text = isDuplicateSummary(card.title, parsed.text) ? extractDeckContextFallback(card) : parsed.text;
    if (!text) return nothing;
    return html`<section class="deck-section" data-deck-section="context">
      <h4 class="deck-section-label">${t('decisions.deck.context')}</h4>
      <p>${text}</p>
    </section>`;
  }

  /** @param {Record<string, any>} card */
  renderAiSection(card) {
    const hasExplanation = Boolean(this.host?.explanations?.[card.id]);
    return html`<section class="deck-section ai" data-deck-section="ai">
      <div class="deck-section-head">
        <h4 class="deck-section-label">${t('decisions.deck.aiSummary')}</h4>
        <cr-bar-button data-decision-explain-toggle
          aria-expanded=${hasExplanation ? 'true' : 'false'}
          @click=${() => {
            if (hasExplanation && !this.host.explanations[card.id].loading) {
              const next = { ...this.host.explanations };
              delete next[card.id];
              this.host.explanations = next;
              this.host.requestUpdate();
              this.requestUpdate();
            } else {
              void requestDecisionExplanation(this.host, card).then(() => this.requestUpdate());
              this.requestUpdate();
            }
          }}>${hasExplanation ? t('decisions.explain.hide') : t('decisions.explain.button')}</cr-bar-button>
      </div>
      ${hasExplanation ? renderDecisionExplanation(this.host, card) : nothing}
    </section>`;
  }

  /** @param {Record<string, any>} card @param {ReturnType<typeof classifyDeckOptions>} classified */
  renderProposedSolution(card, classified) {
    const rec = classified.recommendedOption;
    if (!rec) return nothing;
    return html`<section class="deck-section proposal" data-deck-section="proposal">
      <h4 class="deck-section-label">${t('decisions.deck.proposal')}</h4>
      <div class="deck-proposal-title">
        <span>${rec.label}</span>
        <span class="deck-rec-pill">${t('decisions.option.recommendedBadge')}</span>
      </div>
      ${rec.effect ? html`<p class="deck-proposal-effect">${rec.effect}</p>` : nothing}
      ${rec.continuation ? html`<p class="deck-meta">${t(`decisions.option.continuation.${rec.continuation}`)}</p>` : nothing}
      ${classified.mode === 'binary' && classified.leftOption ? html`<div class="deck-swipe-legend">
        <div class="deck-legend-side left">
          <span class="deck-legend-dir">← ${t('decisions.deck.swipeLeft')}</span>
          <span class="deck-legend-label">${classified.leftOption.label}</span>
        </div>
        <div class="deck-legend-side right">
          <span class="deck-legend-dir">${t('decisions.deck.swipeRight')} →</span>
          <span class="deck-legend-label">${classified.rightOption.label}</span>
        </div>
      </div>` : nothing}
    </section>`;
  }

  /** @param {Record<string, any>} card @param {ReturnType<typeof classifyDeckOptions>} classified */
  renderMultiOptions(card, classified) {
    if (classified.mode !== 'list') return nothing;
    const picker = projectTodoPicker(this, card);
    return html`<section class="deck-section" data-deck-section="options">
      <h4 class="deck-section-label">${t('decisions.deck.chooseOption')}</h4>
      ${picker.view}
      ${renderDecisionOptions({
        disabledOption: picker.required ? 'start' : undefined,
        options: classified.allOptions, recommended: card.recommended,
        onSelect: (optionId) => this.commitChoice(card, optionId, 'right'),
        multi: card.multiple === true && this.host ? {
          selected: this.host.multiPicks?.get(card.id) || [],
          onToggle: (optionId) => { this.host.toggleMultiPick(card, optionId); this.requestUpdate(); },
          onSubmit: (optionIds) => this.commitMany(card, optionIds),
        } : null,
      })}
    </section>`;
  }

  render() {
    const ordered = this.deckCards;
    const total = ordered.length;
    const card = ordered[0] || null;
    const second = ordered[1] || null;
    const third = ordered[2] || null;

    if (!card) {
      return html`<div class="deck-shell" data-decision-deck>
        ${this.fullscreen ? html`<div class="deck-topbar">
          <span class="deck-counter">${t('decisions.deck.title')}</span>
          <cr-bar-button data-deck-fullscreen-toggle
            aria-pressed="true" @click=${() => this.toggleFullscreen()}>${t('decisions.deck.exitFullscreen')}</cr-bar-button>
        </div>` : nothing}
        ${this.renderUndoBar()}
        <div class="deck-empty">
          <h3>${t('decisions.deck.emptyTitle')}</h3>
          <p>${t('decisions.empty')}</p>
        </div>
      </div>`;
    }

    const classified = classifyDeckOptions(card);
    const isBinary = classified.mode === 'binary';
    const media = extractDeckMedia(card.evidence);
    const drag = computeDragTransform(this.dragX, SWIPE_THRESHOLD_PX);
    const cardStyle = this.dragX ? `transform: translateX(${drag.translateX}px) rotate(${drag.rotateDeg.toFixed(2)}deg);` : '';
    const peekStyle = `transform: scale(${drag.nextScale.toFixed(3)}) translateY(${drag.nextTranslateY.toFixed(1)}px);`;
    const flyClass = this.flyDirection ? ` fly-${this.flyDirection}` : '';
    const hasExplanationBlock = Boolean(card.why || (card.kind === 'needs_human' && card.question));

    return html`<div class="deck-shell" data-decision-deck>
      <div class="deck-topbar">
        <span class="deck-counter">
          <span>${t('decisions.deck.title')}</span>
          <span class="deck-counter-pill" data-deck-counter>1 / ${total}</span>
        </span>
        <span class="deck-topbar-right">
          ${total > 1 ? html`<span>${t('decisions.deck.remaining', { count: total - 1 })}</span>` : nothing}
          <cr-bar-button data-deck-fullscreen-toggle
            aria-pressed=${this.fullscreen ? 'true' : 'false'}
            @click=${() => this.toggleFullscreen()}>${this.fullscreen ? t('decisions.deck.exitFullscreen') : t('decisions.deck.fullscreen')}</cr-bar-button>
        </span>
      </div>

      <div class="deck-stage">
        ${third ? html`<div class="deck-peek second" aria-hidden="true"></div>` : nothing}
        ${second ? html`<div class="deck-peek first" style=${peekStyle} aria-hidden="true">
          <p class="deck-peek-title">${second.title}</p>
        </div>` : nothing}

        <article
          class=${`deck-card${isBinary ? ' binary' : ''}${this.dragging ? ' dragging' : ''}${flyClass}`}
          style=${cardStyle}
          data-card-id=${card.id}
          data-deck-mode=${classified.mode}
          data-risk=${card.risk || ''}
          @pointerdown=${(event) => this.onCardPointerDown(event, card, isBinary)}
          @pointermove=${(event) => this.onCardPointerMove(event)}
          @pointerup=${(event) => this.onCardPointerUp(event, card, classified)}
          @pointercancel=${() => this.onCardPointerCancel()}>

          ${isBinary && drag.rightOpacity > 0 ? html`<div class="deck-stamp right" style=${`opacity: ${drag.rightOpacity.toFixed(2)}`}>${classified.rightOption.label}</div>` : nothing}
          ${isBinary && drag.leftOpacity > 0 ? html`<div class="deck-stamp left" style=${`opacity: ${drag.leftOpacity.toFixed(2)}`}>${classified.leftOption.label}</div>` : nothing}

          ${this.renderMedia(media.images, card)}

          <div class="deck-body">
            <div class="deck-badges">
              ${renderDecisionProject(card, 'deck-badge project')}
              ${card.kind ? html`<span class="deck-badge kind">${this.kindLabel(card.kind)}</span>` : nothing}
              ${(() => { const created = formatDecisionTimestamp(card.createdAt, { locale: getCurrentLang() }); return created.label ? html`<time class="deck-badge" datetime=${card.createdAt || ''} title=${created.title} data-decision-created-at>${created.label}</time>` : nothing; })()}
              ${card.risk === 'high' ? html`<span class="deck-badge risk-high">${t('decisions.deck.riskHigh')}</span>` : nothing}
              ${card.risk === 'medium' ? html`<span class="deck-badge risk-medium">${t('decisions.deck.riskMedium')}</span>` : nothing}
            </div>

            <h3 class="deck-title">${card.title}</h3>
            ${card.todos?.length ? html`<p class="deck-meta">${card.todos.map((todo) => todo.title || todo.id).join(', ')}</p>` : nothing}

            ${hasExplanationBlock ? html`<section class="deck-section" data-deck-section="explanation">
              <h4 class="deck-section-label">${t('decisions.deck.explanation')}</h4>
              ${card.kind === 'needs_human' && card.question ? html`<p>${card.question}</p>` : nothing}
              ${card.why ? html`<p>${card.why}</p>` : nothing}
            </section>` : nothing}

            ${this.renderContext(card)}
            ${renderDecisionContext(card)}
            ${this.renderAiSection(card)}
            ${this.renderProposedSolution(card, classified)}
            ${this.renderMultiOptions(card, classified)}

            <div class="deck-extras">
              ${media.rest.length || card.subject?.chatId ? html`<cr-collapsible class="deck-details" data-deck-details ?open=${this.showEvidence}
                @cr-collapsible-toggle=${(e) => { this.showEvidence = Boolean(e.detail?.open); }}>
                <span slot="heading">${t('decisions.details')}${media.rest.length ? ` (${media.rest.length})` : ''}</span>
                <div class="deck-evidence-list">
                  ${card.subject?.chatId ? html`<a href=${`/chat?chat=${encodeURIComponent(card.subject.chatId)}`}>${t('decisions.openChat')}</a>` : nothing}
                  ${media.rest.map((item) => renderEvidence(item))}
                </div>
              </cr-collapsible>` : nothing}

              ${card.otherOption !== null ? renderDecisionOther({
                id: `deck-other-${card.id}`, value: this.host?.readDraft(card) || '',
                onInput: (value) => this.host?.saveDraft(card, value),
                onSend: (value) => this.commitChoice(card, OTHER_OPTION_ID, 'right', value),
              }) : nothing}

              ${canAbandonQuestion(card) ? html`<cr-bar-button data-decision-abandon title=${t('decisions.abandonHint')} ?disabled=${Boolean(this.flyDirection)}
                @click=${() => this.commitChoice(card, DISMISS_OPTION_ID, 'left')}>${t('decisions.abandon')}</cr-bar-button>` : nothing}
            </div>
          </div>
        </article>
      </div>

      <div class="deck-actions" data-deck-actions>
        ${isBinary && classified.leftOption ? html`<div class="deck-action-slot">
          <button type="button" class="deck-action-btn reject" data-deck-action="left"
            aria-label=${classified.leftOption.label} ?disabled=${Boolean(this.flyDirection)}
            @click=${() => this.commitChoice(card, classified.leftOption.id, 'left')}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" aria-hidden="true">
              <line x1="18" y1="6" x2="6" y2="18"></line>
              <line x1="6" y1="6" x2="18" y2="18"></line>
            </svg>
          </button>
          <span class="deck-action-caption">${classified.leftOption.label}</span>
        </div>` : nothing}

        ${total > 1 ? html`<div class="deck-action-slot">
          <button type="button" class="deck-action-btn skip" data-deck-action="skip"
            aria-label=${t('decisions.deck.skip')} ?disabled=${Boolean(this.flyDirection)}
            @click=${() => this.skipCurrent(card)}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <polyline points="15 14 20 9 15 4"></polyline>
              <path d="M4 20v-7a4 4 0 0 1 4-4h12"></path>
            </svg>
          </button>
          <span class="deck-action-caption">${t('decisions.deck.skip')}</span>
        </div>` : nothing}

        ${isBinary && classified.rightOption ? html`<div class="deck-action-slot">
          <button type="button" class="deck-action-btn approve" data-deck-action="right"
            aria-label=${classified.rightOption.label} ?disabled=${Boolean(this.flyDirection)}
            @click=${() => this.commitChoice(card, classified.rightOption.id, 'right')}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <polyline points="20 6 9 17 4 12"></polyline>
            </svg>
          </button>
          <span class="deck-action-caption">${classified.rightOption.label}</span>
        </div>` : nothing}
      </div>

      ${isBinary ? html`<p class="deck-hint">${t('decisions.deck.swipeHint')}</p>` : nothing}
      ${this.renderUndoBar()}
    </div>`;
  }
}

if (!customElements.get('cr-decision-deck')) customElements.define('cr-decision-deck', CrDecisionDeck);
export { CrDecisionDeck };
