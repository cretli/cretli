// Repo map experiment, stage 3: near-duplicate pairs, clusters and module outliers.
// Similarity is computed in row blocks over all chunks; the full n x n matrix never exists.
// s_in / s_out and the cross-file top-k are exact for every block size.

export const DEFAULTS = Object.freeze({
  topK: 10,
  blockSize: 1024,
  dupThreshold: 0.92,
  clusterThreshold: 0.88,
  minLines: 5,
  maxPairs: 100,
  maxClusters: 30,
  minClusterSize: 3,
  outlierMinOut: 0.85,
  outlierMinGap: 0.1,
  maxOutliers: 50,
});

/** Stack unit-normalised vectors into one Float32Array (row-major). */
export function toMatrix(vectors) {
  const n = vectors.length;
  const d = n ? vectors[0].length : 0;
  const m = new Float32Array(n * d);
  for (let i = 0; i < n; i += 1) {
    const v = vectors[i];
    if (v.length !== d) throw new Error(`Vector ${i} has ${v.length} dims, expected ${d}`);
    let sum = 0;
    for (let k = 0; k < d; k += 1) sum += v[k] * v[k];
    const norm = Math.sqrt(sum) || 1;
    for (let k = 0; k < d; k += 1) m[i * d + k] = v[k] / norm;
  }
  return { m, n, d };
}

function insertTopK(list, k, j, sim) {
  if (list.length === k && sim <= list[k - 1].sim) return;
  let pos = list.length;
  while (pos > 0 && list[pos - 1].sim < sim) pos -= 1;
  list.splice(pos, 0, { j, sim });
  if (list.length > k) list.pop();
}

/**
 * Scan all pairs once, in row blocks.
 * Per chunk: cross-file top-k neighbours, s_in (best match in its module, other file) and
 * s_out (best match outside its module) with the index of that match.
 */
export function scanNeighbours(chunks, vectors, { topK = DEFAULTS.topK, blockSize = DEFAULTS.blockSize } = {}) {
  const { m, n, d } = toMatrix(vectors);
  const neighbours = Array.from({ length: n }, () => []);
  const sIn = new Float32Array(n);
  const sOut = new Float32Array(n);
  const outIdx = new Int32Array(n).fill(-1);
  const row = new Float32Array(n);
  for (let start = 0; start < n; start += blockSize) {
    const end = Math.min(n, start + blockSize);
    for (let i = start; i < end; i += 1) {
      const oi = i * d;
      for (let j = 0; j < n; j += 1) {
        let dot = 0;
        const oj = j * d;
        for (let k = 0; k < d; k += 1) dot += m[oi + k] * m[oj + k];
        row[j] = dot;
      }
      const ci = chunks[i];
      let bestIn = 0;
      let bestOut = 0;
      let bestOutJ = -1;
      for (let j = 0; j < n; j += 1) {
        if (j === i) continue;
        const cj = chunks[j];
        if (cj.path === ci.path) continue;
        const sim = row[j];
        if (cj.module === ci.module) {
          if (sim > bestIn) bestIn = sim;
        } else if (sim > bestOut) {
          bestOut = sim;
          bestOutJ = j;
        }
        // Identical copies are reported by findExactGroups; keeping them out of top-k leaves
        // room for rewritten near-duplicates, the case only embeddings can find.
        if (!ci.hash || cj.hash !== ci.hash) insertTopK(neighbours[i], topK, j, sim);
      }
      sIn[i] = bestIn;
      sOut[i] = bestOut;
      outIdx[i] = bestOutJ;
    }
  }
  return { neighbours, sIn, sOut, outIdx };
}

const lineCount = (c) => c.endLine - c.startLine + 1;
const round = (x) => Math.round(x * 10000) / 10000;

export function findPairs(chunks, scan, opts = {}) {
  const { dupThreshold, minLines, maxPairs } = { ...DEFAULTS, ...opts };
  const seen = new Set();
  const pairs = [];
  scan.neighbours.forEach((list, i) => {
    for (const { j, sim } of list) {
      if (sim < dupThreshold) break;
      const key = i < j ? `${i}:${j}` : `${j}:${i}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (Math.max(lineCount(chunks[i]), lineCount(chunks[j])) < minLines) continue;
      // Identical text is reported by findExactGroups; pairs are the near-duplicates only embeddings can find.
      if (chunks[i].hash && chunks[i].hash === chunks[j].hash) continue;
      pairs.push({ a: Math.min(i, j), b: Math.max(i, j), sim: round(sim) });
    }
  });
  pairs.sort((x, y) => y.sim - x.sim || x.a - y.a || x.b - y.b);
  return pairs.slice(0, maxPairs);
}

export function findClusters(chunks, scan, opts = {}) {
  const { clusterThreshold, minClusterSize, maxClusters } = { ...DEFAULTS, ...opts };
  const parent = Int32Array.from({ length: chunks.length }, (_, i) => i);
  const find = (x) => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  scan.neighbours.forEach((list, i) => {
    for (const { j, sim } of list) {
      if (sim < clusterThreshold) break;
      const a = find(i);
      const b = find(j);
      if (a !== b) parent[Math.max(a, b)] = Math.min(a, b);
    }
  });
  const groups = new Map();
  for (let i = 0; i < chunks.length; i += 1) {
    const r = find(i);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(i);
  }
  const clusters = [];
  for (const members of groups.values()) {
    const files = new Set(members.map((i) => chunks[i].path));
    if (members.length >= minClusterSize && files.size >= 2) {
      const modules = new Set(members.map((i) => chunks[i].module));
      clusters.push({ members, files: files.size, modules: modules.size });
    }
  }
  clusters.sort((x, y) => y.members.length - x.members.length || x.members[0] - y.members[0]);
  return clusters.slice(0, maxClusters);
}

/** Outlier: s_out >= outlierMinOut and s_out - s_in >= outlierMinGap. */
export function findOutliers(chunks, scan, opts = {}) {
  const { outlierMinOut, outlierMinGap, maxOutliers } = { ...DEFAULTS, ...opts };
  const out = [];
  for (let i = 0; i < chunks.length; i += 1) {
    const gap = scan.sOut[i] - scan.sIn[i];
    if (scan.sOut[i] >= outlierMinOut && gap >= outlierMinGap - 1e-6) {
      out.push({ i, sIn: round(scan.sIn[i]), sOut: round(scan.sOut[i]), gap: round(gap), nearest: scan.outIdx[i] });
    }
  }
  out.sort((x, y) => y.gap - x.gap || x.i - y.i);
  return out.slice(0, maxOutliers);
}

/** Identical chunks (same hash) in 2+ files, at least minLines long; sorted by redundant lines. */
export function findExactGroups(chunks, opts = {}) {
  const { minLines, maxPairs } = { ...DEFAULTS, ...opts };
  const byHash = new Map();
  chunks.forEach((c, i) => {
    if (!c.hash || lineCount(c) < minLines) return;
    if (!byHash.has(c.hash)) byHash.set(c.hash, []);
    byHash.get(c.hash).push(i);
  });
  const groups = [];
  for (const members of byHash.values()) {
    const files = new Set(members.map((i) => chunks[i].path));
    if (files.size < 2) continue;
    groups.push({ members, files: files.size, redundantLines: (members.length - 1) * lineCount(chunks[members[0]]) });
  }
  groups.sort((x, y) => y.redundantLines - x.redundantLines || x.members[0] - y.members[0]);
  return groups.slice(0, maxPairs);
}

export function analyze(chunks, vectors, opts = {}) {
  const scan = scanNeighbours(chunks, vectors, opts);
  return {
    exact: findExactGroups(chunks, opts),
    pairs: findPairs(chunks, scan, opts),
    clusters: findClusters(chunks, scan, opts),
    outliers: findOutliers(chunks, scan, opts),
    scan,
  };
}
