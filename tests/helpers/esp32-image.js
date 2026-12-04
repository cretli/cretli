import { createHash } from 'node:crypto';

/** Synthetic ESP-IDF application image with real checksum and appended digest. */
export function esp32Image({ chip = 0, elf = 'ab', version = '1.0.0' } = {}) {
  const segment = Buffer.alloc(256);
  segment.writeUInt32LE(0xabcd5432, 0);
  segment.write(version, 16, 32);
  segment.write('my-esp32', 48, 32);
  Buffer.from(elf.repeat(32), 'hex').copy(segment, 144);
  const data = Buffer.alloc(304);
  data[0] = 0xe9; data[1] = 1; data[23] = 1;
  data.writeUInt16LE(chip, 12);
  data.writeUInt32LE(0x3f400020, 24); data.writeUInt32LE(segment.length, 28);
  segment.copy(data, 32);
  data[303] = segment.reduce((sum, b) => sum ^ b, 0xef);
  return Buffer.concat([data, createHash('sha256').update(data).digest()]);
}
