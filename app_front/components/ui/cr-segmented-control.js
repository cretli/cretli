import { LitElement, css, html } from 'lit';
import { haptic } from '../../lib/haptics.js';

/** Single choice with a sliding highlight. Options are slotted native buttons with values. */
export class CrSegmentedControl extends LitElement {
  static properties = {
    value: { type: String, reflect: true },
    scrollable: { type: Boolean, reflect: true },
  };
  static styles = css`
    :host { display: inline-block; min-width: 0; max-width: 100%; font-family: inherit; }
    :host([hidden]) { display: none; }
    .strip {
      display: flex; position: relative; gap: 2px; padding: 2px;
      border: 1px solid var(--cr-field-border); border-radius: var(--cr-radius-sm);
      background: var(--cr-field-bg); touch-action: pan-y; user-select: none;
    }
    slot { display: contents; }
    .thumb {
      position: absolute; top: 2px; bottom: 2px; left: 0;
      width: var(--segment-w, 0px); transform: translateX(var(--segment-x, 0px));
      border-radius: var(--cr-radius-sm); background: var(--cr-active); pointer-events: none;
    }
    .ready .thumb { transition: transform 200ms cubic-bezier(0.4, 0, 0.2, 1), width 200ms cubic-bezier(0.4, 0, 0.2, 1); }
    .dragging .thumb { transition: none; }
    ::slotted(button) {
      position: relative; flex: 1 1 auto; min-width: 0; box-sizing: border-box;
      height: var(--cr-segment-height, var(--cr-control-height)); padding: 0 var(--cr-space-2);
      border: 0; border-radius: var(--cr-radius-sm); background: transparent;
      color: var(--cr-text-muted); font: inherit; font-size: var(--cr-font-size-sm);
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis; cursor: pointer;
      -webkit-tap-highlight-color: transparent; touch-action: pan-y;
    }
    ::slotted(button[aria-pressed="true"]), ::slotted(button[aria-selected="true"]) { color: var(--cr-text); font-weight: 500; }
    ::slotted(button:hover) { color: var(--cr-text); }
    ::slotted(button:focus-visible) { outline: 2px solid var(--cr-accent); outline-offset: -2px; }
    ::slotted(button:disabled) { opacity: 0.5; cursor: default; }
    ::slotted(button[hidden]) { display: none; }
    :host([compact]) ::slotted(button) { padding-inline: var(--cr-space-1); }
    :host([scrollable]) .strip { overflow-x: auto; overflow-y: hidden; scrollbar-width: none; touch-action: pan-x pan-y; }
    :host([scrollable]) .strip::-webkit-scrollbar { display: none; }
    :host([scrollable]) ::slotted(button) { flex: 1 0 auto; min-width: max-content; text-overflow: clip; touch-action: pan-x pan-y; }
    :host([scrollable]) ::slotted(button[aria-pressed="true"]), :host([scrollable]) ::slotted(button[aria-selected="true"]) { touch-action: pan-y; cursor: grab; }
    :host([scrollable]) .dragging, :host([scrollable]) .dragging ::slotted(button) { cursor: grabbing; }
    @media (prefers-reduced-motion: reduce) { .ready .thumb { transition: none; } }
  `;

  constructor() {
    super();
    this.value = '';
    this.scrollable = false;
    this._revealedValue = '';
    this._drag = null;
    this._suppressClick = false;
    this._frame = 0;
    this._scrollFrame = 0;
    this._syncFrame = 0;
    // Child mutations (live counters in labels, hidden/disabled flips) arrive in
    // bursts; one sync per frame keeps the thumb's layout read off every mutation.
    this._observer = new MutationObserver(() => this._scheduleSync());
    this._resize = new ResizeObserver(() => { if (!this._drag?.active) this._paint(); });
  }
  connectedCallback() {
    super.connectedCallback();
    this.setAttribute('role', this.getAttribute('role') || 'group');
    this._observer.observe(this, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['value', 'disabled', 'hidden'] });
    this._resize.observe(this);
  }
  disconnectedCallback() {
    this._observer.disconnect();
    this._resize.disconnect();
    cancelAnimationFrame(this._frame);
    cancelAnimationFrame(this._scrollFrame);
    cancelAnimationFrame(this._syncFrame);
    this._syncFrame = 0;
    this._drag = null;
    super.disconnectedCallback();
  }
  updated() { this._sync(); }
  _scheduleSync() {
    if (this._syncFrame) return;
    this._syncFrame = requestAnimationFrame(() => {
      this._syncFrame = 0;
      if (this.isConnected) this._sync();
    });
  }
  get options() { return [...this.children].filter((node) => node instanceof HTMLButtonElement); }
  get _enabled() { return this.options.filter((button) => !button.disabled && !button.hidden); }
  _sync() {
    const options = this._enabled;
    if (!options.some((button) => button.value === this.value)) {
      this.value = (options.find((button) => button.getAttribute('aria-pressed') === 'true' || button.getAttribute('aria-selected') === 'true') || options[0])?.value || '';
    }
    this.options.forEach((button) => {
      const active = button.value === this.value;
      button.setAttribute(button.getAttribute('role') === 'tab' ? 'aria-selected' : 'aria-pressed', String(active));
      button.tabIndex = active && !button.disabled && !button.hidden ? 0 : -1;
      this._resize.observe(button);
    });
    if (!this._drag?.active) this._paint();
  }
  _paint() {
    const strip = /** @type {HTMLElement | null} */ (this.renderRoot.querySelector('.strip'));
    const active = this._enabled.find((button) => button.value === this.value);
    if (!strip) return;
    if (!active) { strip.style.setProperty('--segment-w', '0px'); return; }
    const rect = active.getBoundingClientRect();
    if (!rect.width) return;
    strip.style.setProperty('--segment-x', `${rect.left - strip.getBoundingClientRect().left - strip.clientLeft + strip.scrollLeft}px`);
    strip.style.setProperty('--segment-w', `${rect.width}px`);
    if (this.scrollable && this._revealedValue !== this.value) {
      this._revealedValue = this.value;
      this._reveal(strip, active);
    }
    cancelAnimationFrame(this._frame);
    this._frame = requestAnimationFrame(() => strip.classList.add('ready'));
  }
  _reveal(strip, active) {
    const left = active.offsetLeft;
    const right = left + active.offsetWidth;
    const visibleLeft = strip.scrollLeft;
    const visibleRight = visibleLeft + strip.clientWidth;
    const target = left < visibleLeft + 2 ? left - 2 : right > visibleRight - 2 ? right - strip.clientWidth + 2 : visibleLeft;
    if (target !== visibleLeft) strip.scrollTo({ left: target, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
  }
  _wheel(event) {
    if (!this.scrollable || Math.abs(event.deltaX) >= Math.abs(event.deltaY) || event.ctrlKey) return;
    const strip = event.currentTarget;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? strip.clientWidth : 1;
    const next = Math.max(0, Math.min(strip.scrollWidth - strip.clientWidth, strip.scrollLeft + event.deltaY * unit));
    if (next === strip.scrollLeft) return;
    event.preventDefault();
    strip.scrollLeft = next;
  }
  _choose(value, tick = true) {
    if (value === this.value || !this._enabled.some((button) => button.value === value)) return;
    this.value = value;
    this._sync();
    if (tick) haptic('tick');
    this.dispatchEvent(new CustomEvent('cr-segmented-change', { bubbles: true, composed: true, detail: { value } }));
  }
  _button(event) { return event.composedPath().find((node) => node instanceof HTMLButtonElement && node.parentElement === this); }
  _click(event) {
    if (this._suppressClick && event.detail !== 0) { event.preventDefault(); return; }
    const button = this._button(event);
    if (button) this._choose(button.value);
  }
  _key(event) {
    const button = this._button(event);
    const options = this._enabled;
    const at = options.indexOf(button);
    if (at < 0 || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const index = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1
      : Math.max(0, Math.min(options.length - 1, at + (event.key === 'ArrowRight' ? 1 : -1)));
    this._choose(options[index].value);
    options[index].focus();
  }
  _down(event) {
    if (!event.isPrimary || event.button !== 0 || !this._enabled.includes(this._button(event))) return;
    this._suppressClick = false;
    const active = this._enabled.find((button) => button.value === this.value);
    if (this.scrollable && this._button(event) !== active) {
      // Inactive options pan the row; the active option carries its sliding background.
      if (event.pointerType === 'mouse') this._drag = { id: event.pointerId, x: event.clientX, y: event.clientY, scrollLeft: event.currentTarget.scrollLeft, scroll: true, active: false };
      return;
    }
    if (!active) return;
    this._drag = { id: event.pointerId, x: event.clientX, y: event.clientY, rect: active.getBoundingClientRect(), over: this.value, active: false };
  }
  _move(event) {
    const drag = this._drag;
    if (!drag || drag.id !== event.pointerId) return;
    const dx = event.clientX - drag.x;
    if (!drag.active) {
      if (Math.abs(event.clientY - drag.y) > Math.abs(dx) && Math.abs(event.clientY - drag.y) >= 6) { this._drag = null; return; }
      if (Math.abs(dx) < 6) return;
      drag.active = true;
      event.currentTarget.classList.add('dragging');
      event.currentTarget.setPointerCapture(event.pointerId);
    }
    event.preventDefault();
    if (drag.scroll) { event.currentTarget.scrollLeft = drag.scrollLeft - dx; return; }
    drag.clientX = event.clientX;
    this._paintDrag(event.currentTarget);
    if (this.scrollable && !this._scrollFrame) this._scrollFrame = requestAnimationFrame(() => this._autoScroll());
  }
  _paintDrag(strip) {
    const drag = this._drag;
    if (!drag?.active || drag.scroll) return;
    const options = this._enabled.map((button) => ({ button, rect: button.getBoundingClientRect() }));
    if (!options.length) return;
    const mid = (item) => item.rect.left + item.rect.width / 2;
    const centre = Math.max(mid(options[0]), Math.min(mid(options.at(-1)), mid({ rect: drag.rect }) + drag.clientX - drag.x));
    const over = options.reduce((nearest, item) => Math.abs(mid(item) - centre) < Math.abs(mid(nearest) - centre) ? item : nearest).button.value;
    // Interpolate both edges so unequal labels cannot push the thumb outside the strip.
    const right = options.find((item) => mid(item) >= centre) || options.at(-1);
    const left = options[Math.max(0, options.indexOf(right) - 1)];
    const fraction = (centre - mid(left)) / (mid(right) - mid(left) || 1);
    const width = left.rect.width + (right.rect.width - left.rect.width) * fraction;
    strip.style.setProperty('--segment-x', `${centre - width / 2 - strip.getBoundingClientRect().left - strip.clientLeft + strip.scrollLeft}px`);
    strip.style.setProperty('--segment-w', `${width}px`);
    if (over !== drag.over) { drag.over = over; haptic('tick'); }
  }
  _autoScroll() {
    this._scrollFrame = 0;
    const drag = this._drag;
    const strip = this.renderRoot.querySelector('.strip');
    if (!drag?.active || drag.scroll || !this.scrollable || !strip) return;
    const rect = strip.getBoundingClientRect();
    const edge = Math.min(32, strip.clientWidth / 4);
    const speed = drag.clientX < rect.left + edge ? -Math.min(1, (rect.left + edge - drag.clientX) / edge)
      : drag.clientX > rect.right - edge ? Math.min(1, (drag.clientX - rect.right + edge) / edge) : 0;
    const now = performance.now();
    const elapsed = Math.min(32, now - (drag.scrollAt || now - 16));
    drag.scrollAt = now;
    const before = strip.scrollLeft;
    strip.scrollLeft += speed * elapsed * 0.5;
    this._paintDrag(strip);
    if (strip.scrollLeft !== before) this._scrollFrame = requestAnimationFrame(() => this._autoScroll());
  }
  _end(event, commit) {
    // Touch transfers implicit capture from the slotted button to the strip.
    // Its bubbling capture-loss event does not mean the strip lost the gesture.
    if (event.type === 'lostpointercapture' && event.target !== event.currentTarget) return;
    const drag = this._drag;
    if (!drag || drag.id !== event.pointerId) return;
    cancelAnimationFrame(this._scrollFrame);
    this._scrollFrame = 0;
    this._drag = null;
    event.currentTarget.classList.remove('dragging');
    if (drag.active) {
      this._suppressClick = true;
      if (commit && !drag.scroll) this._choose(drag.over, false);
      if (!commit && !drag.scroll) this._revealedValue = '';
      this._paint();
    }
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }
  render() {
    return html`<div class="strip" part="control" @click=${this._click} @keydown=${this._key} @wheel=${this._wheel}
      @pointerdown=${this._down} @pointermove=${this._move} @pointerup=${(event) => this._end(event, true)}
      @pointercancel=${(event) => this._end(event, false)} @lostpointercapture=${(event) => this._end(event, false)}>
      <span class="thumb" part="thumb" aria-hidden="true"></span><slot @slotchange=${this._sync}></slot>
    </div>`;
  }
}

if (typeof customElements !== 'undefined' && !customElements.get('cr-segmented-control')) customElements.define('cr-segmented-control', CrSegmentedControl);
