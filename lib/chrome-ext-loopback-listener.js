import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { isChromeExtPath } from './ws/ws-path.ts';

const DISABLED_VALUES = new Set(['0', 'off', 'false', 'none', 'disabled']);
const ALLOWED_EXTENSION_FILE_RE = /^\/extensions\/(cretli-chrome-update\.json|cretli-chrome\.zip|cretli-chrome-\d+(?:\.\d+){0,3}\.zip)$/;

/**
 * Resolves the plain-HTTP loopback listener port for the Cretli Chrome extension.
 * Defaults to `mainPort + 1`. Returns `null` when explicitly disabled (`0`/`off`)
 * or when the configured value is invalid.
 *
 * @param {number} mainPort
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {number | null}
 */
export function resolveChromeExtWsPort(mainPort, env = process.env) {
  const raw = env?.CRETLI_CHROME_EXT_WS_PORT;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    const fallback = Number(mainPort) + 1;
    return Number.isInteger(fallback) && fallback >= 1 && fallback <= 65535 ? fallback : null;
  }
  const trimmed = String(raw).trim();
  if (DISABLED_VALUES.has(trimmed.toLowerCase())) return null;
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) return null;
  return parsed;
}

/**
 * Defense-in-depth check that a socket peer is a loopback address, even though
 * the listener binds only to `127.0.0.1` / `::1`.
 *
 * @param {string | undefined | null} address
 * @returns {boolean}
 */
export function isLoopbackRemoteAddress(address) {
  const raw = String(address || '').trim().toLowerCase();
  if (!raw) return false;
  if (raw === '::1') return true;
  const v4 = raw.startsWith('::ffff:') ? raw.slice(7) : raw;
  if (!/^127(?:\.\d{1,3}){3}$/.test(v4)) return false;
  return v4.split('.').every((octet) => Number(octet) <= 255);
}

/**
 * Picks a safe loopback hostname for the `/` -> main HTTPS UI redirect.
 * Only known loopback hosts from the Host header are preserved; anything else
 * falls back to `localhost` to avoid open redirects.
 *
 * @param {string | undefined} hostHeader
 * @returns {string}
 */
function resolveLoopbackRedirectHost(hostHeader) {
  const raw = String(hostHeader || '').trim().toLowerCase();
  if (raw.startsWith('[::1]')) return '[::1]';
  const hostname = raw.split(':')[0];
  if (hostname === '127.0.0.1') return '127.0.0.1';
  return 'localhost';
}

/**
 * Sends a minimal 404 response with no cookies or UI leakage.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 */
function sendNotFound(req, res) {
  res.writeHead(404, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(req.method === 'HEAD' ? undefined : 'Not Found');
}

/**
 * Creates the strict allow-listed HTTP request handler for the Chrome extension
 * loopback listener. Only GET/HEAD for `/api/health`, `/extensions/<allowed>`,
 * and `/` (302 to main HTTPS UI) are served; everything else gets 404.
 *
 * @param {{
 *   mainPort: number,
 *   extensionsDir: string,
 *   isShuttingDown?: () => boolean,
 *   decorateUpdateFeed?: (body: Buffer) => Buffer,
 * }} options
 * @returns {import('node:http').RequestListener}
 */
export function createChromeExtLoopbackHandler(options) {
  const mainPort = Number(options.mainPort);
  const baseExtensionsDir = path.resolve(options.extensionsDir);
  const isShuttingDown = options.isShuttingDown || (() => false);

  return (req, res) => {
    if (!isLoopbackRemoteAddress(req.socket?.remoteAddress)) {
      res.writeHead(403, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'close',
      });
      res.end('Forbidden');
      req.socket?.destroy();
      return;
    }

    if (isShuttingDown() && !res.headersSent) {
      res.setHeader('Connection', 'close');
    }

    const method = String(req.method || '').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      sendNotFound(req, res);
      return;
    }

    // Match raw pathname before any percent-decoding so encoded traversal
    // sequences (%2e%2e, %2f) are rejected outright.
    const rawPath = String(req.url || '/').split('?')[0];

    if (rawPath === '/api/health') {
      const body = '{"ok":true}';
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(method === 'HEAD' ? undefined : body);
      return;
    }

    if (rawPath === '/') {
      const redirectHost = resolveLoopbackRedirectHost(req.headers.host);
      res.writeHead(302, {
        Location: `https://${redirectHost}:${mainPort}/`,
        'Cache-Control': 'no-store',
      });
      res.end();
      return;
    }

    const extMatch = ALLOWED_EXTENSION_FILE_RE.exec(rawPath);
    if (extMatch) {
      const filename = extMatch[1];
      const filePath = path.resolve(baseExtensionsDir, filename);
      if (!filePath.startsWith(baseExtensionsDir + path.sep)) {
        sendNotFound(req, res);
        return;
      }
      try {
        const stat = fs.lstatSync(filePath);
        if (!stat.isFile()) {
          sendNotFound(req, res);
          return;
        }
        /** @type {Buffer} */
        let data = fs.readFileSync(filePath);
        if (filename === 'cretli-chrome-update.json' && typeof options.decorateUpdateFeed === 'function') {
          try { data = options.decorateUpdateFeed(data); } catch { /* Serve the published feed. */ }
        }
        const contentType = filename.endsWith('.json')
          ? 'application/json; charset=utf-8'
          : 'application/zip';
        res.writeHead(200, {
          'Content-Type': contentType,
          'Content-Length': data.length,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(method === 'HEAD' ? undefined : data);
        return;
      } catch {
        sendNotFound(req, res);
        return;
      }
    }

    sendNotFound(req, res);
  };
}

/**
 * Creates the WebSocket upgrade handler for the Chrome extension loopback
 * listener. Only `/ws-chrome-ext` from a loopback peer is handed to `wss`;
 * every other upgrade receives 404 and the socket is destroyed.
 *
 * @param {{
 *   wss: import('ws').WebSocketServer,
 *   isShuttingDown?: () => boolean,
 * }} options
 * @returns {(req: import('node:http').IncomingMessage, socket: import('node:stream').Duplex, head: Buffer) => void}
 */
export function createChromeExtLoopbackUpgradeHandler(options) {
  const { wss } = options;
  const isShuttingDown = options.isShuttingDown || (() => false);

  return (req, socket, head) => {
    if (!isLoopbackRemoteAddress(/** @type {any} */ (socket)?.remoteAddress)) {
      try { socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); } catch { /* ignore */ }
      socket.destroy();
      return;
    }

    if (isShuttingDown()) {
      try { socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n'); } catch { /* ignore */ }
      socket.destroy();
      return;
    }

    const rawPath = String(req.url || '/').split('?')[0];
    if (rawPath !== '/ws-chrome-ext' || !isChromeExtPath(rawPath)) {
      try { socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n'); } catch { /* ignore */ }
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  };
}

/**
 * Starts the plain-HTTP loopback listener used by the Cretli Chrome extension
 * when the main Cretli server runs over HTTPS. A bind error (e.g. EADDRINUSE)
 * logs a warning and leaves the main server running.
 *
 * @param {{
 *   wss: import('ws').WebSocketServer,
 *   mainPort: number,
 *   extensionsDir: string,
 *   port?: number | null,
 *   env?: NodeJS.ProcessEnv,
 *   isShuttingDown?: () => boolean,
 *   ipv6?: boolean,
 *   onWarn?: (message: string) => void,
 *   decorateUpdateFeed?: (body: Buffer) => Buffer,
 *   onListening?: (port: number) => void,
 * }} options
 */
export function startChromeExtLoopbackListener(options) {
  const warn = options.onWarn || ((msg) => console.warn(msg));
  const rawEnv = options.env !== undefined ? options.env : process.env;
  const resolvedPort = options.port !== undefined
    ? options.port
    : resolveChromeExtWsPort(options.mainPort, rawEnv);

  if (resolvedPort === null) {
    const rawVal = rawEnv?.CRETLI_CHROME_EXT_WS_PORT;
    if (rawVal && !DISABLED_VALUES.has(String(rawVal).trim().toLowerCase())) {
      warn(`[cretli] invalid CRETLI_CHROME_EXT_WS_PORT="${rawVal}"; Chrome extension loopback listener disabled.`);
    }
    return {
      enabled: false,
      server: null,
      ipv6Server: null,
      ready: Promise.resolve({ listening: false, port: null }),
      getPort: () => null,
      close: async () => {},
    };
  }

  const httpServer = http.createServer(createChromeExtLoopbackHandler({
    mainPort: options.mainPort,
    extensionsDir: options.extensionsDir,
    isShuttingDown: options.isShuttingDown,
    decorateUpdateFeed: options.decorateUpdateFeed,
  }));
  httpServer.on('upgrade', createChromeExtLoopbackUpgradeHandler({
    wss: options.wss,
    isShuttingDown: options.isShuttingDown,
  }));

  /** @type {import('node:net').Server | null} */
  let ipv6Server = null;
  /** @type {number | null} */
  let activePort = null;
  let closed = false;

  /** @type {Promise<{ listening: boolean, port: number | null, error?: Error }>} */
  const ready = new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    httpServer.on('error', (/** @type {NodeJS.ErrnoException} */ err) => {
      if (!httpServer.listening) {
        activePort = null;
        warn(`[cretli] Chrome extension loopback listener failed on 127.0.0.1:${resolvedPort} (${err?.code || err?.message || err}); continuing without it.`);
        finish({ listening: false, port: null, error: err });
      } else {
        warn(`[cretli] Chrome extension loopback listener error: ${err?.message || err}`);
      }
    });

    httpServer.listen(resolvedPort, '127.0.0.1', () => {
      if (closed) {
        httpServer.close();
        finish({ listening: false, port: null });
        return;
      }
      const addr = httpServer.address();
      activePort = typeof addr === 'object' && addr ? addr.port : null;

      if (options.ipv6 !== false && activePort) {
        const extra = net.createServer((socket) => {
          httpServer.emit('connection', socket);
        });
        extra.on('error', (/** @type {NodeJS.ErrnoException} */ err) => {
          // IPv6 loopback may be disabled on the host or unavailable; 127.0.0.1 is already active.
          if (err?.code && !['EAFNOSUPPORT', 'EADDRNOTAVAIL', 'EADDRINUSE'].includes(err.code)) {
            warn(`[cretli] Chrome extension IPv6 loopback bind ::1:${activePort} failed: ${err.message}`);
          }
        });
        extra.listen(activePort, '::1');
        ipv6Server = extra;
      }

      if (activePort) options.onListening?.(activePort);
      finish({ listening: true, port: activePort });
    });
  });

  const close = async () => {
    if (closed) return;
    closed = true;
    activePort = null;
    const tasks = [];
    if (ipv6Server) {
      const extra = ipv6Server;
      ipv6Server = null;
      tasks.push(new Promise(/** @param {(value?: void) => void} resolve */ (resolve) => {
        try { extra.close(() => resolve()); } catch { resolve(); }
      }));
    }
    tasks.push(new Promise(/** @param {(value?: void) => void} resolve */ (resolve) => {
      try {
        if (!httpServer.listening) { resolve(); return; }
        httpServer.close(() => resolve());
        httpServer.closeIdleConnections?.();
      } catch {
        resolve();
      }
    }));
    await Promise.all(tasks);
  };

  return {
    enabled: true,
    server: httpServer,
    get ipv6Server() { return ipv6Server; },
    ready,
    getPort: () => activePort,
    close,
  };
}
