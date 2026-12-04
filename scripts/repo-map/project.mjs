// Repo map experiment, stage 4: 2D projection.
// Default: deterministic PCA (power iteration, no dependencies). Optional: UMAP from
// optional-packages/repo-map with a fixed seed.
import { importOptional } from './embed.mjs';

function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i += 1) s += a[i] * b[i];
  return s;
}

function normalizeInPlace(v) {
  const norm = Math.sqrt(dot(v, v)) || 1;
  for (let i = 0; i < v.length; i += 1) v[i] /= norm;
}

/** Fix the sign so the component's largest-magnitude coordinate is positive. */
function canonicalSign(v) {
  let best = 0;
  for (let i = 1; i < v.length; i += 1) if (Math.abs(v[i]) > Math.abs(v[best])) best = i;
  if (v[best] < 0) for (let i = 0; i < v.length; i += 1) v[i] = -v[i];
}

export function pca2(vectors, { iterations = 100 } = {}) {
  const n = vectors.length;
  if (!n) return [];
  const d = vectors[0].length;
  const mean = new Float64Array(d);
  for (const v of vectors) for (let k = 0; k < d; k += 1) mean[k] += v[k] / n;
  const x = vectors.map((v) => Float64Array.from(v, (val, k) => val - mean[k]));
  const components = [];
  for (let c = 0; c < 2; c += 1) {
    const w = new Float64Array(d);
    for (let k = 0; k < d; k += 1) w[k] = 1 / Math.sqrt(d) + (k % 7) * 1e-3;
    normalizeInPlace(w);
    for (let it = 0; it < iterations; it += 1) {
      const next = new Float64Array(d);
      for (const row of x) {
        const proj = dot(row, w);
        for (let k = 0; k < d; k += 1) next[k] += proj * row[k];
      }
      for (const prev of components) {
        const p = dot(next, prev);
        for (let k = 0; k < d; k += 1) next[k] -= p * prev[k];
      }
      normalizeInPlace(next);
      w.set(next);
    }
    canonicalSign(w);
    components.push(w);
  }
  return x.map((row) => [dot(row, components[0]), dot(row, components[1])]);
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export async function umap2(vectors, { seed = 42 } = {}) {
  const { UMAP } = await importOptional('umap-js');
  const umap = new UMAP({ nComponents: 2, random: mulberry32(seed) });
  return umap.fit(vectors.map((v) => Array.from(v)));
}

export async function project(vectors, method = 'pca') {
  if (method === 'pca') return pca2(vectors);
  if (method === 'umap') return umap2(vectors);
  throw new Error(`Unknown projection "${method}" (expected pca or umap)`);
}

export { mulberry32 };
