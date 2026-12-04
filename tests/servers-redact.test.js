import assert from 'node:assert/strict';
import test from 'node:test';
import { boundServerText, redactServerText } from '../lib/servers/redact.js';

test('redacts network, email and token values and enforces the UTF-8 output bound', () => {
  const safe = redactServerText('192.0.2.44 2001:db8:abcd:1234::1 2001:db8::1 ::1 12:34:56 aa:bb:cc:dd:ee:ff alice@example.test ghp_abcdefghijklmnopqrstuvwxyz123456');
  assert.match(safe, /192\.0\.2\.0\/24/);
  assert.match(safe, /2001:db8:abcd::\/48/);
  assert.match(safe, /2001:db8:0::\/48/);
  assert.match(safe, /0:0:0::\/48/);
  assert.match(safe, /12:34:56/);
  assert.match(safe, /aa:bb:cc:dd:ee:ff/);
  assert.match(safe, /<redacted-email>/);
  assert.doesNotMatch(safe, /ghp_abcdefghijklmnopqrstuvwxyz123456/);
  const bounded = boundServerText('x'.repeat(70_000));
  assert.equal(Buffer.byteLength(bounded.text), 64 * 1024);
  assert.equal(bounded.truncated, true);
});
