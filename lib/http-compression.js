/**
 * Options of the HTTP response compression middleware.
 *
 * zlib compresses into an output buffer of `chunkSize` bytes (16 KiB by default)
 * and needs one thread-pool round trip plus one event-loop iteration for every
 * buffer it fills, and on a busy loop an iteration can wait behind other queued
 * work. On synthetic data (`scripts/chats-list-latency-bench.mjs`) a 9.7 MB
 * `GET /api/chats` response took 122-123 socket writes with the default buffer
 * and 9 with this one.
 */

import compression from 'compression';

/** Output buffer size of each compressed response, small bodies included. */
export const COMPRESSION_CHUNK_BYTES = 256 * 1024;

/** @returns {import('compression').CompressionOptions & { brotli: { chunkSize: number } }} */
export function compressionOptions() {
  return {
    filter: (req, res) => {
      if (String(res.getHeader('Content-Type') || '').includes('text/event-stream')) return false;
      return compression.filter(req, res);
    },
    // gzip and deflate read the top level; `compression` passes Brotli only its own key.
    chunkSize: COMPRESSION_CHUNK_BYTES,
    brotli: { chunkSize: COMPRESSION_CHUNK_BYTES },
  };
}
