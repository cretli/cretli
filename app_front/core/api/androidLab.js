import { cretliApiFetch } from '../../lib/cretliApiRequest.js';

/**
 * Android Lab REST client (fleet, release windows, test runs, artifacts).
 * The workspace is captured per instance: a response of an old instance can be
 * recognised and dropped by the caller after the header workspace switches.
 * Errors carry `code` (server `error`), `status` and the raw `body`, so the
 * `consent-required` presentation reaches the UI unchanged.
 * @param {{ workspaceFolder?: string }} [scope]
 * @param {typeof cretliApiFetch} [request]
 */
export function createAndroidLabApi(scope = {}, request = cretliApiFetch) {
  const folder = String(scope.workspaceFolder || '');
  const base = '/api/devices/android';
  const enc = encodeURIComponent;
  const withScope = (path) => `${base}${path}${path.includes('?') ? '&' : '?'}workspaceFolder=${enc(folder)}`;
  /** @param {string} path @param {string} [method] @param {unknown} [body] */
  async function call(path, method = 'GET', body) {
    const response = await request(withScope(path), {
      method,
      cache: 'no-store',
      ...(body !== undefined ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.ok === false) {
      throw Object.assign(new Error(data.error || `HTTP ${response.status}`), { status: response.status, code: data.error || `http-${response.status}`, body: data });
    }
    return data;
  }
  return {
    workspace: folder,
    fleet: ({ classify = true } = {}) => call(`/fleet${classify ? '?classify=1' : ''}`),
    patchDevice: (id, patch) => call(`/fleet/${enc(id)}`, 'PATCH', patch),
    removeDevice: (id) => call(`/fleet/${enc(id)}`, 'DELETE'),
    release: (id, minutesOrOptions) => call(
      `/fleet/${enc(id)}/release`,
      'POST',
      minutesOrOptions && typeof minutesOrOptions === 'object' ? minutesOrOptions : { minutes: minutesOrOptions },
    ),
    releasePermanent: (id) => call(`/fleet/${enc(id)}/release`, 'POST', { permanent: true }),
    revoke: (id) => call(`/fleet/${enc(id)}/release`, 'POST', { revoke: true }),
    refreshFacts: (id) => call(`/fleet/${enc(id)}/facts`, 'POST', {}),
    reconnect: () => call('/fleet/reconnect', 'POST', {}),
    mergeDevices: (id, otherId) => call(`/fleet/${enc(id)}/merge`, 'POST', { otherId }),
    connectDevice: (id) => call(`/fleet/${enc(id)}/connect`, 'POST', {}),
    setTcpip: (id, enabled) => call(`/fleet/${enc(id)}/tcpip`, 'POST', { enabled }),
    addEndpoint: (id, host, port) => call(`/fleet/${enc(id)}/endpoints`, 'POST', { host, port }),
    removeEndpoint: (id, host) => call(`/fleet/${enc(id)}/endpoints/${enc(host)}`, 'DELETE'),
    emulatorStatus: () => call('/emulator/status'),
    /** Owner approval of an AVD without a project. @param {string} avd @param {'project'|'clean'} mode */
    approveAvd: (avd, mode) => call('/emulator/approve', 'POST', { avd, mode }),
    suites: () => call('/test-suites'),
    /** @param {{ suite: string, devices?: string[]|'pool', shard?: boolean, consent?: { hash: string } }} input */
    startRun: (input) => call('/test-runs', 'POST', input),
    moduleContext: (moduleId = '', chatId = '') => call(`/module-context?${new URLSearchParams({ ...(moduleId ? { moduleId } : {}), ...(chatId ? { chatId } : {}) })}`),
    compare: (beforeId, afterId, masks = [], chatId = '') => call('/compare', 'POST', { beforeId, afterId, masks, chatId }),
    runs: () => call('/test-runs'),
    run: (id) => call(`/test-runs/${enc(id)}`),
    cancel: (id) => call(`/test-runs/${enc(id)}/cancel`, 'POST', {}),
    /** On-demand still capture through the existing screenshot route (not persisted). */
    async thumbnail(serial) {
      const response = await request(withScope('/screenshot'), {
        method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ serial }),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw Object.assign(new Error(data.error || `HTTP ${response.status}`), { status: response.status, code: data.error || `http-${response.status}` });
      }
      return response.blob();
    },
    /** Same-origin artifact URL; the route checks workspace, run and device key. */
    artifactUrl: (runId, deviceKey, name) => withScope(`/test-runs/${enc(runId)}/artifacts/${enc(deviceKey)}/${String(name).split('/').map(enc).join('/')}`),
    /** Wireless Debugging pairing (owner browser session + workspace scope + no-store). */
    createPairing: (mode) => call('/pairing', 'POST', { mode }),
    getPairing: (id) => call(`/pairing/${enc(id)}`),
    /** @param {string} id @param {{ host: string, pairPort: number, code: string, connectPort?: number }} body */
    submitPairingCode: (id, body) => call(`/pairing/${enc(id)}/pair`, 'POST', body),
    connectPairing: (id, connectPort) => call(`/pairing/${enc(id)}/connect`, 'POST', { connectPort }),
    cancelPairing: (id) => call(`/pairing/${enc(id)}`, 'DELETE'),
    /** "Use this device here": registers a `host:port` transport or makes another project's entry global. */
    adoptDevice: (serial) => call('/fleet/adopt', 'POST', { serial }),
    /** Marks a registered device with its provisioned helper serial. */
    enableHelper: (id, serial) => call(`/fleet/${enc(id)}/helper`, 'POST', { enabled: true, serial }),
    /** Registers a device enabled over USB (`adb tcpip 5555`) by the mobile helper and connects it. */
    registerTcpip: (input) => call('/fleet/register-tcpip', 'POST', input),
    /** "Update address": points an offline registered entry at the live wireless-debugging endpoint of the same phone. */
    rebindDevice: (id, serial) => call(`/fleet/${enc(id)}/rebind`, 'POST', { serial }),
  };
}
