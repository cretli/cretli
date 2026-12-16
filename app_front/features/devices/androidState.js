/** Ephemeral state: drop stale responses and release captures on scope/selection changes. */
export class AndroidState {
  constructor({ request, changed = () => {}, urls = URL }) {
    this.request = request; this.changed = changed; this.urls = urls;
    this.workspace = ''; this.devices = []; this.serial = ''; this.image = ''; this.capturedAt = '';
    this.busy = false; this.loaded = false; this.error = ''; this.sequence = 0; this.abort = null;
  }
  clearImage() {
    if (this.image) this.urls.revokeObjectURL(this.image);
    this.image = ''; this.capturedAt = '';
  }
  dispose() { this.sequence++; this.abort?.abort(); this.busy = false; this.clearImage(); }
  setWorkspace(workspace) {
    this.dispose(); this.workspace = workspace; this.devices = []; this.serial = ''; this.error = ''; this.loaded = false;
    this.changed();
    if (workspace) return this.refresh();
  }
  select(serial, externalDevice = null) {
    if (this.busy) return;
    if (externalDevice && !this.devices.some((device) => device.serial === serial)) this.devices = [externalDevice, ...this.devices];
    this.serial = this.devices.some((device) => device.serial === serial) ? serial : '';
    this.clearImage(); this.error = ''; this.changed();
  }
  async perform(path, options, consume) {
    if (this.busy || !this.workspace) return;
    const sequence = ++this.sequence;
    const abort = this.abort = new AbortController();
    const timeout = setTimeout(() => abort.abort(), 25000);
    this.busy = true; this.error = ''; this.clearImage(); this.changed();
    try {
      const response = await this.request(`/api/devices/android/${path}?workspaceFolder=${encodeURIComponent(this.workspace)}`, {
        ...options, cache: 'no-store', signal: abort.signal,
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || `HTTP ${response.status}`);
      }
      const data = path === 'active' ? await response.json() : await response.blob();
      if (sequence === this.sequence) consume(data);
    } catch (err) {
      if (sequence === this.sequence) this.error = abort.signal.aborted ? 'request-timeout' : err.message;
    } finally {
      clearTimeout(timeout);
      if (sequence === this.sequence) { this.busy = false; this.loaded = true; this.changed(); }
    }
  }
  refresh() {
    if (this.busy) return;
    // Failed discovery must not leave a formerly authorized device selectable.
    const previous = this.serial;
    this.devices = []; this.serial = '';
    return this.perform('active', { method: 'GET' }, (data) => {
      this.devices = data.devices || [];
      this.serial = this.devices.some((device) => device.serial === previous) ? previous : this.devices[0]?.serial || '';
    });
  }
  screenshot() {
    if (!this.serial) return;
    return this.perform('screenshot', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ serial: this.serial }) }, (blob) => {
      this.image = this.urls.createObjectURL(blob); this.capturedAt = new Date().toLocaleTimeString();
    });
  }
}
