/** Scope-bound UI state; credentials are never persisted in browser storage. */
export class PlayState {
  constructor({ request, changed = () => {} }) { this.request = request; this.changed = changed; this.workspace = ''; this.status = {}; this.busy = false; this.error = ''; this.sequence = 0; }
  setWorkspace(workspace) { this.workspace = workspace; this.sequence++; this.busy = false; this.error = ''; this.status = {}; this.changed(); if (workspace) return this.call('status'); }
  async call(action, body) {
    if (!this.workspace || this.busy) return;
    const seq = ++this.sequence; this.busy = true; this.error = ''; this.changed();
    try {
      const r = await this.request(`/api/devices/android/play/${action}?workspaceFolder=${encodeURIComponent(this.workspace)}`, { method: body === undefined ? 'GET' : 'POST', cache: 'no-store', ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
      const result = await r.json();
      if (!r.ok) throw new Error(result.error || 'play-request-failed');
      if (seq !== this.sequence) return;
      if (action === 'status') this.status = result;
      if (result.catalog) this.status = { ...this.status, catalog: result.catalog };
      if (result.release) this.status = { ...this.status, release: result.release };
      return result;
    } catch (e) { if (seq === this.sequence) { this.error = e.message; if (action === 'submit' && this.status.release) this.status = { ...this.status, release: { ...this.status.release, state: 'refresh-required' } }; } }
    finally { if (seq === this.sequence) { this.busy = false; this.changed(); } }
  }
}
