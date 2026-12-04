// Repo map experiment, stage 2: embeddings with an on-disk cache keyed by chunk hash.
// Providers: fake (tests), local (default in the CLI, nothing leaves the machine except the
// one-time model download from Hugging Face), voyage (only with an explicit --provider voyage).
import { mkdir, readFile, appendFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const OPTIONAL_PACKAGE_DIR = path.join(REPO_ROOT, 'optional-packages', 'repo-map');
export const LOCAL_MODEL = 'jinaai/jina-embeddings-v2-base-code';
export const BATCH_SIZE = 32;

/** Provider modules loaded so far (tests check that voyage is never loaded by default). */
export const loadedProviderModules = new Set();

/** Load a package installed only in optional-packages/repo-map. */
export async function importOptional(name) {
  const require = createRequire(path.join(OPTIONAL_PACKAGE_DIR, 'package.json'));
  let resolved;
  try {
    resolved = require.resolve(name);
  } catch {
    throw new Error(`Missing optional package "${name}". Install it with: npm --prefix optional-packages/repo-map install`);
  }
  const ns = await import(pathToFileURL(resolved).href);
  // CommonJS entries may expose their API only on `default`.
  return ns.default && typeof ns.default === 'object' && Object.keys(ns).length <= 2 ? ns.default : ns;
}

function normalize(vec) {
  let sum = 0;
  for (const x of vec) sum += x * x;
  const norm = Math.sqrt(sum) || 1;
  const out = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i += 1) out[i] = vec[i] / norm;
  return out;
}

/** Deterministic bag-of-tokens hashing vector: identical text -> identical vector, shared tokens -> similar. */
export function hashVector(text, dims = 64) {
  const vec = new Float32Array(dims);
  for (const token of text.toLowerCase().split(/[^a-z0-9_$]+/).filter(Boolean)) {
    const h = createHash('md5').update(token).digest();
    vec[h.readUInt32LE(0) % dims] += h[4] & 1 ? 1 : -1;
  }
  return normalize(vec);
}

export function createFakeProvider({ dims = 64 } = {}) {
  return {
    name: 'fake',
    model: `hash-${dims}`,
    calls: 0,
    async embed(texts) {
      this.calls += 1;
      return texts.map((t) => hashVector(t, dims));
    },
  };
}

/**
 * Wrap fetch so only the listed hosts (and their subdomains) are reachable.
 * Redirects are followed manually so every hop is checked, not only the first URL.
 * The local provider installs it so the only network traffic is the model download.
 */
export const MAX_REDIRECTS = 10;

export function installFetchGuard(allowedHosts, target = globalThis) {
  const original = target.fetch;
  const check = (url) => {
    const ok = allowedHosts.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`));
    if (!ok) throw new Error(`repo-map: blocked network request to ${url.hostname}`);
  };
  const guarded = async (input, init = {}) => {
    let url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url);
    check(url);
    if (init.redirect && init.redirect !== 'follow') return original(input, init);
    let request = input;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const res = await original(request, { ...init, redirect: 'manual' });
      const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
      if (!location) return res;
      url = new URL(location, url);
      check(url);
      request = url.href;
    }
    throw new Error(`repo-map: too many redirects for ${url.hostname}`);
  };
  target.fetch = guarded;
  return () => {
    target.fetch = original;
  };
}

export const LOCAL_ALLOWED_HOSTS = ['huggingface.co', 'hf.co', 'xethub.hf.co'];

export async function createLocalProvider({ model = LOCAL_MODEL, dtype = process.env.REPO_MAP_DTYPE || 'q8', cacheDir } = {}) {
  loadedProviderModules.add('local');
  installFetchGuard(LOCAL_ALLOWED_HOSTS);
  const transformers = await importOptional('@huggingface/transformers');
  if (cacheDir) transformers.env.cacheDir = cacheDir;
  const extractor = await transformers.pipeline('feature-extraction', model, { dtype });
  return {
    name: 'local',
    model: `${model}@${dtype}`,
    calls: 0,
    async embed(texts) {
      this.calls += 1;
      const out = await extractor(texts, { pooling: 'mean', normalize: true });
      return out.tolist().map((row) => Float32Array.from(row));
    },
  };
}

export async function getProvider(name, options = {}) {
  if (name === 'fake') return createFakeProvider(options);
  if (name === 'local') return createLocalProvider(options);
  if (name === 'voyage') {
    loadedProviderModules.add('voyage');
    const { createVoyageProvider } = await import('./embed-voyage.mjs');
    return createVoyageProvider(options);
  }
  throw new Error(`Unknown provider "${name}" (expected local, voyage or fake)`);
}

function cacheFileFor(cacheDir, provider) {
  return path.join(cacheDir, `${provider.name}-${provider.model.replace(/[^\w.-]+/g, '_')}.jsonl`);
}

/** @returns {Promise<{ map: Map<string, Float32Array>, needsNewline: boolean }>} */
async function readCache(file) {
  const map = new Map();
  let text = '';
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const { h, v } = JSON.parse(line);
      map.set(h, Float32Array.from(v));
    } catch {
      // A torn last line from an interrupted run is ignored and recomputed.
    }
  }
  // After an interrupted write the file may not end with a newline; the next append must
  // start on a fresh line or its first record would be glued to the torn one.
  return { map, needsNewline: text.length > 0 && !text.endsWith('\n') };
}

/**
 * Embed chunks, reusing cached vectors by chunk hash.
 * @returns {Promise<{ vectors: Float32Array[], computed: number, cached: number }>}
 */
export async function embedChunks(chunks, provider, { cacheDir, batchSize = BATCH_SIZE, onProgress } = {}) {
  await mkdir(cacheDir, { recursive: true });
  const file = cacheFileFor(cacheDir, provider);
  const { map: cache, needsNewline } = await readCache(file);
  let prefix = needsNewline ? '\n' : '';
  const missing = [];
  const seen = new Set();
  for (const chunk of chunks) {
    if (!cache.has(chunk.hash) && !seen.has(chunk.hash)) {
      seen.add(chunk.hash);
      missing.push(chunk);
    }
  }
  for (let i = 0; i < missing.length; i += batchSize) {
    const batch = missing.slice(i, i + batchSize);
    const vectors = await provider.embed(batch.map((c) => c.text));
    const lines = batch.map((c, j) => {
      cache.set(c.hash, vectors[j]);
      return JSON.stringify({ h: c.hash, v: Array.from(vectors[j], (x) => Math.round(x * 1e6) / 1e6) });
    });
    await appendFile(file, `${prefix}${lines.join('\n')}\n`);
    prefix = '';
    onProgress?.(Math.min(i + batchSize, missing.length), missing.length);
  }
  return {
    vectors: chunks.map((c) => cache.get(c.hash)),
    computed: missing.length,
    cached: chunks.length - missing.length,
  };
}
