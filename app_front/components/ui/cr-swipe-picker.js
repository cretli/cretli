/**
 * cr-swipe-picker — quick single choice from a short list (Lit, shadow DOM).
 *
 * A strip of chips with the selected one centred. Tap a chip, press Left/Right, or swipe
 * the strip sideways to step to the neighbour (with a haptic tick on touch devices).
 * Fires `cr-change` with `detail.value`.
 *
 * items: Array<{ value: string, label: string, color?: string, icon?: string, iconSrc?: string, iconInvert?: boolean }>
 * `icon` is a text glyph (emoji); `iconSrc` is an image URL such as a harness logo.
 * `icon-only` shows a slotted marker for a single item and reports vertical steps.
 */
import { LitElement, css, html, nothing } from 'lit';
import { haptic } from '../../lib/haptics.js';

/** Finger travel per vertical step. */
const VSTEP_PX = 34;
/** A header icon needs a short upward gesture to stay within the viewport. */
const ICON_VSTEP_PX = 14;
/** Finger travel per step while dragging. */
const STEP_PX = 44;
/** Release speed (px/ms) from which a swipe keeps going on its own, and from which it runs to the end. */
const FLICK_MIN_SPEED = 0.9;
const FLICK_TO_END_SPEED = 4;
/** Finger travel inside the sample window below which a release is not a flick. */
const FLICK_MIN_TRAVEL_PX = 40;
const FLICK_MIN_INTERVAL_MS = 28;
const FLICK_MAX_INTERVAL_MS = 120;
/** Quiet time after the last step before the single change event fires. */
const EMIT_SETTLE_MS = 140;
const COLORS = new Set(['red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink', 'gray']);

class CrSwipePicker extends LitElement {
  static properties = {
    items: { attribute: false },
    value: { type: String },
    label: { type: String },
    iconOnly: { type: Boolean, attribute: 'icon-only', reflect: true },
  };

  static styles = css`
    :host {
      display: block;
      max-width: 100%;
      /* Vertical drags are reported as cr-vstep, so the page must not scroll with them. */
      touch-action: none;
      user-select: none;
      -webkit-tap-highlight-color: transparent;
    }
    .strip {
      display: flex;
      gap: var(--cr-space-2);
      overflow: hidden;
      padding: var(--cr-space-1);
      border: 1px solid var(--cr-field-border);
      border-radius: var(--cr-radius-sm);
      background: var(--cr-field-bg);
    }
    .chip {
      flex: 0 0 auto;
      display: inline-flex;
      align-items: center;
      gap: var(--cr-space-2);
      height: 2.2rem;
      padding: 0 var(--cr-space-3);
      border: 1px solid transparent;
      border-radius: var(--cr-radius-sm);
      background: transparent;
      color: var(--cr-text-muted);
      font: inherit;
      font-size: var(--cr-dialog-field-size, var(--cr-font-size-md));
      cursor: pointer;
      white-space: nowrap;
      transition: background var(--cr-transition), color var(--cr-transition);
    }
    .chip[aria-selected='true'] {
      background: var(--cr-active);
      border-color: var(--cr-border-strong);
      color: var(--cr-text);
      font-weight: 500;
    }
    .chip:focus-visible {
      outline: 2px solid var(--cr-accent);
      outline-offset: -2px;
    }
    .marker {
      flex-shrink: 0;
      width: 0.7rem;
      height: 0.7rem;
      border-radius: 50%;
      border: 1px solid var(--accent, var(--cr-border-strong));
      background: var(--accent, transparent);
    }
    .marker.has-icon {
      width: auto;
      height: auto;
      border: 0;
      background: none;
      font-size: calc(var(--cr-font-size-lg) * 1.05);
      line-height: 1;
    }
    .logo {
      flex-shrink: 0;
      width: 1.1rem;
      height: 1.1rem;
      object-fit: contain;
    }
    .logo.invert {
      filter: invert(1);
    }
    :host([icon-only]) .strip {
      padding: 0; border: 0; background: transparent;
    }
    :host([icon-only]) .chip {
      width: var(--cr-control-height); height: var(--cr-control-height); padding: 0;
      justify-content: center; background: transparent; border-color: transparent; cursor: ns-resize;
    }
    :host([icon-only]) .chip:hover { background: var(--cr-hover); }
    :host([icon-only][framed]) .strip {
      padding: 2px; border: 1px solid var(--cr-field-border); background: var(--cr-field-bg);
    }
    .icon-window { position: relative; width: 100%; height: 100%; overflow: hidden; }
    .icon-current, .icon-before, .icon-after {
      position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
    }
    .icon-track { position: absolute; inset: 0; pointer-events: none; }
    .icon-track[hidden] { display: none; }
    .rolling .icon-current { visibility: hidden; }
    @media (prefers-reduced-motion: reduce) {
      .strip { scroll-behavior: auto; }
    }
  `;

  constructor() {
    super();
    /** @type {Array<{ value: string, label: string, color?: string, icon?: string, iconSrc?: string, iconInvert?: boolean }>} */
    this.items = [];
    this.value = '';
    this.label = '';
    // Icon-only consumers slot their shared marker and handle vertical steps.
    this.iconOnly = false;
    /** @type {{ from: HTMLElement, dir: number } | null} */
    this._pendingIconRoll = null;
    /** @type {{ from: HTMLElement, to: HTMLElement, dir: number } | null} */
    this._queuedIconRoll = null;
    /** @type {Animation | null} */
    this._iconAnimation = null;
    /** @type {{ x: number, y: number, lastStepX: number, lastStepY?: number, samples: Array<{ x: number, t: number }>, moved: boolean, locked: '' | 'x' | 'y' } | null} */
    this._drag = null;
    this._swiped = false;
    this._swipedTimer = 0;
    this._momentum = 0;
    this._emitTimer = 0;
    this._emittedValue = '';
    // True between a user step and its change event; outside it the host owns `value`.
    this._changePending = false;
    this._scrollTarget = 0;
    this._raf = 0;
  }

  connectedCallback() {
    super.connectedCallback();
    this._emittedValue = this.value;
    this.addEventListener('pointerdown', this._onDown);
    this.addEventListener('pointermove', this._onMove);
    this.addEventListener('pointerup', this._onUp);
    this.addEventListener('pointercancel', this._onCancel);
    this.addEventListener('keydown', this._onKey);
    this.addEventListener('click', this._onClickCapture, true);
  }

  disconnectedCallback() {
    this.removeEventListener('pointerdown', this._onDown);
    this.removeEventListener('pointermove', this._onMove);
    this.removeEventListener('pointerup', this._onUp);
    this.removeEventListener('pointercancel', this._onCancel);
    this.removeEventListener('keydown', this._onKey);
    this.removeEventListener('click', this._onClickCapture, true);
    this._stopMomentum();
    this._stopIconRoll();
    clearTimeout(this._emitTimer);
    clearTimeout(this._swipedTimer);
    if (this._raf) cancelAnimationFrame(this._raf);
    this._raf = 0;
    super.disconnectedCallback();
  }

  updated(changed) {
    if (this.iconOnly) {
      const pending = this._pendingIconRoll;
      this._pendingIconRoll = null;
      if (changed.has('value')) {
        const to = this._snapshotIcon();
        if (pending && to && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
          const roll = { ...pending, to };
          if (this._iconAnimation) this._queuedIconRoll = roll;
          else this._startIconRoll(roll);
        } else this._stopIconRoll();
      }
      return;
    }
    // Keep the selected chip centred. The strip chases its target every frame instead of
    // using CSS smooth scrolling, which restarts on each step and stutters during a fast swipe.
    const strip = this.renderRoot.querySelector('.strip');
    const chip = this.renderRoot.querySelector('.chip[aria-selected="true"]');
    if (!(strip instanceof HTMLElement) || !(chip instanceof HTMLElement)) return;
    const maxScroll = Math.max(0, strip.scrollWidth - strip.clientWidth);
    const rawTarget = chip.offsetLeft - (strip.clientWidth - chip.offsetWidth) / 2;
    this._scrollTarget = Math.min(maxScroll, Math.max(0, rawTarget));
    if (Math.abs(this._scrollTarget - strip.scrollLeft) < 0.5) {
      strip.scrollLeft = this._scrollTarget;
      return;
    }
    if (!this._raf) this._raf = requestAnimationFrame(this._chase);
  }

  _chase = () => {
    this._raf = 0;
    const strip = this.renderRoot.querySelector('.strip');
    if (!(strip instanceof HTMLElement)) return;
    const maxScroll = Math.max(0, strip.scrollWidth - strip.clientWidth);
    const target = Math.min(maxScroll, Math.max(0, this._scrollTarget));
    const before = strip.scrollLeft;
    const diff = target - before;
    if (Math.abs(diff) < 0.5) { strip.scrollLeft = target; return; }
    strip.scrollLeft = before + diff * 0.28;
    // Stop when the browser clamps scrollLeft (e.g. hidden or zero-width strip).
    if (Math.abs(strip.scrollLeft - before) < 0.01) return;
    this._raf = requestAnimationFrame(this._chase);
  };

  _stopMomentum() {
    if (this._momentum) clearTimeout(this._momentum);
    this._momentum = 0;
  }

  _onDown = (ev) => {
    if (ev.isPrimary === false || ev.button !== 0) return;
    if (this.iconOnly) {
      try { this.setPointerCapture(ev.pointerId); } catch (_) { /* Capture is optional. */ }
    }
    this._stopMomentum();
    this._drag = { x: ev.clientX, y: ev.clientY, lastStepX: ev.clientX, samples: [{ x: ev.clientX, t: ev.timeStamp }], moved: false, locked: '' };
    this._swiped = false;
    clearTimeout(this._swipedTimer);
  };

  _onMove = (ev) => {
    if (ev.isPrimary === false) return;
    const drag = this._drag;
    if (!drag) return;
    drag.samples.push({ x: ev.clientX, t: ev.timeStamp });
    // Only the last ~100 ms matter for the release speed.
    while (drag.samples.length > 2 && ev.timeStamp - drag.samples[0].t > 100) drag.samples.shift();
    const totalX = ev.clientX - drag.x;
    const totalY = ev.clientY - drag.y;
    if (!drag.locked) {
      // Decide once whether this is a sideways swipe (the picker follows) or a vertical scroll.
      if (Math.abs(totalX) < 8 && Math.abs(totalY) < 8) return;
      drag.locked = Math.abs(totalX) < Math.abs(totalY) ? 'y' : 'x';
      drag.lastStepY = drag.y;
      try { this.setPointerCapture(ev.pointerId); } catch (_) { /* optional */ }
    }
    drag.moved = true;
    if (drag.locked === 'y') {
      // Up = next. The host decides what a vertical step means and reports whether it did something.
      let dy = ev.clientY - drag.lastStepY;
      const step = this.iconOnly ? ICON_VSTEP_PX : VSTEP_PX;
      while (Math.abs(dy) >= step) {
        const dir = dy < 0 ? 1 : -1;
        const handled = this._verticalStep(dir);
        drag.lastStepY += -dir * step;
        dy = ev.clientY - drag.lastStepY;
        if (!handled) { drag.lastStepY = ev.clientY; break; }
      }
      return;
    }
    // The choice follows the finger: one step per STEP_PX, a tick on each.
    let dx = ev.clientX - drag.lastStepX;
    while (Math.abs(dx) >= STEP_PX) {
      const dir = dx < 0 ? 1 : -1;
      if (!this._step(dir)) { drag.lastStepX = ev.clientX; break; }
      drag.lastStepX += -dir * STEP_PX;
      dx = ev.clientX - drag.lastStepX;
    }
  };

  _onCancel = (ev) => { if (ev.isPrimary !== false) this._drag = null; };

  _onUp = (ev) => {
    if (ev.isPrimary === false) return;
    const drag = this._drag;
    this._drag = null;
    if (!drag || !drag.moved) return;
    this._swiped = true;
    this._swipedTimer = setTimeout(() => { this._swiped = false; }, 350);
    if (drag.locked === 'y') {
      this.dispatchEvent(new CustomEvent('cr-vstep-end', { bubbles: true, composed: true }));
      return;
    }
    const first = drag.samples[0];
    const dt = Math.max(1, ev.timeStamp - first.t);
    const velocity = (ev.clientX - first.x) / dt; // px per ms, negative = leftwards
    const speed = Math.abs(velocity);
    // A short twitch can read as a fast flick; demand real travel and a real time window.
    if (speed < FLICK_MIN_SPEED || Math.abs(ev.clientX - first.x) < FLICK_MIN_TRAVEL_PX || dt < 30) return;
    this._flick(velocity < 0 ? 1 : -1, speed);
  };

  /**
   * Momentum after a quick swipe: keeps stepping in the swipe direction. A faster swipe
   * goes further and ticks faster; a very fast one runs to the end of the list.
   * @param {1 | -1} dir
   * @param {number} speed px per ms
   */
  _flick(dir, speed) {
    const items = Array.isArray(this.items) ? this.items : [];
    const at = Math.max(0, items.findIndex((item) => item.value === this.value));
    const remaining = dir > 0 ? items.length - 1 - at : at;
    if (remaining <= 0) return;
    const steps = speed >= FLICK_TO_END_SPEED ? remaining : Math.min(remaining, Math.max(1, Math.round(speed * 1.5)));
    // Faster swipe, shorter pause between steps (and between haptic ticks).
    const interval = Math.min(FLICK_MAX_INTERVAL_MS, Math.max(FLICK_MIN_INTERVAL_MS, 70 / speed));
    let left = steps;
    const tick = () => {
      this._momentum = 0;
      if (left-- <= 0 || !this._step(dir)) return;
      if (left > 0) this._momentum = setTimeout(tick, interval);
    };
    this._momentum = setTimeout(tick, interval);
  }

  _onKey = (ev) => {
    if (this.iconOnly && (ev.key === 'ArrowUp' || ev.key === 'ArrowDown')) {
      ev.preventDefault(); this._verticalStep(ev.key === 'ArrowUp' ? 1 : -1);
    } else if (ev.key === 'ArrowRight') { ev.preventDefault(); this._step(1); }
    else if (ev.key === 'ArrowLeft') { ev.preventDefault(); this._step(-1); }
  };

  _onClickCapture = (event) => {
    // A drag's trailing click must not activate a surrounding menu trigger.
    if (!this._swiped || event.detail === 0) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };

  _verticalStep(dir) {
    const from = this.iconOnly ? this._snapshotIcon() : null;
    const previousValue = this.value;
    const detail = { dir, handled: false };
    this.dispatchEvent(new CustomEvent('cr-vstep', { detail, bubbles: true, composed: true }));
    if (detail.handled) {
      if (from && this.value !== previousValue) this._pendingIconRoll = { from: this._pendingIconRoll?.from || from, dir };
      haptic('tick');
    }
    return detail.handled;
  }

  /** Preserve the slotted marker's appearance when drawing it inside shadow DOM. */
  _snapshotIcon() {
    const source = [...this.children].find((child) => !child.hasAttribute('slot'));
    if (!(source instanceof HTMLElement)) return null;
    const clone = /** @type {HTMLElement} */ (source.cloneNode(true));
    const style = getComputedStyle(source);
    for (const property of ['box-sizing', 'display', 'align-items', 'justify-content', 'width', 'height', 'border', 'border-radius', 'background', 'color', 'font', 'line-height']) {
      clone.style.setProperty(property, style.getPropertyValue(property));
    }
    // Material icons use a pseudo-element whose global CSS does not cross the shadow boundary.
    const before = getComputedStyle(source, '::before');
    if (!source.textContent && before.content.startsWith('"')) {
      clone.textContent = before.content.slice(1, -1);
      clone.style.font = before.font;
    }
    return clone;
  }

  /** A shared track moves the outgoing and incoming icons by exactly one cell. */
  _startIconRoll(roll) {
    const window = this.renderRoot.querySelector('.icon-window');
    const track = /** @type {HTMLElement | null} */ (this.renderRoot.querySelector('.icon-track'));
    const before = track?.querySelector('.icon-before');
    const after = /** @type {HTMLElement | null} */ (track?.querySelector('.icon-after'));
    if (!window || !track || !before || !after) return;
    before.replaceChildren(roll.from);
    after.replaceChildren(roll.to);
    after.style.transform = `translateY(${roll.dir * 100}%)`;
    track.hidden = false;
    window.classList.add('rolling');
    const animation = track.animate([{ transform: 'translateY(0)' }, { transform: `translateY(${-roll.dir * 100}%)` }],
      { duration: 180, easing: 'cubic-bezier(0.4, 0, 0.2, 1)', fill: 'forwards' });
    this._iconAnimation = animation;
    void animation.finished.then(() => {
      if (this._iconAnimation !== animation) return;
      const queued = this._queuedIconRoll;
      this._queuedIconRoll = null;
      this._iconAnimation = null;
      animation.cancel();
      if (queued) this._startIconRoll({ ...queued, from: roll.to });
      else this._stopIconRoll();
    }).catch(() => { /* Disconnection or a programmatic change cancels the visual transition. */ });
  }

  _stopIconRoll() {
    this._iconAnimation?.cancel();
    this._iconAnimation = null;
    this._queuedIconRoll = null;
    this._pendingIconRoll = null;
    this.renderRoot.querySelector('.icon-window')?.classList.remove('rolling');
    const track = /** @type {HTMLElement | null} */ (this.renderRoot.querySelector('.icon-track'));
    if (track) {
      track.hidden = true;
      track.querySelector('.icon-before')?.replaceChildren();
      track.querySelector('.icon-after')?.replaceChildren();
    }
  }

  /**
   * @param {number} delta
   * @returns {boolean} false at the end of the list
   */
  _step(delta) {
    const items = Array.isArray(this.items) ? this.items : [];
    if (items.length < 2) return false;
    const at = Math.max(0, items.findIndex((item) => item.value === this.value));
    const next = Math.min(items.length - 1, Math.max(0, at + delta));
    if (next === at) return false;
    this._beginChange();
    this.value = items[next].value;
    haptic('tick');
    this._emitSoon();
    return true;
  }

  /** @param {string} value */
  _choose(value) {
    if (value === this.value) return;
    this._beginChange();
    this.value = value;
    haptic('tick');
    this._emit();
  }

  /**
   * The value before the first user step is the baseline for the change event. The host may
   * set `value` programmatically (e.g. a reopened modal), so the last emitted value is stale:
   * picking that old value again must still fire `cr-change`.
   */
  _beginChange() {
    if (this._changePending) return;
    this._changePending = true;
    this._emittedValue = this.value;
  }

  /** Fire a pending change now, e.g. before a form submits mid-swipe. */
  flush() {
    if (this._changePending) this._emit();
  }

  /** Steps during a drag or flick settle into one change event, so heavy listeners run once. */
  _emitSoon() {
    clearTimeout(this._emitTimer);
    this._emitTimer = setTimeout(() => this._emit(), EMIT_SETTLE_MS);
  }

  _emit() {
    clearTimeout(this._emitTimer);
    this._changePending = false;
    if (this.value === this._emittedValue) return;
    this._emittedValue = this.value;
    this.dispatchEvent(new CustomEvent('cr-change', { detail: { value: this.value }, bubbles: true, composed: true }));
  }

  render() {
    const items = Array.isArray(this.items) ? this.items : [];
    return html`
      <div class="strip" role=${this.iconOnly ? 'group' : 'listbox'} aria-label=${this.label || ''}>
        ${items.map((item) => {
          const color = COLORS.has(String(item.color || '')) ? item.color : '';
          const icon = String(item.icon || '').trim();
          const selected = item.value === this.value;
          return html`
            <button
              type="button"
              class="chip"
              role=${this.iconOnly ? 'button' : 'option'}
              aria-label=${this.iconOnly ? item.label : nothing}
              aria-haspopup=${this.iconOnly ? this.getAttribute('aria-haspopup') || nothing : nothing}
              aria-controls=${this.iconOnly ? this.getAttribute('aria-controls') || nothing : nothing}
              aria-keyshortcuts=${this.iconOnly ? 'ArrowUp ArrowDown' : nothing}
              aria-selected=${this.iconOnly ? nothing : selected ? 'true' : 'false'}
              @click=${(event) => { if (!this._swiped || event.detail === 0) this._choose(item.value); }}
            >
              ${this.iconOnly ? html`<span class="icon-window">
                <span class="icon-current"><slot></slot></span>
                <span class="icon-track" aria-hidden="true" hidden><span class="icon-before"></span><span class="icon-after"></span></span>
              </span>` : item.iconSrc
                ? html`<img class="logo${item.iconInvert ? ' invert' : ''}" src=${item.iconSrc} alt="" aria-hidden="true" />`
                : html`<span
                    class="marker${icon ? ' has-icon' : ''}"
                    style=${color ? `--accent: var(--cr-ws-${color})` : ''}
                    aria-hidden="true"
                  >${icon}</span>`}${this.iconOnly ? nothing : item.label}
            </button>
          `;
        })}
      </div>
    `;
  }
}

if (!customElements.get('cr-swipe-picker')) customElements.define('cr-swipe-picker', CrSwipePicker);
export { CrSwipePicker };
