import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { checkEndpoint } from '../devices/endpoint-guard.js';
import { otaError } from './image.js';

/**
 * Resolve once and connect to the approved address. Never follow redirects or retry a flash.
 * @param {Record<string, any>} device
 * @param {{ image?: ReturnType<typeof import('./image.js').inspectFirmware>, bytes?: Buffer }} [payload]
 * @param {{ endpointCheck?: typeof checkEndpoint, timeoutMs?: number }} [options]
 */
export async function requestOtaDevice(device, { image, bytes } = {}, { endpointCheck = checkEndpoint, timeoutMs = bytes ? 120_000 : 5000 } = {}) {
  const guard = await Promise.race([
    endpointCheck({ host: device.host, port: device.port }),
    new Promise((_, reject) => { const timer = setTimeout(() => reject(otaError('device-timeout', 504)), 5000); timer.unref(); }),
  ]);
  if (!guard.ok) throw otaError(guard.code, 400);
  const boundary = 'cretli-' + randomBytes(16).toString('hex');
  const body = bytes ? Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="firmware"; filename="firmware.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`), bytes, Buffer.from(`\r\n--${boundary}--\r\n`),
  ]) : null;
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: guard.address, port: device.port, method: body ? 'POST' : 'GET', path: body ? '/ota' : '/api/status',
      agent: false,
      headers: {
        'X-OTA-Token': device.token, 'Connection': 'close',
        ...(body ? { 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': body.length, 'X-Firmware-MD5': image.md5, 'X-Firmware-Size': bytes.length } : {}),
      },
    }, (res) => {
      const chunks = []; let count = 0;
      res.on('data', (chunk) => {
        count += chunk.length;
        if (count > 8192) { res.destroy(); reject(otaError('invalid-device-response', 502)); } else chunks.push(chunk);
      });
      res.on('error', () => reject(otaError('device-unreachable', 502)));
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(otaError(res.statusCode === 401 ? 'device-unauthorized' : 'device-rejected', 502));
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(otaError('invalid-device-response', 502)); }
      });
    });
    const deadline = setTimeout(() => req.destroy(otaError('device-timeout', 504)), timeoutMs);
    deadline.unref();
    req.on('close', () => clearTimeout(deadline));
    req.on('error', (err) => reject('code' in err && err.code === 'device-timeout' ? err : otaError('device-unreachable', 502)));
    req.end(body);
  });
}
