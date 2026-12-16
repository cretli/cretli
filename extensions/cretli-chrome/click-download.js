// Worker-side pieces of `click` with `expect_download: true` (docs sections 3 and 5).
// Free of chrome.* APIs so they can be tested in Node.

export const BLOB_MAX_BYTES = 20 * 1024 * 1024;
export const BLOB_MAX_COUNT = 3;
/** Raw bytes per content-script message; base64 keeps each message well under 1 MiB. */
export const BLOB_CHUNK_BYTES = 512 * 1024;
export const DEFAULT_DOWNLOAD_TIMEOUT_MS = 30_000;
export const MIN_DOWNLOAD_TIMEOUT_MS = 1_000;
export const MAX_DOWNLOAD_TIMEOUT_MS = 60_000;
/** Error codes the page side may report; anything else becomes E_INTERNAL. */
export const BLOB_PAGE_ERRORS = Object.freeze(['E_DOWNLOAD_AMBIGUOUS', 'E_LIMIT', 'E_TYPE']);
const ALLOWED_MIME = new Set(['application/pdf', 'text/csv']);
const MAX_BASE64_CHARS = Math.ceil(BLOB_CHUNK_BYTES / 3) * 4;

/** @returns {number|null} the timeout in ms, or null when the value is invalid. */
export function normalizeDownloadTimeout(value) {
  if (value === undefined || value === null) return DEFAULT_DOWNLOAD_TIMEOUT_MS;
  if (!Number.isInteger(value) || value < MIN_DOWNLOAD_TIMEOUT_MS || value > MAX_DOWNLOAD_TIMEOUT_MS) return null;
  return value;
}

export function normalizeMime(value) {
  return String(value || '').split(';')[0].trim().toLowerCase();
}

/** Same checks as the server (PDF magic, CSV without NUL bytes); the server re-checks everything. */
export function validateCapturedDocument(bytes, mime) {
  if (!(bytes instanceof Uint8Array) || !bytes.length) return 'E_TYPE';
  if (bytes.length > BLOB_MAX_BYTES) return 'E_LIMIT';
  if (!ALLOWED_MIME.has(mime)) return 'E_TYPE';
  if (mime === 'application/pdf') {
    const head = String.fromCharCode(...bytes.subarray(0, 5));
    if (head !== '%PDF-') return 'E_TYPE';
  } else if (bytes.includes(0)) return 'E_TYPE';
  return null;
}

function decodeBase64(text, decode) {
  if (typeof text !== 'string' || !text.length || text.length > MAX_BASE64_CHARS || text.length % 4 !== 0
    || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return null;
  try {
    const binary = decode(text);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
    return out;
  } catch { return null; }
}

/**
 * Reassembles one captured Blob from the content script's begin / chunk / end
 * messages. Every message is untrusted page-adjacent input: sizes, order and
 * encoding are checked and the first violation fails the transfer for good.
 *
 * @param {{ decode?: (text: string) => string }} [options]
 */
export function createBlobReceiver({ decode = (text) => atob(text) } = {}) {
  let state = 'idle';
  let bytes = null;
  let received = 0;
  let nextIndex = 0;
  let meta = null;
  const failWith = (code) => { state = 'failed'; bytes = null; return { ok: false, code }; };
  return {
    get state() { return state; },
    begin({ size, mime, filename }) {
      if (state !== 'idle') return failWith('E_INTERNAL');
      if (!Number.isInteger(size) || size <= 0) return failWith('E_TYPE');
      if (size > BLOB_MAX_BYTES) return failWith('E_LIMIT');
      const type = normalizeMime(mime);
      if (!ALLOWED_MIME.has(type)) return failWith('E_TYPE');
      const name = typeof filename === 'string' && filename.trim() ? filename.trim().slice(0, 200) : 'document';
      bytes = new Uint8Array(size);
      meta = { mime: type, filename: name, size };
      state = 'receiving';
      return { ok: true };
    },
    chunk({ index, data }) {
      if (state !== 'receiving') return failWith('E_INTERNAL');
      if (index !== nextIndex) return failWith('E_INTERNAL');
      const part = decodeBase64(data, decode);
      if (!part || part.length > BLOB_CHUNK_BYTES) return failWith('E_INTERNAL');
      if (received + part.length > meta.size) return failWith('E_LIMIT');
      bytes.set(part, received);
      received += part.length;
      nextIndex += 1;
      return { ok: true };
    },
    end() {
      if (state !== 'receiving') return failWith('E_INTERNAL');
      if (received !== meta.size) return failWith('E_INTERNAL');
      state = 'complete';
      return { ok: true, file: { bytes, ...meta } };
    },
  };
}
