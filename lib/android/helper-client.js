/**
 * Client of the device helper protocol DH1 (docs/android-device-helper.md):
 * one TCP connection, one challenge, one signed request, one reply.
 */

import net from 'node:net';
import { getHelperKey } from './helper-key.js';

export const HELPER_PORT = 38555;
export const HELPER_ADB_PORT = 5555;
export const HELPER_SERIAL = /^[A-Za-z0-9._-]{4,64}$/;
const MAX_LINE_BYTES = 512;
/** The device may wait for another operation and run two root commands (60 s). */
const REPLY_TIMEOUT_MS = 65_000;

const DEVICE_ERRORS = new Set([
  'bad_request', 'too_large', 'nonce_invalid', 'nonce_expired', 'not_provisioned', 'bad_signature',
  'source_mismatch', 'disabled', 'busy', 'firewall', 'open_failed', 'unsupported', 'no_permission',
]);

/** @param {string} nonce @param {string} serial @param {string} address */
export function signedPayload(nonce, serial, address) {
  return Buffer.from(`cretli-device-helper/v1\nopen\n${nonce}\n${serial}\n${address}\n`, 'utf8');
}

/** @param {string} line */
function parseReply(line) {
  if (line === 'DH1 OK wireless') return { ok: true, mode: 'wireless' };
  if (/^DH1 OK tcpip 5555 \d{1,4}$/.test(line)) return { ok: true, mode: 'tcpip' };
  const error = /^DH1 ERR ([a-z_]{1,32})$/.exec(line);
  if (!error) return { ok: false, code: 'helper-bad-reply' };
  return { ok: false, code: DEVICE_ERRORS.has(error[1]) ? `helper-${error[1].replaceAll('_', '-')}` : 'helper-error' };
}

/**
 * @param {{ key?: { sign: (payload: Buffer) => string }, port?: number, connectTimeoutMs?: number,
 *   replyTimeoutMs?: number }} [options]
 */
export function createDeviceHelperClient(options = {}) {
  const key = () => options.key || getHelperKey();
  const port = options.port ?? HELPER_PORT;
  const connectTimeoutMs = options.connectTimeoutMs ?? 5000;
  const replyTimeoutMs = options.replyTimeoutMs ?? REPLY_TIMEOUT_MS;

  /**
   * Asks the helper at `host` to open ADB for this server. Never rejects.
   * @param {{ host: string, serial: string, stopped?: () => string }} input `host` is an already guarded IP address
   * @returns {Promise<{ ok: true, mode: 'tcpip'|'wireless' } | { ok: false, code: string }>}
   */
  function open({ host, serial, stopped }) {
    if (!HELPER_SERIAL.test(String(serial || '')) || !net.isIPv4(host)) {
      return Promise.resolve({ ok: false, code: 'helper-unsupported-target' });
    }
    return new Promise((resolve) => {
      const socket = net.connect({ host, port, family: 4 });
      let buffer = Buffer.alloc(0);
      let requested = false;
      let done = false;
      let timer = null;
      const finish = (result) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        socket.destroy();
        resolve(result);
      };
      const fail = (code) => finish({ ok: false, code });
      const deadline = (ms, code) => {
        clearTimeout(timer);
        timer = setTimeout(() => fail(code), ms);
      };
      deadline(connectTimeoutMs, 'helper-unreachable');
      socket.on('connect', () => deadline(connectTimeoutMs, 'helper-timeout'));
      socket.on('error', () => fail(requested ? 'helper-bad-reply' : 'helper-unreachable'));
      socket.on('close', () => fail('helper-bad-reply'));
      const onLine = (line) => {
        if (requested) return finish(parseReply(line));
        const challenge = /^DH1 CHALLENGE ([A-Za-z0-9_-]{43}) \d{1,4}$/.exec(line);
        if (!challenge) return fail('helper-bad-reply');
        // The route's local address is what the device sees as the source (no NAT).
        const source = String(socket.localAddress || '').replace(/^::ffff:/i, '');
        if (!net.isIPv4(source)) return fail('helper-unsupported-target');
        // The challenge arrived asynchronously. Check permission again before signing.
        try {
          const denied = stopped?.();
          if (denied) return fail(denied);
        } catch { return fail('helper-error'); }
        let signature;
        try { signature = key().sign(signedPayload(challenge[1], serial, source)); }
        catch { return fail('helper-key-unreadable'); }
        requested = true;
        deadline(replyTimeoutMs, 'helper-timeout');
        socket.write(`DH1 OPEN ${challenge[1]} ${source} ${signature}\n`);
      };
      socket.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        for (let end = buffer.indexOf(10); end >= 0 && !done; end = buffer.indexOf(10)) {
          if (end > MAX_LINE_BYTES) return fail('helper-bad-reply');
          const line = buffer.subarray(0, end).toString('latin1');
          buffer = buffer.subarray(end + 1);
          onLine(line);
        }
        if (buffer.length > MAX_LINE_BYTES) fail('helper-bad-reply');
      });
    });
  }

  return { open };
}
