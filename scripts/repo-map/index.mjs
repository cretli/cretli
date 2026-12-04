#!/usr/bin/env node
// Repo map experiment CLI. Plan: Cretli todo 5ff29a20.
// node scripts/repo-map/index.mjs --name <n> --root <dir> [--root <dir>...]
//   [--provider local|voyage|fake] [--projection pca|umap] [--exclude <glob>]...
//   [--dup-threshold 0.92] [--cluster-threshold 0.88] [--sample N] [--out <dir>] [--cache-dir <dir>]
//   [--drift [--drift-band 0.90,0.985] [--drift-sample 40] [--drift-seed 7]] [--judge none|fake|claude-cli|ollama]
//   [--judge-model <id>] [--drift-from <drift.json>]
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chunkRoots } from './chunk.mjs';
import { embedChunks, getProvider, REPO_ROOT } from './embed.mjs';
import { analyze } from './analyze.mjs';
import { project, mulberry32 } from './project.mjs';
import { buildReportData, renderHtml } from './report.mjs';
import { buildDrift, DRIFT_DEFAULTS } from './drift.mjs';
import { getJudge, judgePairs, PROMPT_VERSION } from './judge.mjs';

const JUDGES = ['none', 'fake', 'claude-cli', 'ollama'];

const USAGE = 'Usage: node scripts/repo-map/index.mjs --name <n> --root <dir> [--root <dir>...] '
  + '[--provider local|voyage|fake] [--projection pca|umap] [--exclude <glob>] [--dup-threshold 0.92] '
  + '[--cluster-threshold 0.88] [--sample N] [--out <dir>] [--cache-dir <dir>] '
  + '[--drift] [--drift-band lo,hi] [--drift-sample N] [--drift-seed N] [--judge none|fake|claude-cli|ollama] '
  + '[--judge-model <id>] [--drift-from <drift.json>]';

function parsePositiveInt(flag, raw, { allowZero = false } = {}) {
  if (!(allowZero ? /^\d+$/ : /^[1-9]\d*$/).test(raw)) throw new Error(`${flag} must be a ${allowZero ? 'non-negative' : 'positive'} integer, got "${raw}"`);
  return Number(raw);
}

function parseBand(raw) {
  const parts = raw.split(',');
  const nums = parts.map((x) => Number(x));
  if (parts.length !== 2 || parts.some((x) => x.trim() === '') || nums.some((x) => !Number.isFinite(x) || x < -1 || x > 1) || nums[0] >= nums[1]) {
    throw new Error(`--drift-band must be "lo,hi" with -1 <= lo < hi <= 1, got "${raw}"`);
  }
  return nums;
}

function parseThreshold(flag, raw) {
  const value = Number(raw);
  if (raw.trim() === '' || !Number.isFinite(value) || value < -1 || value > 1) {
    throw new Error(`${flag} must be a number between -1 and 1, got "${raw}"`);
  }
  return value;
}

export function parseArgs(argv) {
  const args = {
    roots: [], exclude: [], provider: 'local', projection: 'pca', dupThreshold: 0.92, clusterThreshold: 0.88,
    drift: false, driftBand: [DRIFT_DEFAULTS.lo, DRIFT_DEFAULTS.hi], driftSample: DRIFT_DEFAULTS.sample, driftSeed: DRIFT_DEFAULTS.seed, judge: 'none',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = () => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) throw new Error(`Missing value for ${flag}`);
      i += 1;
      return v;
    };
    switch (flag) {
      case '--name': args.name = value(); break;
      case '--root': args.roots.push(value()); break;
      case '--exclude': args.exclude.push(value()); break;
      case '--provider': args.provider = value(); break;
      case '--projection': args.projection = value(); break;
      case '--dup-threshold': args.dupThreshold = parseThreshold(flag, value()); break;
      case '--cluster-threshold': args.clusterThreshold = parseThreshold(flag, value()); break;
      case '--sample': args.sample = parsePositiveInt(flag, value()); break;
      case '--drift': args.drift = true; break;
      case '--drift-band': args.driftBand = parseBand(value()); break;
      case '--drift-sample': args.driftSample = parsePositiveInt(flag, value()); break;
      case '--drift-seed': args.driftSeed = parsePositiveInt(flag, value(), { allowZero: true }); break;
      case '--judge': {
        const v = value();
        if (!JUDGES.includes(v)) throw new Error(`--judge must be one of ${JUDGES.join(', ')}, got "${v}"`);
        args.judge = v;
        break;
      }
      case '--judge-model': args.judgeModel = value(); break;
      case '--drift-from': args.driftFrom = value(); break;
      case '--out': args.out = value(); break;
      case '--cache-dir': args.cacheDir = value(); break;
      case '--help': case '-h': args.help = true; break;
      default: throw new Error(`Unknown argument ${flag}`);
    }
  }
  if (args.help) return args;
  if (args.driftFrom) {
    if (args.judge === 'none') throw new Error('--drift-from must be used with --judge fake|claude-cli|ollama');
    return args;
  }
  if (args.judge !== 'none' && !args.drift) throw new Error('--judge must be used with --drift or --drift-from');
  if (!args.roots.length) throw new Error('At least one --root is required');
  if (!args.name) args.name = args.roots.map((r) => path.basename(path.resolve(r))).join('+');
  return args;
}

function sampleChunks(chunks, n, seed = 7) {
  if (n >= chunks.length) return chunks;
  const rand = mulberry32(seed);
  const idx = chunks.map((_, i) => i);
  for (let i = idx.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [idx[i], idx[j]] = [idx[j], idx[i]];
  }
  return idx.slice(0, n).sort((a, b) => a - b).map((i) => chunks[i]);
}

// Captured before any provider installs its fetch guard; only the ollama judge receives it.
const nativeFetch = globalThis.fetch;

/** Judge the sample in place (sets p.judge) and return drift meta fields. */
async function judgeSample(drift, args, { cacheDir, log }) {
  const judge = getJudge(args.judge, { model: args.judgeModel, fetchImpl: nativeFetch });
  const todo = drift.sample.filter((p) => !p.skip);
  if (judge.name === 'claude-cli') log(`[repo-map] judge claude-cli (${judge.model}): code of ${todo.length} pairs is sent to Anthropic`);
  const { verdicts, calls, cached } = await judgePairs(todo, judge, {
    cacheDir: path.join(path.dirname(cacheDir), 'judge-cache'),
    onProgress: (done, total) => {
      if (done === total || done % 10 === 0) log(`[repo-map] judged ${done}/${total}`);
    },
  });
  todo.forEach((p, i) => { p.judge = verdicts[i]; });
  const byVerdict = {};
  for (const v of verdicts) byVerdict[v.verdict] = (byVerdict[v.verdict] ?? 0) + 1;
  return {
    provider: judge.name,
    model: judge.model,
    promptVersion: PROMPT_VERSION,
    judged: verdicts.filter((v) => v.verdict !== 'error').length,
    errors: byVerdict.error ?? 0,
    byVerdict,
    calls,
    cached,
    ...(judge.costUsd ? { costUsd: Math.round(judge.costUsd * 10000) / 10000 } : {}),
  };
}

/** Report view of the drift stage: sample without full texts (diff is enough to read). */
function driftForReport(drift) {
  return {
    meta: drift.meta,
    sample: drift.sample.map(({ textA, textB, ...rest }) => rest),
  };
}

function labelsTemplate(drift, seed) {
  const ids = drift.sample.filter((p) => !p.skip).map((p) => p.id);
  const rand = mulberry32(seed + 1);
  for (let i = ids.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [ids[i], ids[j]] = [ids[j], ids[i]];
  }
  const byId = new Map(drift.sample.map((p) => [p.id, p]));
  return {
    instructions: 'Blind labels: fill "label" (bug|helper|intentional|noise) and "note" before any model run. Read the code and the diff in drift.json only.',
    labels: Object.fromEntries(ids.map((id) => {
      const p = byId.get(id);
      return [id, { a: `${p.chunkA.path}:${p.chunkA.startLine}`, b: `${p.chunkB.path}:${p.chunkB.startLine}`, label: '', note: '' }];
    })),
  };
}

async function writeDriftOutputs(outDir, drift, data) {
  await writeFile(path.join(outDir, 'drift.json'), JSON.stringify(drift, null, 1));
  data.drift = driftForReport(drift);
  data.meta.drift = drift.meta;
  await writeFile(path.join(outDir, 'report.json'), JSON.stringify(data));
  await writeFile(path.join(outDir, 'report.html'), renderHtml(data));
}

/** --drift-from: judge a saved sample without re-chunking, re-embedding or re-sampling. */
async function runDriftFrom(args, log) {
  const driftPath = path.resolve(args.driftFrom);
  const outDir = path.dirname(driftPath);
  const cacheDir = path.resolve(args.cacheDir ?? path.join(REPO_ROOT, 'data', 'repo-map', 'cache'));
  const drift = JSON.parse(await readFile(driftPath, 'utf8'));
  let data;
  try {
    data = JSON.parse(await readFile(path.join(outDir, 'report.json'), 'utf8'));
  } catch (err) {
    throw new Error(`--drift-from needs report.json next to ${driftPath} (${err.code ?? err.message}); rerun with --drift first`);
  }
  Object.assign(drift.meta, await judgeSample(drift, args, { cacheDir, log }));
  await writeDriftOutputs(outDir, drift, data);
  log(`[repo-map] drift judged=${drift.meta.judged} errors=${drift.meta.errors} ${JSON.stringify(drift.meta.byVerdict)}`);
  log(`[repo-map] report: ${path.join(outDir, 'report.html')}`);
  return { outDir, data, drift };
}

export async function run(args, log = console.log) {
  if (args.driftFrom) return runDriftFrom(args, log);
  const timings = {};
  const time = async (label, fn) => {
    const t0 = performance.now();
    const result = await fn();
    timings[label] = Math.round(performance.now() - t0);
    log(`[repo-map] ${label}: ${(timings[label] / 1000).toFixed(1)} s`);
    return result;
  };
  const outDir = path.resolve(args.out ?? path.join(REPO_ROOT, 'data', 'repo-map', args.name));
  const cacheDir = path.resolve(args.cacheDir ?? path.join(REPO_ROOT, 'data', 'repo-map', 'cache'));

  const chunked = await time('chunk', () => chunkRoots(args.roots, { exclude: args.exclude }));
  const perRoot = {};
  for (const c of chunked.chunks) perRoot[c.root] = (perRoot[c.root] ?? 0) + 1;
  for (const [root, count] of Object.entries(perRoot)) log(`[repo-map] ${root}: ${count} chunks`);
  log(`[repo-map] files=${chunked.files} chunks=${chunked.chunks.length} parseErrors=${chunked.parseErrors}`);
  const chunks = args.sample ? sampleChunks(chunked.chunks, args.sample) : chunked.chunks;

  const provider = await time('load-provider', () => getProvider(args.provider, { cacheDir: path.join(path.dirname(cacheDir), 'models') }));
  const embedded = await time('embed', () => embedChunks(chunks, provider, {
    cacheDir,
    onProgress: (done, total) => {
      if (done === total || done % 512 === 0) log(`[repo-map] embedded ${done}/${total}`);
    },
  }));
  const analysis = await time('analyze', () => analyze(chunks, embedded.vectors, {
    dupThreshold: args.dupThreshold,
    clusterThreshold: args.clusterThreshold,
  }));
  const points = await time('project', () => project(embedded.vectors, args.projection));

  const meta = {
    name: args.name,
    roots: args.roots.map((r) => path.resolve(r)),
    provider: `${provider.name}:${provider.model}`,
    projection: args.projection,
    generatedAt: new Date().toISOString(),
    files: chunked.files,
    parseErrors: chunked.parseErrors,
    chunksTotal: chunked.chunks.length,
    chunksExpected: chunks.length,
    chunksEmbedded: embedded.vectors.filter(Boolean).length,
    computed: embedded.computed,
    cached: embedded.cached,
    sampled: Boolean(args.sample),
    complete: !args.sample && embedded.vectors.length === chunked.chunks.length,
    thresholds: { dup: args.dupThreshold, cluster: args.clusterThreshold },
    timingsMs: timings,
  };
  const data = buildReportData({ chunks, analysis, points, meta });
  await mkdir(outDir, { recursive: true });
  let drift;
  if (args.drift) {
    const built = await time('drift', () => buildDrift(chunks, analysis.scan, {
      lo: args.driftBand[0], hi: args.driftBand[1], sample: args.driftSample, seed: args.driftSeed,
    }));
    drift = { meta: built.stats, candidates: built.candidates, sample: built.sample };
    if (args.judge !== 'none') Object.assign(drift.meta, await time('judge', () => judgeSample(drift, args, { cacheDir, log })));
    await writeFile(path.join(outDir, 'labels.template.json'), JSON.stringify(labelsTemplate(drift, args.driftSeed), null, 1));
    await writeDriftOutputs(outDir, drift, data);
    log(`[repo-map] drift candidates=${built.stats.candidates} renameOnly=${built.stats.renameOnly} families=${built.stats.families} sampled=${built.stats.sampled} skipped=${JSON.stringify(built.stats.skipped)}`);
  } else {
    await writeFile(path.join(outDir, 'report.json'), JSON.stringify(data));
    await writeFile(path.join(outDir, 'report.html'), renderHtml(data));
  }
  log(`[repo-map] pairs=${analysis.pairs.length} clusters=${analysis.clusters.length} outliers=${analysis.outliers.length}`);
  log(`[repo-map] report: ${path.join(outDir, 'report.html')}`);
  return { outDir, data, drift };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`repo-map: ${err.message}\n${USAGE}`);
    process.exit(2);
  }
  if (args.help) {
    console.log(USAGE);
  } else {
    try {
      await run(args);
    } catch (err) {
      console.error(`repo-map: ${err.stack || err.message}`);
      process.exitCode = 1;
    }
  }
}
