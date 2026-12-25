const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const middle = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

/** Keeps local navigation separate from remote input so pinching never clicks the PC. */
export class DesktopGestures {
  constructor({ send, changed, bounds, longPress = null }) {
    this.send = send; this.changed = changed; this.bounds = bounds; this.longPress = longPress;
    this.mode = 'mouse'; this.enabled = false; this.localOnly = false;
    this.scale = 1; this.panX = 0; this.panY = 0;
    this.cursor = { x: 0.5, y: 0.5 }; this.points = new Map(); this.drag = false;
  }
  /** Remote input is sent only when control is on and the view is not in page-scroll mode. */
  get live() { return this.enabled && !this.localOnly; }
  get position() { return { ...this.cursor }; }
  normalize(x, y) {
    const r = this.bounds();
    return { x: clamp((x - r.left - this.panX) / (r.width * this.scale), 0, 1), y: clamp((y - r.top - this.panY) / (r.height * this.scale), 0, 1) };
  }
  /**
   * Keeps the picture over its viewport. In full screen the viewport (`bounds().view`) is larger than the fitted
   * picture: a side that still fits stays centred, a longer one may use the whole viewport.
   */
  constrain() {
    const r = this.bounds(), { width, height } = r.view || r;
    const side = (pan, size, room) => {
      const big = size * this.scale, edge = (room - size) / 2;
      return big <= room ? (size - big) / 2 : clamp(pan, room - big - edge, -edge);
    };
    this.panX = side(this.panX, r.width, width);
    this.panY = side(this.panY, r.height, height);
  }
  zoom(scale, x, y) {
    const r = this.bounds(), next = clamp(scale, 1, 5);
    const px = (x ?? r.left + r.width / 2) - r.left, py = (y ?? r.top + r.height / 2) - r.top;
    this.panX = px - (px - this.panX) * next / this.scale;
    this.panY = py - (py - this.panY) * next / this.scale;
    this.scale = next; this.constrain(); this.changed();
  }
  fit() { this.scale = 1; this.panX = this.panY = 0; this.changed(); }
  followCursor() {
    const r = this.bounds(), margin = Math.min(24, r.width / 4, r.height / 4);
    const x = this.cursor.x * r.width * this.scale + this.panX;
    const y = this.cursor.y * r.height * this.scale + this.panY;
    if (x < margin) this.panX += margin - x;
    else if (x > r.width - margin) this.panX -= x - r.width + margin;
    if (y < margin) this.panY += margin - y;
    else if (y > r.height - margin) this.panY -= y - r.height + margin;
    this.constrain();
  }
  /** Watching: bring the cursor back to the middle once it leaves the calm zone there. @returns {boolean} moved */
  centerCursor(calm = 0.15) {
    const r = this.bounds(), before = [this.panX, this.panY], view = r.view || r;
    const x = this.cursor.x * r.width * this.scale + this.panX - r.width / 2;
    const y = this.cursor.y * r.height * this.scale + this.panY - r.height / 2;
    if (Math.abs(x) > view.width * calm) this.panX -= x;
    if (Math.abs(y) > view.height * calm) this.panY -= y;
    this.constrain();
    return before[0] !== this.panX || before[1] !== this.panY;
  }
  emit(action, button = 0, delta = 0) {
    if (this.live) this.send({ type: 'pointer', action, ...this.cursor, button, delta });
  }
  click(button = 0) { this.emit('down', button); this.emit('up', button); }
  setMode(mode) { this.cancel(); this.mode = mode; this.changed(); }
  toggleDrag() {
    if (!this.live) return;
    this.drag = !this.drag; this.emit(this.drag ? 'down' : 'up'); this.changed();
  }
  cancel() {
    clearTimeout(this.holdTimer);
    this.points.clear(); this.multi = false; this.drag = false; this.directDown = false;
    if (this.live) this.send({ type: 'release' });
    this.changed();
  }
  down(e) {
    if (e.pointerType !== 'touch') {
      if (!this.live || ![0, 2].includes(e.button)) return;
      this.cursor = this.normalize(e.clientX, e.clientY); this.emit('down', e.button); this.changed(); return;
    }
    const point = { x: e.clientX, y: e.clientY, startX: e.clientX, startY: e.clientY, moved: false, held: false };
    this.points.set(e.pointerId, point);
    if (this.points.size > 1) {
      clearTimeout(this.holdTimer); this.multi = true;
      if (this.directDown || this.drag) { this.emit('up'); this.directDown = this.drag = false; }
      this.pair = this.getPair(); this.startDistance = this.pair?.distance || 1; this.pinch = false; this.scroll = 0;
      this.changed(); return;
    }
    this.multi = false;
    // Wait before pressing: a second finger must be able to turn a tap into a local zoom.
    this.holdTimer = setTimeout(() => {
      if (this.points.size !== 1 || point.moved || this.multi || !this.live || this.drag) return;
      point.held = true;
      if (this.mode === 'mouse') this.cursor = this.normalize(point.x, point.y);
      if (this.longPress) this.longPress(this.normalize(point.x, point.y));
      else this.click(2);
      this.changed();
    }, 550);
  }
  getPair() {
    const [a, b] = [...this.points.values()];
    return a && b ? { center: middle(a, b), distance: Math.max(1, distance(a, b)) } : null;
  }
  move(e) {
    if (e.pointerType !== 'touch') {
      if (!this.live) return;
      this.cursor = this.normalize(e.clientX, e.clientY); this.emit('move'); this.changed(); return;
    }
    const p = this.points.get(e.pointerId); if (!p) return;
    const dx = e.clientX - p.x, dy = e.clientY - p.y;
    p.x = e.clientX; p.y = e.clientY;
    if (Math.hypot(p.x - p.startX, p.y - p.startY) > 7) { p.moved = true; clearTimeout(this.holdTimer); }
    if (this.points.size > 1) {
      const pair = this.getPair(), previous = this.pair;
      if (!previous || !pair) return;
      const ratio = pair.distance / previous.distance;
      if (Math.abs(pair.distance - this.startDistance) > Math.max(12, this.startDistance * 0.08)) this.pinch = true;
      if (this.pinch) {
        this.zoom(this.scale * ratio, previous.center.x, previous.center.y);
        this.panX += pair.center.x - previous.center.x; this.panY += pair.center.y - previous.center.y;
        this.constrain();
      } else if (this.mode === 'touchpad' && this.live) {
        this.scroll += pair.center.y - previous.center.y;
        if (Math.abs(this.scroll) >= 18) { this.emit('wheel', 0, Math.sign(this.scroll)); this.scroll = 0; }
      } else {
        this.panX += pair.center.x - previous.center.x; this.panY += pair.center.y - previous.center.y; this.constrain();
      }
      this.pair = pair; this.changed(); return;
    }
    if (this.multi || p.held) return;
    if (!this.live) { this.panX += dx; this.panY += dy; this.constrain(); this.changed(); return; }
    if (this.mode === 'touchpad') {
      const r = this.bounds();
      this.cursor = { x: clamp(this.cursor.x + dx / r.width, 0, 1), y: clamp(this.cursor.y + dy / r.height, 0, 1) };
      if (p.moved) { this.followCursor(); this.emit('move'); }
    } else if (p.moved) {
      if (!this.directDown && !this.drag) { this.cursor = this.normalize(p.startX, p.startY); this.emit('down'); this.directDown = true; }
      this.cursor = this.normalize(p.x, p.y); this.emit('move');
    }
    this.changed();
  }
  up(e) {
    clearTimeout(this.holdTimer);
    if (e.pointerType !== 'touch') {
      if (this.live && [0, 2].includes(e.button)) { this.cursor = this.normalize(e.clientX, e.clientY); this.emit('up', e.button); this.changed(); }
      return;
    }
    const p = this.points.get(e.pointerId); if (!p) return;
    this.points.delete(e.pointerId);
    if (!this.multi && !p.held && this.live) {
      if (this.mode === 'mouse') this.cursor = this.normalize(e.clientX, e.clientY);
      if (this.directDown) { this.emit('up'); this.directDown = false; }
      else if (!p.moved && !this.drag) this.click();
    }
    if (!this.points.size) { this.multi = false; this.pair = null; }
    this.changed();
  }
}
