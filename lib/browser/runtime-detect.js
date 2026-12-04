/**
 * Browser runtime feature detection.
 *
 * Production uses `playwright-core` (the plan forbids pulling @playwright/test
 * into the server path). Detection is lazy and non-fatal: a missing package,
 * missing Chromium binary or an unsupported host yields a controlled
 * `browser-unavailable` / `unsupported-platform` status instead of a crash.
 */

import { existsSync, readFileSync } from 'fs';
import { execFileSync } from 'child_process';
import { createRequire } from 'module';
import path from 'path';
import dns from 'node:dns/promises';
import net from 'node:net';
import { readChildPids } from './process-tree.js';
import { resolveBrowserNetworkBoundary } from './network-boundary.js';

export const CDP_PROBE_MAX_BYTES = 1024 * 1024;
export const CDP_PROBE_TIMEOUT_MS = 5000;

export const BROWSER_RUNTIME_STATUS = Object.freeze({
  AVAILABLE: 'available',
  UNAVAILABLE: 'browser-unavailable',
  UNSUPPORTED_PLATFORM: 'unsupported-platform',
});

function isPrivateCdpAddress(address) {
  const value = String(address || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIP(value) === 4) {
    const octets = value.split('.').map(Number);
    // Keep ordinary link-local support, but never permit well-known cloud
    // metadata endpoints as the CDP control plane.
    if (value === '169.254.169.254' || value === '169.254.170.2' || value === '100.100.100.200') return false;
    return octets[0] === 10 || octets[0] === 127 || (octets[0] === 169 && octets[1] === 254)
      || (octets[0] === 192 && octets[1] === 168)
      || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31);
  }
  if (net.isIP(value) === 6) {
    if (value === 'fd00:ec2::254' || value === 'fd00:ec2::253' || value === 'fd20:ce::254') return false;
    return value === '::1' || value.startsWith('fe8') || value.startsWith('fe9')
      || value.startsWith('fea') || value.startsWith('feb') || value.startsWith('fc') || value.startsWith('fd');
  }
  return false;
}

async function readCdpProbeBody(response, maxBytes) {
  const contentLength = response?.headers?.get?.('content-length')
    || response?.headers?.['content-length'] || response?.headers?.['Content-Length'];
  if (contentLength && Number(contentLength) > maxBytes) throw new Error('CDP /json/version response is too large');
  if (response?.body?.getReader) {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value?.byteLength || 0;
      if (total > maxBytes) {
        await reader.cancel?.();
        throw new Error('CDP /json/version response is too large');
      }
      chunks.push(part.value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return new TextDecoder().decode(bytes);
  }
  if (typeof response?.arrayBuffer === 'function') {
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > maxBytes) throw new Error('CDP /json/version response is too large');
    return new TextDecoder().decode(new Uint8Array(buffer));
  }
  if (typeof response?.json === 'function') return JSON.stringify(await response.json());
  throw new Error('CDP /json/version response has no readable body');
}

function rejectCdpUrl(raw, schemes) {
  let url;
  try { url = new URL(String(raw || '')); } catch { throw new Error('CRETLI_BROWSER_CDP_URL must be a valid URL'); }
  if (!schemes.includes(url.protocol) || url.username || url.password || url.hash) {
    const accepted = schemes.some((scheme) => scheme === 'ws:' || scheme === 'wss:') ? 'ws(s)' : 'http(s)';
    throw new Error(`CRETLI_BROWSER_CDP_URL must be an ${accepted} URL without credentials`);
  }
  if (url.pathname === '/' || url.pathname === '') url.pathname = '';
  return url;
}

export async function resolveCdpEndpoint(raw, options = {}) {
  const endpoint = rejectCdpUrl(raw, ['http:', 'https:']);
  const allowlist = new Set(String(options.allowlist || '').split(',').map((v) => v.trim().toLowerCase()).filter(Boolean));
  const hostname = endpoint.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const literal = net.isIP(hostname) ? hostname : null;
  let addresses = literal ? [literal] : [];
  if (!literal) {
    if (hostname !== 'localhost' && !allowlist.has(hostname)) {
      throw new Error('CDP host must be loopback or explicitly allowlisted');
    }
    const lookup = options.lookup || dns.lookup;
    const result = await lookup(hostname, { all: true, verbatim: true });
    addresses = (Array.isArray(result) ? result : [{ address: result }]).map((item) => item.address).filter(Boolean);
  }
  if (!addresses.length || addresses.some((address) => !isPrivateCdpAddress(address))) {
    throw new Error('CDP host DNS must resolve only to private, link-local, or loopback addresses');
  }
  let literalIp = addresses[0];
  const fetchImpl = options.fetch || globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('CDP endpoint validation requires fetch');
  const probe = new URL(endpoint.toString());
  probe.protocol = probe.protocol === 'https:' ? 'https:' : 'http:';
  probe.hostname = literalIp.includes(':') ? `[${literalIp}]` : literalIp;
  probe.pathname = '/json/version';
  probe.search = '';
  const controller = new AbortController();
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
    ? Math.min(Number(options.timeoutMs), 30000) : CDP_PROBE_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  let body;
  try {
    // localhost can resolve to both ::1 and 127.0.0.1 while Chrome listens on
    // only one family. Try only the already validated addresses, within one deadline.
    for (const address of addresses) {
      literalIp = address;
      probe.hostname = address.includes(':') ? `[${address}]` : address;
      try {
        response = await fetchImpl(probe, { headers: { host: endpoint.host }, redirect: 'error', signal: controller.signal });
        break;
      } catch (error) {
        if (controller.signal.aborted || address === addresses.at(-1)) {
          const code = error?.cause?.code || error?.code;
          if (typeof code === 'string' && /^E[A-Z_]+$/.test(code)) {
            throw new Error(`CDP connection failed (${code}). Check that Chrome is running with remote debugging and the configured endpoint is reachable.`, { cause: error });
          }
          throw error;
        }
      }
    }
    if (!response?.ok) throw new Error(`CDP endpoint returned HTTP ${response?.status || 'error'}`);
    body = await readCdpProbeBody(response, CDP_PROBE_MAX_BYTES);
  } finally {
    clearTimeout(timer);
  }
  let version;
  try { version = JSON.parse(body); } catch { throw new Error('CDP /json/version response is not valid JSON'); }
  const wsRaw = version?.webSocketDebuggerUrl || version?.webSocketUrl;
  const ws = rejectCdpUrl(wsRaw, ['ws:', 'wss:']);
  ws.hostname = literalIp.includes(':') ? `[${literalIp}]` : literalIp;
  if (endpoint.port) ws.port = endpoint.port;
  ws.username = '';
  ws.password = '';
  return { endpoint: ws.toString(), version: version?.Browser || version?.browser || null, address: literalIp };
}

export async function createCdpDriver(chromium, config = {}) {
  let resolved = await resolveCdpEndpoint(config.url, config);
  let connecting = null;
  let browser = null;
  let listener = null;
  const driver = {
    name: 'playwright-cdp', mode: 'external-cdp', version: resolved.version, executablePath: null,
    connected: /** @type {boolean | 'unknown'} */ ('unknown'),
    onConnectionChange(fn) { listener = typeof fn === 'function' ? fn : null; },
    async connect() {
      // Sessions share a connection; refresh discovery after Chrome restarts,
      // because its /devtools/browser identifier changes on every launch.
      if (browser && (typeof browser.isConnected !== 'function' || browser.isConnected())) return browser;
      if (connecting) return connecting;
      connecting = (async () => {
        try {
          resolved = await resolveCdpEndpoint(config.url, config);
          driver.version = resolved.version;
          const connectedBrowser = await chromium.connectOverCDP(resolved.endpoint, {
            timeout: Number(config.timeoutMs) > 0 ? Math.min(Number(config.timeoutMs), 30000) : CDP_PROBE_TIMEOUT_MS,
          });
          browser = connectedBrowser;
          driver.connected = true;
          listener?.(true);
          connectedBrowser?.on?.('disconnected', () => {
            if (browser !== connectedBrowser) return;
            browser = null;
            driver.connected = false;
            listener?.(false);
          });
          return connectedBrowser;
        } catch (error) {
          browser = null;
          driver.connected = false;
          listener?.(false);
          throw error;
        }
      })();
      try { return await connecting; }
      finally { connecting = null; }
    },
    getProcessId() { return null; },
  };
  return driver;
}

/** Secret/identity env vars Chromium must never inherit from the Cretli server. */
export const BROWSER_ENV_DENYLIST = Object.freeze([
  'CODEX_SESSION_ID',
  'CODEX_THREAD_ID',
]);

/** Must not widen Browser egress when Chromium inherits the server environment. */
export const BROWSER_PROXY_ENV_DENYLIST = Object.freeze([
  'HTTP_PROXY',
  'http_proxy',
  'HTTPS_PROXY',
  'https_proxy',
  'ALL_PROXY',
  'all_proxy',
  'NO_PROXY',
  'no_proxy',
]);

/**
 * Baseline Chromium flags that are applied to every Browser launch.
 *
 * WebRTC opens its own UDP sockets outside `context.route`, so a hostile page on
 * an allowlisted origin could otherwise reach loopback/RFC1918/metadata
 * addresses. `disable_non_proxied_udp` makes ICE gather candidates only through
 * a configured proxy; with no proxy there are no direct candidates, so the
 * bypass is closed for the default deployment. TCP/TURN relays and a future
 * change of Chromium's flag semantics stay a documented residual risk (see
 * SECURITY.md), because Playwright has no API that removes WebRTC entirely.
 */
export const CHROMIUM_BASE_ARGS = Object.freeze([
  '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  // Newer Chromium blocks requests to loopback/private targets from pages it
  // classes as non-local (net::ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS),
  // which breaks the opt-in self-origin preview. The Cretli URL policy
  // (allowlist, SSRF and DNS-pinning checks) is the gate for these sessions.
  '--disable-features=LocalNetworkAccessChecks,BlockInsecurePrivateNetworkRequests',
]);

/**
 * Builds the environment passed to the Chromium child process. A Cretli server
 * can itself run inside a Codex turn, so the browser must not inherit the
 * parent's Codex session/thread identity (same rule as the Codex CLI child).
 * @param {Record<string, string | undefined>} [baseEnv]
 * @returns {Record<string, string>}
 */
export function buildChromiumProcessEnv(baseEnv = process.env) {
  /** @type {Record<string, string>} */
  const env = {};
  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (typeof value === 'string') env[key] = value;
  }
  for (const key of BROWSER_ENV_DENYLIST) delete env[key];
  for (const key of BROWSER_PROXY_ENV_DENYLIST) delete env[key];
  return env;
}

/**
 * @param {string} [platform]
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @returns {boolean}
 */
export function isTermuxHost(platform = process.platform, env = process.env) {
  if (platform === 'android') return true;
  const prefix = typeof env?.PREFIX === 'string' ? env.PREFIX : '';
  if (prefix.includes('com.termux')) return true;
  return typeof env?.TERMUX_VERSION === 'string' && env.TERMUX_VERSION.trim() !== '';
}

/**
 * Wraps a Playwright `chromium` namespace in the small driver contract the
 * session manager consumes. Never injects `--no-sandbox` implicitly and always
 * passes `chromiumSandbox`, because Playwright itself defaults it to false.
 * @param {any} chromium
 * @param {{ version?: string|null, executablePath?: string|null, pinExecutablePath?: boolean, sandboxWarning?: string|null, allowNoSandbox?: boolean, networkBoundary?: any }} meta
 */
export function createPlaywrightDriver(chromium, meta = {}) {
  // Launches are serialized so the child-PID snapshot cannot attribute one
  // Chromium process to two concurrent sessions.
  let launchChain = Promise.resolve();
  return {
    name: 'playwright-core',
    version: meta.version || null,
    executablePath: meta.executablePath || null,
    sandboxWarning: meta.sandboxWarning || null,
    /**
     * @param {{ allowNoSandbox?: boolean, args?: string[] }} [options]
     */
    async launch(options = {}) {
      const run = async () => {
        const allowNoSandbox = options.allowNoSandbox === true || meta.allowNoSandbox === true;
        const args = [];
        for (const arg of CHROMIUM_BASE_ARGS) {
          if (!args.includes(arg)) args.push(arg);
        }
        if (Array.isArray(options.args)) {
          for (const arg of options.args) {
            if (typeof arg === 'string' && !args.includes(arg)) args.push(arg);
          }
        }
        if (allowNoSandbox && !args.includes('--no-sandbox')) args.push('--no-sandbox');
        const env = buildChromiumProcessEnv(/** @type {any} */ (options).env || /** @type {any} */ (meta).env || process.env);
        // Playwright appends --no-sandbox on its own unless chromiumSandbox is
        // true, so the sandbox must be requested explicitly for the opt-in
        // above to be the only way it gets disabled.
        const launchOptions = { headless: true, args, env, chromiumSandbox: !allowNoSandbox };
        // Playwright's own binary is left to Playwright: in headless mode it
        // picks chromium-headless-shell, and forcing the full Chrome build
        // breaks Page.captureScreenshot on recent revisions.
        if (meta.executablePath && meta.pinExecutablePath !== false) launchOptions.executablePath = meta.executablePath;
        if (meta.networkBoundary?.proxyServer) {
          // Explicit Playwright proxy only — no env-based bypass list.
          launchOptions.proxy = { server: meta.networkBoundary.proxyServer, bypass: '' };
        }
        const before = new Set(readChildPids(process.pid));
        const browser = await chromium.launch(launchOptions);
        const spawned = readChildPids(process.pid).find((pid) => !before.has(pid));
        if (spawned) {
          try {
            // Attached so the session manager can kill the tree on a hard
            // cleanup even though Playwright's Browser hides the process.
            browser.__cretliPid = spawned;
          } catch {
            // Browser may be sealed; killProcessTree still falls back to close().
          }
        }
        return browser;
      };
      const next = launchChain.then(run, run);
      launchChain = next.then(() => undefined, () => undefined);
      return next;
    },
    /**
     * Best-effort process id for a launched browser (Linux /proc snapshot or an
     * explicit `browser.process()` when the driver exposes one).
     * @param {any} browser
     * @returns {number|null}
     */
    getProcessId(browser) {
      try {
        const own = browser && typeof browser.process === 'function' ? browser.process() : null;
        if (own && Number.isInteger(own.pid)) return own.pid;
      } catch {
        // ignore
      }
      const marked = browser && Number.isInteger(browser.__cretliPid) ? browser.__cretliPid : null;
      return marked || null;
    },
  };
}

/** Common system Chromium/Chrome locations used as a Playwright fallback. */
export const SYSTEM_CHROMIUM_CANDIDATES = Object.freeze([
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/opt/google/chrome/chrome',
]);

/**
 * Resolves a system Chromium binary when Playwright's own download is missing.
 * `CRETLI_BROWSER_EXECUTABLE_PATH` wins so an operator can pin the binary.
 * @param {(path: string) => boolean} fileExists
 * @param {Record<string, string | undefined>} env
 * @returns {string|null}
 */
export function resolveSystemChromiumPath(fileExists, env = process.env) {
  const configured = typeof env?.CRETLI_BROWSER_EXECUTABLE_PATH === 'string'
    ? env.CRETLI_BROWSER_EXECUTABLE_PATH.trim()
    : '';
  if (configured && fileExists(configured)) return configured;
  for (const candidate of SYSTEM_CHROMIUM_CANDIDATES) {
    if (fileExists(candidate)) return candidate;
  }
  return null;
}

/** @param {string} text */
function parseChromiumMajor(text) {
  const match = /(\d+)\.\d+\.\d+/.exec(String(text || ''));
  return match ? Number(match[1]) : null;
}

/**
 * Chromium major version the installed playwright-core was built against
 * (from its `browsers.json`; the file is not in the package exports map).
 * @returns {number|null}
 */
export function readPlaywrightChromiumMajor() {
  try {
    const require = createRequire(import.meta.url);
    const pkgPath = require.resolve('playwright-core/package.json');
    const manifest = JSON.parse(readFileSync(path.join(path.dirname(pkgPath), 'browsers.json'), 'utf8'));
    const chromium = (manifest.browsers || []).find((b) => b.name === 'chromium');
    return parseChromiumMajor(chromium?.browserVersion);
  } catch {
    return null;
  }
}

/**
 * Major version of a Chromium binary from `--version`, or null when it cannot
 * be read within a short timeout.
 * @param {string} executablePath
 * @returns {number|null}
 */
export function readChromiumBinaryMajor(executablePath) {
  try {
    const out = execFileSync(executablePath, ['--version'], { timeout: 5000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return parseChromiumMajor(out);
  } catch {
    return null;
  }
}

/**
 * A system Chromium is usually a distro package that can lag far behind the
 * security fixes in Playwright's own build. Returns a warning sentence when
 * the binary is older than the Chromium playwright-core expects.
 * @param {number|null} binaryMajor
 * @param {number|null} expectedMajor
 * @returns {string|null}
 */
export function systemChromiumStaleWarning(binaryMajor, expectedMajor) {
  if (!Number.isInteger(binaryMajor) || !Number.isInteger(expectedMajor)) return null;
  if (/** @type {number} */ (binaryMajor) >= /** @type {number} */ (expectedMajor)) return null;
  return `System Chromium ${binaryMajor} is older than Chromium ${expectedMajor} expected by playwright-core and may miss security fixes. Run: npx playwright install chromium`;
}

/**
 * @typedef {Object} BrowserRuntimeStatus
 * @property {boolean} available
 * @property {string} status
 * @property {string} reason
 * @property {object|null} driver
 * @property {'headless'|'external-cdp'} [mode]
 * @property {boolean|'unknown'|null} [connected]
 * @property {string|null} version
 * @property {string|null} executablePath
 * @property {string|null} sandboxWarning
 * @property {any} networkBoundary
 * @property {boolean} [usingSystemChromium]
 * @property {string|null} [staleWarning] set when a system Chromium is older than playwright-core's build
 */

/**
 * True when the server runs inside WSL (kernel banner or the WSL env vars).
 * @param {Record<string, string | undefined>} [env]
 * @param {(path: string) => string} [readText]
 */
export function isWslHost(env = process.env, readText = (file) => readFileSync(file, 'utf8')) {
  if (env?.WSL_DISTRO_NAME || env?.WSL_INTEROP) return true;
  try { return /microsoft/i.test(readText('/proc/version')); } catch { return false; }
}

/**
 * Explains a failed CDP probe: names the probed host:port (never credentials
 * or the path) and, under WSL, points loopback endpoints at the Windows host,
 * because 127.0.0.1 inside WSL is the Linux VM, not the Windows Chrome.
 * @param {string} cdpUrl
 * @param {unknown} err
 * @param {{ isWsl?: boolean }} [options]
 */
export function describeCdpProbeFailure(cdpUrl, err, options = {}) {
  const detail = /** @type {any} */ (err)?.message || String(err);
  let hostPort = '';
  let loopback = false;
  try {
    const url = new URL(cdpUrl);
    const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const port = url.port || (url.protocol === 'https:' || url.protocol === 'wss:' ? '443' : '80');
    hostPort = `${url.hostname}:${port}`;
    loopback = host === 'localhost' || host === '::1' || host.startsWith('127.');
  } catch {
    // An unparsable URL already fails validation with its own message.
  }
  let message = `External CDP browser unavailable${hostPort ? ` at ${hostPort}` : ''}: ${detail}`;
  if (loopback && options.isWsl) {
    message += '. Cretli runs in WSL, where 127.0.0.1 is the Linux VM: point the CDP URL at the Windows host'
      + ' (the WSL default gateway, see `ip route show default`) and add that address to the CDP allowlist';
  }
  return message;
}

/**
 * Detects the external Chrome (CDP) runtime. Independent of the built-in launch
 * runtime: the manager holds both drivers at once and picks one per session.
 * Resolves `null` when no endpoint is configured.
 *
 * @param {Parameters<typeof detectBrowserRuntime>[0]} [options]
 * @returns {Promise<BrowserRuntimeStatus|null>}
 */
export async function detectExternalRuntime(options = {}) {
  const env = options.env || process.env;
  const cdpUrl = String(env?.CRETLI_BROWSER_CDP_URL || '').trim();
  if (!cdpUrl) return null;
  const networkBoundary = resolveBrowserNetworkBoundary(env);
  const importModule = typeof options.importModule === 'function'
    ? options.importModule
    : (specifier) => import(specifier);
  /** @type {any} */
  let playwright = null;
  let loadError = '';
  for (const specifier of ['playwright-core', 'playwright']) {
    try {
      playwright = await importModule(specifier);
      break;
    } catch (err) {
      loadError = err?.message || String(err);
    }
  }
  /** @returns {BrowserRuntimeStatus} */
  const unavailable = (reason) => ({
    available: false,
    status: BROWSER_RUNTIME_STATUS.UNAVAILABLE,
    mode: 'external-cdp',
    connected: false,
    reason,
    driver: null,
    version: null,
    executablePath: null,
    sandboxWarning: null,
    networkBoundary,
  });
  if (!playwright || !playwright.chromium) {
    return unavailable(`Playwright runtime is not installed (${loadError || 'playwright-core missing'}).`);
  }
  if (!networkBoundary.configured) return unavailable(networkBoundary.error);
  if (networkBoundary.mode === 'proxy' || networkBoundary.mode === 'required') {
    return unavailable(`External CDP cannot enforce the '${networkBoundary.mode}' network boundary on an existing browser.`);
  }
  try {
    const driver = await createCdpDriver(playwright.chromium, {
      url: cdpUrl,
      allowlist: env?.CRETLI_BROWSER_CDP_ALLOWLIST,
      lookup: options.lookup,
      fetch: options.fetch,
      timeoutMs: options.cdpProbeTimeoutMs,
    });
    return {
      available: true,
      status: BROWSER_RUNTIME_STATUS.AVAILABLE,
      mode: 'external-cdp',
      connected: 'unknown',
      reason: 'External browser via CDP; connection is established on first session.',
      driver,
      version: driver.version,
      executablePath: null,
      sandboxWarning: null,
      networkBoundary,
    };
  } catch (err) {
    const isWsl = typeof options.isWsl === 'boolean' ? options.isWsl : isWslHost(env);
    return unavailable(describeCdpProbeFailure(cdpUrl, err, { isWsl }));
  }
}

/**
 * @param {{
 *   importModule?: (specifier: string) => Promise<any>,
 *   env?: Record<string, string | undefined>,
 *   platform?: string,
 *   getuid?: () => number,
 *   fileExists?: (path: string) => boolean,
 *   lookup?: (hostname: string, options: { all: boolean, verbatim: boolean }) => Promise<Array<{ address: string }>>,
 *   fetch?: typeof fetch,
 *   cdpProbeTimeoutMs?: number,
 *   isWsl?: boolean,
 *   readBinaryMajor?: (executablePath: string) => number|null,
 *   expectedChromiumMajor?: number,
 * }} [options]
 * @returns {Promise<BrowserRuntimeStatus>}
 */
export async function detectBrowserRuntime(options = {}) {
  const env = options.env || process.env;
  const networkBoundary = resolveBrowserNetworkBoundary(env);
  const platform = options.platform || process.platform;
  const getuid = options.getuid || (typeof process.getuid === 'function' ? () => process.getuid() : null);
  const fileExists = typeof options.fileExists === 'function' ? options.fileExists : existsSync;
  const importModule = typeof options.importModule === 'function'
    ? options.importModule
    : (specifier) => import(specifier);

  if (isTermuxHost(platform, env)) {
    return {
      available: false,
      status: BROWSER_RUNTIME_STATUS.UNSUPPORTED_PLATFORM,
      reason: 'Termux/Android as a Chromium host is not supported; use the widget fallback.',
      driver: null,
      version: null,
      executablePath: null,
      sandboxWarning: null,
      networkBoundary,
    };
  }

  /** @type {any} */
  let playwright = null;
  let loadError = '';
  for (const specifier of ['playwright-core', 'playwright']) {
    try {
      playwright = await importModule(specifier);
      break;
    } catch (err) {
      loadError = err?.message || String(err);
    }
  }
  if (!playwright || !playwright.chromium) {
    return {
      available: false,
      status: BROWSER_RUNTIME_STATUS.UNAVAILABLE,
      reason: `Playwright runtime is not installed (${loadError || 'playwright-core missing'}).`,
      driver: null,
      version: null,
      executablePath: null,
      sandboxWarning: null,
      networkBoundary,
    };
  }
  if (!networkBoundary.configured) {
    return {
      available: false,
      status: BROWSER_RUNTIME_STATUS.UNAVAILABLE,
      reason: networkBoundary.error,
      driver: null,
      version: null,
      executablePath: null,
      sandboxWarning: null,
      networkBoundary,
    };
  }

  let version = typeof /** @type {any} */ (options).version === "string" ? /** @type {any} */ (options).version : null;

  let executablePath = null;
  try {
    executablePath = playwright.chromium.executablePath();
  } catch {
    executablePath = null;
  }
  let usingSystemChromium = false;
  if (!executablePath || !fileExists(executablePath)) {
    const systemPath = resolveSystemChromiumPath(fileExists, env);
    if (systemPath) {
      executablePath = systemPath;
      usingSystemChromium = true;
    } else if (executablePath) {
      return {
        available: false,
        status: BROWSER_RUNTIME_STATUS.UNAVAILABLE,
        reason: `Chromium is not installed at ${executablePath}. Run: npx playwright install chromium`,
        driver: null,
        version,
        executablePath,
        sandboxWarning: null,
        networkBoundary,
      };
    } else {
      return {
        available: false,
        status: BROWSER_RUNTIME_STATUS.UNAVAILABLE,
        reason: 'Chromium executable not found. Install it or set CRETLI_BROWSER_EXECUTABLE_PATH.',
        driver: null,
        version,
        executablePath: null,
        sandboxWarning: null,
        networkBoundary,
      };
    }
  }

  const isRoot = typeof getuid === 'function' && getuid() === 0;
  const allowNoSandbox = env?.CRETLI_BROWSER_ALLOW_NO_SANDBOX === '1';
  const sandboxWarning = isRoot
    ? (allowNoSandbox
      ? 'Cretli runs as root: launching Chromium with --no-sandbox (weaker isolation) because CRETLI_BROWSER_ALLOW_NO_SANDBOX=1.'
      : 'Cretli runs as root: Chromium sandbox is unavailable. Set CRETLI_BROWSER_ALLOW_NO_SANDBOX=1 to explicitly accept --no-sandbox, or run as a non-root user.')
    : null;

  let staleWarning = null;
  if (usingSystemChromium) {
    const readBinaryMajor = typeof options.readBinaryMajor === 'function' ? options.readBinaryMajor : readChromiumBinaryMajor;
    const expectedMajor = typeof options.expectedChromiumMajor === 'number'
      ? options.expectedChromiumMajor
      : readPlaywrightChromiumMajor();
    staleWarning = systemChromiumStaleWarning(readBinaryMajor(executablePath), expectedMajor);
  }

  return {
    available: true,
    status: BROWSER_RUNTIME_STATUS.AVAILABLE,
    mode: 'headless',
    connected: null,
    reason: usingSystemChromium
      ? `Using a system Chromium binary (Playwright download is missing).${staleWarning ? ` ${staleWarning}` : ''}`
      : 'ok',
    driver: createPlaywrightDriver(playwright.chromium, {
      version,
      executablePath,
      pinExecutablePath: usingSystemChromium,
      sandboxWarning,
      allowNoSandbox,
      networkBoundary,
    }),
    version,
    executablePath,
    usingSystemChromium,
    staleWarning,
    sandboxWarning,
    networkBoundary,
  };
}
