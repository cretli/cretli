/** Glow, pointer and gesture markers over the Android live picture; a DOM layer only, never part of a frame. */
import { html, nothing } from 'lit';
import { keyed } from 'lit/directives/keyed.js';
import { t } from '../../i18n/index.js';

const IDLE_MS = 3000;
const ERROR_MS = 5000;
const MARK_MS = 1200;
const LABEL_MS = 1800;
const DEMO_LABEL_MS = 3000;
/** An action whose end was lost must not glow forever. */
const LOST_MS = 20_000;
const LOST_WAIT_MS = 5 * 60_000;
const DEMO_KEY = 'cretli-android-live-demo';
const KEY_NAMES = Object.freeze({ 3: 'home', 4: 'back', 187: 'recent', 66: 'enter', 67: 'backspace', 24: 'volumeUp', 25: 'volumeDown', 26: 'power' });

function readDemo() { try { return localStorage.getItem(DEMO_KEY) === '1'; } catch { return false; } }

/** Turns action events into what is drawn at a given moment. Times are the browser's own, so clocks may differ. */
export class AndroidLiveActions {
  constructor({ demo = readDemo() } = {}) { this.demo = demo; this.clear(); }
  clear() {
    /** @type {Map<number, { event: any, at: number }>} */
    this.active = new Map();
    this.last = null; this.tone = ''; this.endedAt = 0; this.errorAt = -Infinity; this.pointer = null;
  }
  setDemo(on) {
    this.demo = Boolean(on);
    try { localStorage.setItem(DEMO_KEY, this.demo ? '1' : '0'); } catch { /* Private mode: this view only. */ }
  }
  /** @param {any[]} events @param {number} now */
  apply(events, now) {
    for (const event of events) {
      if (event.phase === 'start') {
        // After a pause the old position says nothing about the new action.
        if (!this.active.size && now > this.endedAt + IDLE_MS) this.pointer = null;
        this.active.set(event.action, { event, at: now });
        this.last = { event, endedAt: null };
        this.pointer = this.place(event, event.point || event.from);
      } else {
        this.active.delete(event.action);
        if (this.last?.event.action === event.action) this.last = { ...this.last, event: { ...this.last.event, phase: event.phase, error: event.error }, endedAt: now };
        this.pointer = this.place(event, event.to);
        if (event.phase === 'error') this.errorAt = now;
      }
      this.tone = event.actor === 'human' ? 'human' : 'agent';
      this.endedAt = now;
    }
  }
  place(event, point) { return point ? { x: point.x, y: point.y, orientation: event.orientation } : this.pointer; }
  /** What to draw at `now` on a picture of this orientation; `next` is when the picture changes on its own (Infinity = never). */
  view(now, orientation = '') {
    let next = Infinity;
    const until = (at) => { if (at > now) { next = Math.min(next, at); return true; } return false; };
    let working = false, waiting = false;
    for (const [action, { event, at }] of this.active) {
      if (!until(at + (event.kind === 'wait' ? LOST_WAIT_MS : LOST_MS))) { this.active.delete(action); continue; }
      if (event.kind === 'wait') waiting = true; else working = true;
    }
    const recent = this.tone && until(this.endedAt + IDLE_MS);
    const error = until(this.errorAt + ERROR_MS);
    const frame = error ? 'error' : working ? this.tone : waiting ? 'waiting' : recent ? this.tone : '';
    const last = this.last, live = last && this.active.has(last.event.action);
    // Positions belong to the orientation they were made in; after a rotation they would point elsewhere.
    const fits = (item) => !orientation || !item?.orientation || item.orientation === orientation;
    const mark = Boolean(last) && fits(last.event) && (live || (last.endedAt !== null && until(last.endedAt + MARK_MS * (this.demo ? 2 : 1))));
    const label = Boolean(last) && (live || (last.endedAt !== null && until(last.endedAt + (last.event.error ? ERROR_MS : LABEL_MS) + (this.demo ? DEMO_LABEL_MS : 0))));
    const tone = frame || (last?.event.actor === 'human' ? 'human' : 'agent');
    return { frame, tone, event: last?.event || null, mark, label, pointer: (frame || label) && fits(this.pointer) ? this.pointer : null, next };
  }
}

/** @param {any} event */
export function actionLabel(event) {
  if (event.error) return t('androidLiveAction.error', { code: event.error });
  if (event.kind === 'text') return t('androidLiveAction.text', { count: event.length ?? 0 });
  if (event.kind === 'key') { const name = KEY_NAMES[event.code]; return name ? t(`android.${name}`) : t('androidLiveAction.key'); }
  return t(`androidLiveAction.${event.kind}`);
}

const pct = (n) => `${(n * 100).toFixed(3)}%`;
const at = (p) => `left:${pct(p.x)};top:${pct(p.y)}`;

/** @param {any} event @param {number} aspect */
function renderMark(event, aspect) {
  const box = event.box ? html`<div class="android-action-box" style=${`${at(event.box)};width:${pct(event.box.w)};height:${pct(event.box.h)}`}></div>` : nothing;
  if (event.from && event.to) {
    const { from, to } = event;
    // The layer is stretched to the picture, so the arrow angle needs the real proportions.
    const angle = Math.atan2(to.y - from.y, (to.x - from.x) * aspect) * 180 / Math.PI;
    const middle = { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
    return html`${box}<div class="android-action-trail" style=${`${at(from)};--dx:${(to.x - from.x).toFixed(4)};--dy:${(to.y - from.y).toFixed(4)};rotate:${angle.toFixed(1)}deg`}></div>
      <div class="android-action-arrow" style=${`${at(middle)};rotate:${angle.toFixed(1)}deg`}></div>`;
  }
  if (!event.point) return box;
  return html`${box}<div class="android-action-ring" data-kind=${event.kind} style=${`${at(event.point)};--action-ms:${event.durationMs || 0}ms`}></div>`;
}

/** Drawn inside the zoomed picture. @param {ReturnType<AndroidLiveActions['view']>} view @param {{ aspect: number, demo: boolean }} o */
export function renderActionMarks(view, { aspect, demo }) {
  if (!view.pointer && !(view.mark && view.event)) return nothing;
  const { event, pointer } = view;
  // The pointer glides with the swipe once the gesture is under way.
  const target = view.mark && event?.to ? event.to : pointer;
  return html`<div class="android-action-layer" aria-hidden="true" data-tone=${view.tone} ?data-demo=${demo}>
    ${view.mark && event ? keyed(event.action, renderMark(event, aspect)) : nothing}
    ${target ? html`<div class="android-action-pointer" style=${at(target)}></div>` : nothing}
  </div>`;
}

/** Drawn over the viewport, so zooming does not move the frame. @param {ReturnType<AndroidLiveActions['view']>} view @param {{ demo: boolean }} o */
export function renderActionGlow(view, { demo }) {
  if (!view.frame && !view.label) return nothing;
  const { event } = view;
  const who = event ? t(`androidLiveAction.${event.actor}`) : '';
  // Keep the label away from the finger.
  const low = event && (event.to || event.point)?.y > 0.8;
  return html`<div class="android-action-glow" aria-hidden="true" data-tone=${view.tone} ?data-frame=${Boolean(view.frame)} ?data-demo=${demo} data-badge=${low ? 'top' : 'bottom'}>
    ${event ? html`<span class="android-action-badge">${view.label ? `${who} · ${actionLabel(event)}` : who}</span>` : nothing}
  </div>`;
}
