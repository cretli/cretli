#!/usr/bin/env node
// OpenSSH inherits stdin. Read exactly one line: key creation asks twice.
import fs from 'node:fs';
const byte = Buffer.alloc(1);
const bytes = [];
while (fs.readSync(0, byte, 0, 1, null) === 1) {
  if (byte[0] === 10) break;
  bytes.push(byte[0]);
}
if (bytes.length) {
  fs.writeSync(2, 'CRETLI_ASKPASS_READ\n');
  fs.writeSync(1, Buffer.from(bytes));
  fs.writeSync(1, '\n');
}
