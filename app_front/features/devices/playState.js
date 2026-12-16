/** Scope-bound UI state; credentials are never persisted in browser storage. */
export class PlayState {
  constructor({ request, changed = () => {} }) { this.request = request; this.changed = changed; this.workspace = ''; this.status = {}; this.busy = false; this.error = ''; this.sequence = 0; this.importSources = null; this.importPreview = null; this.importPartial = null; this.defaults = null; this.previewEpoch = 0; this.resetAuto(); }
  /** Auto-approval and trusted-folder state lives apart from `busy`, so "Disable now" is never blocked by another call. */
  resetAuto() { this.autoEpoch = (this.autoEpoch || 0) + 1; this.auto = null; this.autoUnconfirmedPackages = new Set(); this.autoShownPackage = ''; this.autoError = ''; this.autoClockSkew = 0; this.trust = null; this.trustError = ''; this.trustUnconfirmedSlots = []; this.trustWriteUnconfirmed = false; this.autoPackage = ''; this.autoSeq = 0; this.trustSeq = 0; }
  get autoUnconfirmedPackage() { const shown = this.auto?.packageName || this.autoShownPackage; return this.autoUnconfirmedPackages.has(shown) ? shown : ''; }
  get autoUnconfirmed() { return !!this.autoUnconfirmedPackage; }
  /** True after any 503 on a trust write until a read succeeds (a PUT or a DELETE by path names no slot), or while a slot is flagged. */
  get trustUnconfirmed() { return this.trustWriteUnconfirmed || this.trustUnconfirmedSlots.length > 0; }
  /** Drops the reviewed preview (and any in-flight preview result) when the import selection changes. */
  invalidatePreview() { this.previewEpoch++; if (this.importPreview) { this.importPreview = null; this.changed(); } }
  setWorkspace(workspace) { this.workspace = workspace; this.sequence++; this.busy = false; this.error = ''; this.status = {}; this.importSources = null; this.importPreview = null; this.importPartial = null; this.defaults = null; this.previewEpoch++; this.resetAuto(); this.changed(); return workspace ? this.call('status') : Promise.resolve(); }
  async call(action, body) {
    // Installation-level actions need no workspace folder.
    const installation = action === 'installation-status' || (['oauth/configure', 'oauth/connect', 'oauth/complete', 'oauth/disconnect'].includes(action) && body?.target === 'installation');
    if ((!this.workspace && !installation) || this.busy) return;
    const query = this.workspace ? `?workspaceFolder=${encodeURIComponent(this.workspace)}` : '';
    const epoch = this.previewEpoch;
    // Each preview attempt starts without an approvable preview, so a failed one cannot leave the old one active.
    if (action === 'import/preview') this.importPreview = null;
    const seq = ++this.sequence; this.busy = true; this.error = ''; this.changed();
    try {
      const r = await this.request(`/api/devices/android/play/${action}${query}`, { method: body === undefined ? 'GET' : 'POST', cache: 'no-store', ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
      const result = await r.json();
      if (!r.ok) throw new Error(result.error || 'play-request-failed');
      if (seq !== this.sequence) return;
      if (action === 'status' || action === 'installation-status') this.status = result;
      if (action === 'import/sources') this.importSources = result;
      if (action === 'import/preview') { if (epoch === this.previewEpoch) { this.importPreview = result; this.importPartial = null; } }
      if (action === 'import/apply') {
        this.importPreview = null;
        this.importPartial = result.state === 'partial' ? (result.parts || null) : null;
        this.status = {
          ...this.status,
          configured: !!result.oauth || this.status.configured,
          signingConfigured: !!result.signing || this.status.signingConfigured,
          fingerprint: result.signing?.fingerprint || this.status.fingerprint,
        };
      }
      if (action === 'release-defaults') this.defaults = result;
      if (result.catalog) this.status = { ...this.status, catalog: result.catalog };
      if (result.release) this.status = { ...this.status, release: result.release };
      return result;
    } catch (e) { if (seq === this.sequence) { this.error = e.message; if (action === 'import/apply') { this.importPreview = null; this.importPartial = null; } if (action === 'submit' && this.status.release) this.status = { ...this.status, release: { ...this.status.release, state: 'refresh-required' } }; } }
    finally { if (seq === this.sequence) { this.busy = false; this.changed(); } }
  }
  /**
   * One request of the auto-approval endpoints. Deliberately independent of `busy` and `sequence`; a result that
   * arrives after the folder changed is dropped. Returns the JSON body on success, `null` on any failure.
   */
  /** @param {string} method @param {string} subpath @param {{ query?: Record<string, string>, body?: any, quiet?: boolean }} [options] */
  async autoCall(method, subpath, { query = {}, body, quiet = false } = {}) {
    if (!this.workspace) return null;
    const epoch = this.autoEpoch;
    const params = new URLSearchParams({ workspaceFolder: this.workspace, ...query });
    const target = subpath === 'build-folders' ? 'trust' : 'auto';
    const requestedPackage = query.packageName || body?.packageName || '';
    // Only the newest call of each kind may update the view: an older GET never overwrites a later DELETE or a 503 warning.
    const seq = target === 'auto' ? ++this.autoSeq : ++this.trustSeq;
    const current = () => epoch === this.autoEpoch && seq === (target === 'auto' ? this.autoSeq : this.trustSeq);
    try {
      const r = await this.request(`/api/devices/android/play/auto-approve${subpath === 'build-folders' ? '/build-folders' : ''}?${params}`, { method, cache: 'no-store', ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
      const result = await r.json();
      if (!r.ok) throw Object.assign(new Error(result.error || 'play-request-failed'), { code: result.error });
      if (!current()) return null;
      if (target === 'auto') {
        this.auto = result;
        this.autoShownPackage = requestedPackage;
        if (result.unconfirmed === true || result.mode === 'unconfirmed') this.autoUnconfirmedPackages.add(requestedPackage);
        else this.autoUnconfirmedPackages.delete(requestedPackage);
        this.autoClockSkew = Number(result.serverTime) ? Number(result.serverTime) - Date.now() : 0; this.autoError = '';
      }
      else { this.trust = result; this.trustError = ''; this.trustWriteUnconfirmed = false; this.trustUnconfirmedSlots = [...new Set([...(result.folders || []), ...(result.repairSlots || [])].filter((row) => row.unconfirmed).map((row) => row.slot))]; }
      this.changed();
      return result;
    } catch (e) {
      if (!current()) return null;
      if (target === 'auto') {
        if (e.code === 'secret-store-write-unconfirmed') { this.auto = null; this.autoShownPackage = requestedPackage; this.autoUnconfirmedPackages.add(requestedPackage); }
        if (!quiet) this.autoError = e.message;
      } else if (e.code === 'secret-store-write-unconfirmed') {
        // Only the slot is blocked; the package setting is unaffected. Reload the list so the slot can be retried by number.
        this.trustWriteUnconfirmed = true;
        if (Number.isInteger(body?.slot)) this.trustUnconfirmedSlots = [...new Set([...this.trustUnconfirmedSlots, body.slot])]; this.trustError = '';
        this.changed();
        void this.loadTrust();
        return null;
      } else if (!quiet) this.trustError = e.message;
      this.changed();
      return null;
    }
  }
  loadAuto(packageName, quiet = true) { this.autoPackage = packageName; return packageName ? this.autoCall('GET', '', { query: { packageName }, quiet }) : Promise.resolve(null); }
  setAuto(packageName, mode) { this.autoPackage = packageName; return this.autoCall('PUT', '', { body: { packageName, mode } }); }
  disableAuto(packageName) { this.autoPackage = packageName; return this.autoCall('DELETE', '', { body: { packageName } }); }
  loadTrust(quiet = true) { return this.autoCall('GET', 'build-folders', { quiet }); }
  addTrust(path, worktrees) { return this.autoCall('PUT', 'build-folders', { body: { path, worktrees } }); }
  removeTrust(target) { return this.autoCall('DELETE', 'build-folders', { body: target }); }
}
