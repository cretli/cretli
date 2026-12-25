/**
 * When the fleet may send a helper request: not again while the window it opened
 * is still valid, and with growing pauses after failures. A failure is any
 * attempt that did not end in a verified ADB connection, so the fleet reports
 * the outcome (`succeeded` / `failed`) and runs one operation per device at a
 * time. Also finds the Wireless Debugging port through mDNS.
 */

import { createDeviceHelperClient } from './helper-client.js';

/** The device closes the window after 60 s; reuse it for a little less. */
const OPEN_REUSE_MS = 50_000;
const BACKOFF_BASE_MS = 60_000;
const BACKOFF_MAX_MS = 30 * 60_000;
const MDNS_ATTEMPTS = 6;

/**
 * Unique Wireless Debugging endpoints for `serial` on `host` in advertised order.
 * @param {string} output `adb mdns services` @param {string} serial @param {string} host
 */
export function findTlsEndpoints(output, serial, host) {
  const endpoints = new Set();
  for (const line of String(output || '').split(/\r?\n/)) {
    // Duplicate service names can end in " (2)" before the service type.
    const match = /^(\S+)(?:\s+\(\d+\))?\s+_adb-tls-connect\._tcp\S*\s+(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})$/.exec(line.trim());
    if (!match || !match[1].startsWith(`adb-${serial}-`) || match[2] !== host) continue;
    const port = Number(match[3]);
    if (port > 0 && port <= 65535) endpoints.add(`${host}:${port}`);
  }
  return [...endpoints];
}

/**
 * @param {{ client?: { open: (input: { host: string, serial: string, stopped?: () => string }) => Promise<any> },
 *   runner: Function, getAdbPath: () => string, now?: () => number, mdnsRetryMs?: number }} options
 */
export function createHelperConnector(options) {
  const client = options.client || createDeviceHelperClient();
  const now = options.now || Date.now;
  const mdnsRetryMs = options.mdnsRetryMs ?? 1000;
  /** @type {Map<string, { until: number, failures: number, code: string }>} */
  const failed = new Map();
  /** @type {Map<string, { at: number, result: any }>} */
  const opened = new Map();
  const keyOf = (entry, host) => `${entry.id} ${entry.adbHelper.serial} ${host}`;

  return {
    /** Code of the last failure while its pause lasts, else ''. */
    blocked(entry, host) {
      const failure = failed.get(keyOf(entry, host));
      return failure && now() < failure.until ? failure.code : '';
    },

    /**
     * Sends the request unless the window opened a moment ago is still usable.
     * @param {Record<string, any>} entry helper-enabled registry entry @param {string} host
     * @returns {Promise<any>} the client result
     */
    async open(entry, host, stopped = () => '') {
      const key = keyOf(entry, host);
      const recent = opened.get(key);
      if (recent && now() - recent.at < OPEN_REUSE_MS) return recent.result;
      const result = await client.open({ host, serial: entry.adbHelper.serial, stopped });
      if (result.ok) opened.set(key, { at: now(), result });
      return result;
    },

    /** The attempt ended in a verified connection. */
    succeeded(entry, host) {
      failed.delete(keyOf(entry, host));
    },

    /** No usable connection came out of the attempt: drop the window and pause. */
    failed(entry, host, code) {
      const key = keyOf(entry, host);
      opened.delete(key);
      const failures = (failed.get(key)?.failures || 0) + 1;
      failed.set(key, { failures, code, until: now() + Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (failures - 1)) });
    },

    /** Poll again if the caller exhausts a batch without verifying a connection. */
    async *discover(serial, host) {
      for (let i = 0; i < MDNS_ATTEMPTS; i++) {
        if (i) await new Promise((resolve) => setTimeout(resolve, mdnsRetryMs));
        let output = '';
        try { output = String(await options.runner(options.getAdbPath(), ['mdns', 'services'], { timeout: 5000, maxBuffer: 64 * 1024 })); }
        catch { /* Retry after an empty batch. */ }
        yield findTlsEndpoints(output, serial, host);
      }
    },
  };
}
