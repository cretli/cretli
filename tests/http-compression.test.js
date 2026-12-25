/**
 * Response compression options (lib/http-compression.js): decoded bytes are unchanged, a multi-megabyte
 * list reaches the socket in a handful of writes (each one costs an event-loop iteration), and
 * validators, small bodies and event streams behave as before.
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import express from 'express';
import compression from 'compression';
import { compressionOptions } from '../lib/http-compression.js';

/** Poorly compressible on purpose, so the compressed body stays far above one 16 KiB buffer. */
let seed = 1;
const word = () => {
  seed = (seed * 48271) % 2147483647;
  return seed.toString(36);
};
const rows = Array.from({ length: 12000 }, (_, i) => ({ id: `chat-${i}`, a: word(), b: word(), c: word() }));
const expected = JSON.stringify({ ok: true, rows });

/** @returns {Promise<{ server: http.Server, writes: number[] }>} */
async function listen() {
  const app = express();
  const writes = [];
  // Before compression, so it counts the writes that reach the socket.
  app.use((req, res, next) => {
    const write = res.write;
    let count = 0;
    res.write = function countedWrite(...args) {
      count += 1;
      return write.apply(this, args);
    };
    res.on('finish', () => writes.push(count));
    next();
  });
  app.use(compression(compressionOptions()));
  app.get('/list', (req, res) => {
    res.set('ETag', 'W/"chats-fixed"');
    if (req.headers['if-none-match'] === 'W/"chats-fixed"') return res.status(304).end();
    return res.json({ ok: true, rows });
  });
  app.get('/small', (req, res) => res.json({ ok: true }));
  app.get('/stream', (req, res) => {
    res.set('Content-Type', 'text/event-stream');
    res.end(`data: ${'x'.repeat(4096)}\n\n`);
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return { server, writes };
}

function get(server, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
    http.get({ host: '127.0.0.1', port, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
}

const decoders = { br: zlib.brotliDecompressSync, gzip: zlib.gunzipSync, deflate: zlib.inflateSync };
const { server, writes } = await listen();
try {
  for (const [encoding, decode] of Object.entries(decoders)) {
    writes.length = 0;
    const res = await get(server, '/list', { 'accept-encoding': encoding });
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-encoding'], encoding);
    assert.equal(res.headers.etag, 'W/"chats-fixed"');
    assert.equal(decode(res.body).toString('utf8'), expected, `${encoding} body must be unchanged`);
    assert.ok(res.body.length > 128 * 1024, 'fixture must span many default-sized buffers');
    assert.ok(writes[0] <= 4, `${encoding}: ${writes[0]} socket writes for ${res.body.length} bytes`);
  }

  const notModified = await get(server, '/list', { 'accept-encoding': 'br', 'if-none-match': 'W/"chats-fixed"' });
  assert.equal(notModified.status, 304);
  assert.equal(notModified.body.length, 0);

  const small = await get(server, '/small', { 'accept-encoding': 'br' });
  assert.equal(small.headers['content-encoding'], undefined);
  assert.equal(small.body.toString('utf8'), '{"ok":true}');

  const stream = await get(server, '/stream', { 'accept-encoding': 'br' });
  assert.equal(stream.headers['content-encoding'], undefined);
  assert.match(stream.body.toString('utf8'), /^data: x+/);
} finally {
  server.close();
}

console.log('http-compression.test.js: ok');
