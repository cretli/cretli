import { createHash } from 'node:crypto';

export const MAX_FIRMWARE_BYTES = 2 * 1024 * 1024;
export const OTA_PROTOCOL = 'cretli-esp32-ota-v1';

export function otaError(code, status = 400) {
  return Object.assign(new Error(code), { code, status });
}

/** Accept application images only: a merged USB image or bootloader must never reach an OTA slot. */
export function inspectFirmware(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 288 || bytes.length > MAX_FIRMWARE_BYTES) throw otaError('invalid-image-size');
  if (bytes[0] !== 0xe9 || bytes[1] < 1 || bytes[1] > 16 || bytes.readUInt32LE(32) !== 0xabcd5432) throw otaError('application-image-required');
  if (bytes.readUInt32LE(28) < 256) throw otaError('application-image-required');
  if (bytes.readUInt16LE(12) !== 0) throw otaError('esp32-only');
  let end = 24, checksum = 0xef;
  for (let n = 0; n < bytes[1]; n++) {
    if (end + 8 > bytes.length) throw otaError('invalid-image');
    const size = bytes.readUInt32LE(end + 4);
    end += 8;
    if (end + size > bytes.length) throw otaError('invalid-image');
    for (let p = end; p < end + size; p++) checksum ^= bytes[p];
    end += size;
  }
  const checksumAt = Math.ceil((end + 1) / 16) * 16 - 1;
  const hashedSize = checksumAt + 1;
  if (bytes[checksumAt] !== checksum) throw otaError('image-checksum-mismatch');
  if (bytes[23] !== 1 || bytes.length !== hashedSize + 32 || !createHash('sha256').update(bytes.subarray(0, hashedSize)).digest().equals(bytes.subarray(hashedSize))) throw otaError('image-sha256-mismatch');
  const string = (offset, length) => bytes.subarray(offset, offset + length).toString('utf8').split('\0')[0].replace(/[^\x20-\x7e]/g, '').slice(0, length);
  return {
    board: 'esp32', size: bytes.length,
    version: string(48, 32), project: string(80, 32),
    appElfSha256: bytes.subarray(176, 208).toString('hex'),
    sha256: createHash('sha256').update(bytes).digest('hex'),
    md5: createHash('md5').update(bytes).digest('hex'),
  };
}
