import { createAndroidLabApi } from '../../core/api/androidLab.js';
import { compareRuns, defaultSelection, isActiveRun, retryTargets } from './androidLabModel.js';
import { snapshotModuleOperationTarget } from '../../../lib/projects/module-operation-target.js';

/** Poll errors that end polling at once; other errors stop after MAX_POLL_FAILURES in a row. */
const POLL_FATAL_STATUSES = Object.freeze([401, 403, 404]);
const MAX_POLL_FAILURES = 5;

/**
 * Android Lab state: fleet, suites, the selected run (with polling), history
 * and comparison. Every async result is tagged with the workspace generation;
 * a response that arrives after a workspace switch is dropped, so one project
 * never shows another project's devices or runs.
 */
export class AndroidLabState {
  /**
   * @param {{ createApi?: typeof createAndroidLabApi, changed?: () => void, now?: () => number, urls?: { createObjectURL: (b: Blob) => string, revokeObjectURL: (u: string) => void },
   *   setTimer?: (fn: () => void, ms: number) => any, clearTimer?: (id: any) => void, pollMs?: number }} [options]
   */
  constructor({ createApi = createAndroidLabApi, changed = () => {}, now = Date.now, urls = URL, setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (id) => clearTimeout(id), pollMs = 1500 } = {}) {
    this.createApi = createApi; this.changed = changed; this.now = now; this.urls = urls;
    this.setTimer = setTimer; this.clearTimer = clearTimer; this.pollMs = pollMs;
    this.generation = 0; this.workspace = ''; this.api = null; this.disposed = false;
    this.reset();
  }
  reset() {
    this.fleet = []; this.fleetLoaded = false; this.fleetBusy = false; this.fleetError = '';
    this.profiles = []; this.profile = ''; this.compareMaskText = '[]'; this.compareGeneration = 0; this.suites = []; this.configPath = ''; this.suitesError = ''; this.suite = '';
    this.selected = []; this.selectionTouched = false; this.moduleContext = null; this.moduleId = '';
    this.runs = []; this.run = null; this.runBusy = false; this.runError = '';
    this.consent = null; this.comparison = null; this.busyDevice = ''; this.deviceError = null; this.connectResults = {};
    this.thumbs = new Map(); this.pollTimer = null; this.pollFailures = 0; this.pollError = '';
  }
  dispose() {
    this.generation++; this.disposed = true;
    if (this.pollTimer) this.clearTimer(this.pollTimer);
    this.pollTimer = null;
    for (const url of this.thumbs.values()) this.urls.revokeObjectURL(url);
    this.thumbs = new Map();
  }
  /** Runs `fn` and applies its result only when the workspace did not change meanwhile. */
  async guarded(fn, apply, fail) {
    const generation = this.generation;
    try {
      const value = await fn();
      if (generation !== this.generation) return undefined;
      return apply(value);
    } catch (err) {
      if (generation !== this.generation) return undefined;
      return fail ? fail(err) : undefined;
    } finally {
      if (generation === this.generation) this.changed();
    }
  }
  async setWorkspace(workspace) {
    if (workspace === this.workspace && this.api && !this.disposed) return;
    this.dispose(); this.reset(); this.disposed = false;
    this.workspace = workspace || '';
    this.api = this.workspace ? this.createApi({ workspaceFolder: this.workspace }) : null;
    this.changed();
    if (this.api) await Promise.all([this.loadFleet(), this.loadSuites(), this.loadRuns(), this.loadModuleContext()]);
  }
  async loadModuleContext(moduleId = '') {
    if (!this.api?.moduleContext) return;
    const api = this.api;
    const chatId = globalThis.document?.querySelector('.chat-tab-pane.active')?.getAttribute('data-chat-id') || '';
    await this.guarded(() => api.moduleContext(moduleId, chatId), (data) => {
      this.moduleContext = data;
      this.moduleId = data?.module?.id || '';
    }, () => { this.moduleContext = null; this.moduleId = ''; });
  }
  async selectModule(moduleId) { await this.loadModuleContext(moduleId); }
  /** Re-initialises after dispose() (element re-attached): reloads and resumes the shown run. */
  async resume() {
    if (!this.disposed || !this.workspace) return;
    const runId = this.run?.id;
    await this.setWorkspace(this.workspace);
    if (runId) await this.openRun(runId);
  }
  async loadFleet() {
    if (!this.api) return;
    this.fleetBusy = true; this.fleetError = ''; this.changed();
    const api = this.api;
    await this.guarded(() => api.fleet({ classify: true }), (data) => {
      this.fleet = data.devices || [];
      const targets = new Set(this.fleet.map((row) => row.device?.id || row.serial));
      this.selected = this.selectionTouched ? this.selected.filter((t) => targets.has(t)) : defaultSelection(this.fleet, this.now());
    }, (err) => { this.fleetError = err.code || err.message; });
    if (api === this.api) { this.fleetBusy = false; this.fleetLoaded = true; this.changed(); }
  }
  async loadSuites() {
    if (!this.api) return;
    const api = this.api;
    await this.guarded(() => api.suites(), (data) => {
      this.profiles = data.profiles || []; if (!this.profiles.includes(this.profile)) this.profile = ''; this.suites = data.suites || []; this.configPath = data.configPath || '';
      if (!this.suites.some((s) => s.name === this.suite)) this.suite = this.suites[0]?.name || '';
    }, (err) => { this.suites = []; this.suitesError = err.code || err.message; });
  }
  async loadRuns() {
    if (!this.api) return;
    const api = this.api;
    await this.guarded(() => api.runs(), (data) => { this.runs = data.runs || []; }, (err) => { this.runError = err.code || err.message; });
  }
  toggleDevice(target) {
    this.selectionTouched = true;
    this.selected = this.selected.includes(target) ? this.selected.filter((t) => t !== target) : [...this.selected, target];
    this.changed();
  }
  /** Device mutation (profile, release, facts): reloads the fleet afterwards. */
  async deviceAction(id, fn) {
    if (!this.api || this.busyDevice) return;
    const api = this.api;
    this.busyDevice = id; this.deviceError = null; this.changed();
    await this.guarded(() => fn(api), () => {}, (err) => { this.deviceError = { id, code: err.code || err.message }; });
    if (api !== this.api) return;
    this.busyDevice = '';
    await this.loadFleet();
  }
  patchDevice(id, patch) { return this.deviceAction(id, (api) => api.patchDevice(id, patch)); }
  release(id, minutesOrOptions) { return this.deviceAction(id, (api) => api.release(id, minutesOrOptions)); }
  releasePermanent(id) { return this.release(id, { permanent: true }); }
  revoke(id) { return this.deviceAction(id, (api) => api.revoke(id)); }
  refreshFacts(id) { return this.deviceAction(id, (api) => api.refreshFacts(id)); }
  reconnect() { return this.connecting('*', (api) => api.reconnect()); }
  connectDevice(id) { return this.connecting(id, (api) => api.connectDevice(id)); }
  /** Keeps the per-device outcome of a connect so the panel can say how it went. */
  connecting(id, fn) {
    return this.deviceAction(id, async (api) => {
      const data = await fn(api);
      if (api === this.api) this.connectResults = Object.fromEntries((data?.results || []).map((r) => [r.id, r]));
      return data;
    });
  }
  mergeDevices(id, otherId) { return this.deviceAction(id, (api) => api.mergeDevices(id, otherId)); }
  setTcpip(id, enabled) { return this.deviceAction(id, (api) => api.setTcpip(id, enabled)); }
  addEndpoint(id, host, port) { return this.deviceAction(id, (api) => api.addEndpoint(id, host, port)); }
  removeEndpoint(id, host) { return this.deviceAction(id, (api) => api.removeEndpoint(id, host)); }
  /**
   * One click "use this device here" (server `fleet.adopt`): registers an
   * unknown `host:port` transport as a personal pool device, or shares
   * another project's entry with this one. Agents still need a human-release window.
   * @param {string} serial
   */
  adoptDevice(serial) { return this.deviceAction(serial, (api) => api.adoptDevice(serial)); }
  /**
   * "Update address" (server `fleet.rebind`): the registered entry takes the live
   * wireless-debugging host:port of the same phone and reconnects.
   * @param {string} id registry id @param {string} serial live mDNS serial
   */
  rebindDevice(id, serial) { return this.deviceAction(id, (api) => api.rebindDevice(id, serial)); }
  /** On-demand thumbnail of one device (existing capture route), never a stream. */
  async thumbnail(serial) {
    if (!this.api || this.busyDevice) return;
    const api = this.api;
    this.busyDevice = serial; this.deviceError = null; this.changed();
    await this.guarded(() => api.thumbnail(serial), (blob) => {
      const old = this.thumbs.get(serial);
      if (old) this.urls.revokeObjectURL(old);
      this.thumbs.set(serial, this.urls.createObjectURL(blob));
    }, (err) => { this.deviceError = { id: serial, code: err.code || err.message }; });
    if (api === this.api) { this.busyDevice = ''; this.changed(); }
  }
  /**
   * Starts a run. Without a grant the server answers `consent-required` with
   * the presentation; it is kept with the request until the human answers.
   * @param {{ suite?: string, devices?: string[], profile?: string|null }} [input]
   */
  async start(input = {}) {
    if (!this.api || this.runBusy) return null;
    /** @type {Record<string, any>} */
    const request = { suite: input.suite || this.suite, devices: input.devices || [...this.selected], ...((Object.hasOwn(input, 'profile') ? input.profile : this.profile) ? { profile: Object.hasOwn(input, 'profile') ? input.profile : this.profile } : {}) };
    if (!request.suite || !request.devices.length) { this.runError = !request.suite ? 'suite-required' : 'devices-required'; this.changed(); return null; }
    const context = this.moduleContext;
    if (context?.availableModules?.length > 1 && !context?.module) {
      this.runError = 'module-selection-required'; this.changed(); return null;
    }
    if (context?.module) {
      const target = snapshotModuleOperationTarget(context, request.devices.length === 1 ? request.devices[0] : '', request.devices);
      if (target.ok === false) { this.runError = target.error; this.changed(); return null; }
      request.operationTarget = target;
    }
    return this.submit(request);
  }
  async submit(request) {
    const api = this.api;
    this.runBusy = true; this.runError = ''; this.changed();
    const result = await this.guarded(() => api.startRun(request), (data) => {
      this.consent = null;
      this.showRun(data.run);
      this.runs = [data.run, ...this.runs.filter((r) => r.id !== data.run.id)];
      return 'started';
    }, (err) => {
      if (err.code === 'consent-required' && err.body?.consent) { this.consent = { presentation: err.body.consent, request }; return 'consent'; }
      this.consent = null; this.runError = err.code || err.message; return null;
    });
    if (api === this.api) { this.runBusy = false; this.changed(); }
    return result ?? null;
  }
  /** "Allow and run": repeats the same request with the shown config hash. */
  approveConsent() {
    if (!this.consent) return Promise.resolve(null);
    const { presentation, request } = this.consent;
    return this.submit({ ...request, consent: { hash: presentation.hash } });
  }
  dismissConsent() { this.consent = null; this.changed(); }
  /** Repeats the shown run's suite on its failed devices only. */
  retryFailed() {
    const devices = retryTargets(this.run);
    if (!this.run || !devices.length) return Promise.resolve(null);
    return this.start({ suite: this.run.suite, devices, profile: this.run.profileName });
  }
  showRun(run) {
    if (this.pollTimer) this.clearTimer(this.pollTimer);
    this.pollTimer = null;
    this.run = run || null;
    this.pollFailures = 0; this.pollError = '';
    if (isActiveRun(this.run)) this.schedulePoll();
    this.changed();
  }
  async openRun(id) {
    if (!this.api) return;
    const api = this.api;
    await this.guarded(() => api.run(id), (data) => this.showRun(data.run), (err) => { this.runError = err.code || err.message; });
  }
  schedulePoll() {
    const generation = this.generation, runId = this.run?.id;
    this.pollTimer = this.setTimer(() => { this.pollTimer = null; void this.poll(generation, runId); }, this.pollMs);
  }
  async poll(generation, runId) {
    if (generation !== this.generation || this.run?.id !== runId || !this.api) return;
    const api = this.api;
    let stop = false;
    await this.guarded(() => api.run(runId), (data) => {
      if (this.run?.id !== runId) return;
      this.run = data.run; this.pollFailures = 0;
      this.runs = this.runs.map((r) => (r.id === runId ? data.run : r));
    }, (err) => {
      // A gone run (retention) or a lost session never recovers by retrying; transient errors get a few tries.
      this.pollFailures++;
      if (POLL_FATAL_STATUSES.includes(err.status) || this.pollFailures >= MAX_POLL_FAILURES) { stop = true; this.pollError = err.code || err.message || 'poll-failed'; }
    });
    if (generation !== this.generation || this.run?.id !== runId || stop) return;
    if (isActiveRun(this.run)) this.schedulePoll();
    else { await this.loadRuns(); void this.loadFleet(); }
  }
  async cancel() {
    if (!this.api || !this.run) return;
    const api = this.api, runId = this.run.id;
    await this.guarded(() => api.cancel(runId), (data) => { if (this.run?.id === runId && data.run) this.run = { ...this.run, ...data.run }; }, (err) => { this.runError = err.code || err.message; });
  }
  /** Loads two runs and computes the per-device status change. */
  async compare(beforeId, afterId) {
    const generation = ++this.compareGeneration;
    this.comparison = null; this.runError = '';
    if (!this.api || !beforeId || !afterId || beforeId === afterId) { this.changed(); return; }
    const api = this.api;
    await this.guarded(() => Promise.all([api.run(beforeId), api.run(afterId)]), ([a, b]) => {
      if (generation !== this.compareGeneration) return;
      this.comparison = { before: a.run, after: b.run, rows: compareRuns(a.run, b.run), visual: null, visualError: '' };
    }, err => { if (generation === this.compareGeneration) this.runError = err.code || err.message; });
    if (!this.comparison || generation !== this.compareGeneration || api !== this.api) return;
    let masks;
    try { masks = JSON.parse(this.compareMaskText); }
    catch { this.comparison.visualError = 'compare-invalid-mask'; this.changed(); return; }
    const chatId = globalThis.document?.querySelector('.chat-tab-pane.active')?.getAttribute('data-chat-id') || '';
    await this.guarded(() => api.compare(beforeId, afterId, masks, chatId), visual => {
      if (generation === this.compareGeneration) this.comparison.visual = visual;
    }, err => { if (generation === this.compareGeneration) this.comparison.visualError = err.code || err.message; });
  }

  artifactUrl(deviceKey, file) { return this.api && this.run ? this.api.artifactUrl(this.run.id, deviceKey, file) : ''; }
}
