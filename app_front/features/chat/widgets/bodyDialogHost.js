import { nothing, render } from 'lit';

/**
 * Paints a chat widget's dialog on the body instead of inside its card. The chat mount sets
 * `will-change: transform`, which makes it the containing block of `position: fixed`: a dialog
 * inside the card would open in the scrolled history, cut off or off screen.
 * Call `paint` from `updated()`, and with `nothing` from `disconnectedCallback()`.
 */
export class BodyDialogHost {
  /** @param {{ topLayer?: boolean }} [options] `topLayer` keeps the dialog above a full-screen popover */
  constructor({ topLayer = false } = {}) {
    this._topLayer = topLayer;
    /** @type {HTMLElement | null} */
    this._host = null;
  }

  /** @param {import('lit').TemplateResult | typeof nothing} template `nothing` closes the dialog */
  paint(template) {
    if (template === nothing) {
      if (!this._host) return;
      render(nothing, this._host);
      this._host.remove();
      this._host = null;
      return;
    }
    if (!this._host) {
      this._host = document.createElement('div');
      document.body.append(this._host);
      if (this._topLayer && typeof this._host.showPopover === 'function') {
        // Undo the browser's popover box; the dialog draws its own surface and backdrop.
        this._host.style.cssText = 'inset:0;width:auto;height:auto;margin:0;padding:0;border:0;background:none;color:inherit;overflow:visible';
        this._host.popover = 'manual';
        this._host.showPopover();
      }
    }
    render(template, this._host);
  }
}
