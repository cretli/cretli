#!/usr/bin/env node
/**
 * Chat search evaluation: recall@k on the golden set and engine latency (p50/p95/p99).
 *
 *   node scripts/chat-search-eval.mjs                       # live index, read-only: data/storage/chat-search.sqlite
 *   node scripts/chat-search-eval.mjs --db <file>           # another index file, read-only
 *   node scripts/chat-search-eval.mjs --fixture [corpus.json] [--noise 2000]   # in-memory index from a fixture corpus
 *   options: --golden <file> --reps 5 --json --scope all|<workspace>
 *            --exclude <chatId>  calling chat of the excludeChatId latency pass (default: the largest family root)
 *            --stress   also time adversarial queries built only from very frequent words (latency only, reported as
 *                       stress_* and not gated: they show the worst case of the chat-level AND, not typical use)
 *
 * The live index is opened with `readOnly: true` and never migrated or written; the engine only issues SELECTs.
 * Latency is measured on warm repetitions (one discarded warm-up pass) of every golden query.
 * Exit code 1 when recall@k < 0.85, p95 > 300 ms, p99 > 800 ms (main or excludeChatId pass) or a `required` query misses.
 *
 * A live index can be incomplete (backfill still running): a query none of whose expected chats has a chat_meta row
 * cannot be answered by any ranking. Such queries are listed as `unindexed`, `recall_at_k_indexed` is computed
 * without them and the recall gate uses it when the index reports an unfinished backfill; `recall_at_k` stays the
 * figure over every query.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createChatSearchQuery } from '../lib/chat-search/query.js';
import { CHAT_SEARCH_MIGRATIONS } from '../lib/chat-search/schema.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TARGETS = Object.freeze({ recall: 0.85, p95: 300, p99: 800 });
/** Words that are frequent both in the noise corpus and in real history. */
const STRESS_QUERIES = Object.freeze(['test', 'watcher', 'serwer czat', 'kolejka sesja', 'test serwer czat', 'test serwer czat indeks ranking', 'review plan todo']);

function parseArgs(argv) {
  const out = { reps: 5, json: false, golden: path.join(ROOT, 'tests/fixtures/chat-search-golden.json'), db: null, fixture: null, noise: 0, scope: 'all', stress: false, exclude: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--reps') out.reps = Math.max(1, Number(next()) || 5);
    else if (a === '--json') out.json = true;
    else if (a === '--stress') out.stress = true;
    else if (a === '--golden') out.golden = path.resolve(next());
    else if (a === '--db') out.db = path.resolve(next());
    else if (a === '--noise') out.noise = Math.max(0, Number(next()) || 0);
    else if (a === '--scope') out.scope = next();
    else if (a === '--exclude') out.exclude = next();
    else if (a === '--fixture') {
      const peek = argv[i + 1];
      out.fixture = peek && !peek.startsWith('--') ? path.resolve(argv[++i]) : path.join(ROOT, 'tests/fixtures/chat-search-corpus.json');
    } else throw new Error(`unknown argument ${a}`);
  }
  return out;
}

/** @param {number[]} values @param {number} q */
function percentile(values, q) {
  if (!values.length) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))];
}

async function openIndex(opts) {
  if (opts.fixture) {
    const { buildCorpusIndex, readCorpus } = await import('../tests/helpers/chat-search-corpus.js');
    const corpus = readCorpus(opts.fixture);
    const { db } = buildCorpusIndex(corpus, { noiseChats: opts.noise });
    return { db, source: `fixture ${path.relative(ROOT, opts.fixture)}${opts.noise ? ` + ${opts.noise} noise chats` : ''}`, now: corpus.now };
  }
  const dataDir = process.env.CRETLI_DATA_DIR ? path.resolve(process.env.CRETLI_DATA_DIR) : path.join(ROOT, 'data');
  const file = opts.db ?? path.join(dataDir, 'storage', 'chat-search.sqlite');
  if (!fs.existsSync(file)) return { error: `live index not found: ${file}` };
  const db = new DatabaseSync(file, { readOnly: true });
  db.exec('PRAGMA query_only = 1');
  const version = Number(/** @type {any} */ (db.prepare('PRAGMA user_version').get()).user_version);
  // v2 holds the same data; v3 only adds family indexes (a read-only open cannot migrate, so measure it as it is).
  if (version < 2 || version > CHAT_SEARCH_MIGRATIONS.length) {
    db.close();
    return { error: `index schema ${version} is not supported by this code (2..${CHAT_SEARCH_MIGRATIONS.length}); start the server once to migrate it` };
  }
  const note = version < CHAT_SEARCH_MIGRATIONS.length ? ` (schema ${version}, family indexes missing until the server migrates it)` : '';
  return { db, source: `${path.relative(ROOT, file) || file}${note}`, now: undefined };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const golden = JSON.parse(fs.readFileSync(opts.golden, 'utf8'));
  const k = Number(golden.k) || 3;
  const opened = await openIndex(opts);
  if (opened.error) {
    console.error(`chat-search-eval: ${opened.error}`);
    process.exit(2);
  }
  const { db } = opened;
  const engine = createChatSearchQuery(db);
  const stats = /** @type {any} */ (db.prepare(`SELECT (SELECT count(*) FROM chat_meta) AS chats, (SELECT coalesce(max(rowid), 0) FROM chat_doc) AS docs,
    (SELECT backfill_state FROM index_meta WHERE id = 1) AS backfill`).get());
  const hasMeta = db.prepare('SELECT 1 AS ok FROM chat_meta WHERE chat_id = ?');
  const indexed = (q) => q.expected.some((id) => hasMeta.get(id));
  const filters = opts.scope && opts.scope !== 'all' ? { workspaces: [opts.scope] } : {};
  const request = (q) => ({ ...(q.groups ? { groups: q.groups } : { query: q.query }), filters, limit: 10, now: opened.now });
  // excludeChatId pass: the calling chat is the family with the most members (or --exclude), so the descendant
  // walk does the most work. Latency only; it is gated like the main pass.
  const excludeId = opts.exclude ?? /** @type {any} */ (db.prepare(`SELECT r, count(*) AS n FROM
    (SELECT coalesce(nullif(root_id, ''), parent_id) AS r FROM chat_meta) WHERE r <> '' GROUP BY r ORDER BY n DESC, r LIMIT 1`).get())?.r ?? null;
  const excludeSize = excludeId ? /** @type {any} */ (db.prepare(`WITH RECURSIVE x(id) AS (SELECT ? UNION SELECT m.chat_id FROM chat_meta m
    JOIN x ON m.parent_id = x.id OR m.root_id = x.id) SELECT count(*) AS n FROM x`).get(excludeId)).n : 0;

  const rows = [];
  const latencies = [];
  for (const q of golden.queries) {
    const first = engine.search(request(q)); // warm-up, not timed
    const top = first.items.slice(0, k);
    const ids = (item) => [item.chat_id, item.best_chat_id, ...(item.children ?? []).map((c) => c.chat_id)];
    const rank = top.findIndex((item) => ids(item).some((id) => q.expected.includes(id)));
    const times = [];
    for (let r = 0; r < opts.reps; r += 1) {
      const t0 = process.hrtime.bigint();
      engine.search(request(q));
      times.push(Number(process.hrtime.bigint() - t0) / 1e6);
    }
    latencies.push(...times);
    rows.push({ id: q.id, hit: rank >= 0, indexed: indexed(q), rank: rank >= 0 ? rank + 1 : null, required: q.required === true, mode: first.query.mode,
      total: first.total, top: top.map((i) => `${i.chat_id.slice(0, 8)} ${i.title.slice(0, 50)}`), p50: percentile(times, 0.5) });
  }
  /** @type {number[]} */
  const excludeTimes = [];
  if (excludeId) {
    for (const q of golden.queries) {
      const req = { ...request(q), excludeChatId: excludeId };
      engine.search(req);
      for (let r = 0; r < opts.reps; r += 1) {
        const t0 = process.hrtime.bigint();
        engine.search(req);
        excludeTimes.push(Number(process.hrtime.bigint() - t0) / 1e6);
      }
    }
  }
  /** @type {number[]} */
  const stressTimes = [];
  if (opts.stress) {
    for (const query of STRESS_QUERIES) {
      engine.search(request({ query }));
      for (let r = 0; r < opts.reps; r += 1) {
        const t0 = process.hrtime.bigint();
        engine.search(request({ query }));
        stressTimes.push(Number(process.hrtime.bigint() - t0) / 1e6);
      }
    }
  }
  db.close();

  const recall = rows.filter((r) => r.hit).length / rows.length;
  const indexedRows = rows.filter((r) => r.indexed);
  const recallIndexed = indexedRows.length ? indexedRows.filter((r) => r.hit).length / indexedRows.length : 0;
  // Only an index that says its backfill is unfinished may be judged on the indexed subset.
  const incomplete = stats.backfill && stats.backfill !== 'idle' && stats.backfill !== 'done';
  const gatedRecall = incomplete ? recallIndexed : recall;
  const summary = {
    source: opened.source, chats: stats.chats, doc_rowid_high: stats.docs, queries: rows.length, reps: opts.reps, k,
    recall_at_k: Math.round(recall * 1000) / 1000,
    recall_at_k_indexed: Math.round(recallIndexed * 1000) / 1000,
    unindexed: rows.filter((r) => !r.indexed).map((r) => r.id),
    backfill_state: stats.backfill ?? null,
    p50_ms: Math.round(percentile(latencies, 0.5) * 100) / 100,
    p95_ms: Math.round(percentile(latencies, 0.95) * 100) / 100,
    p99_ms: Math.round(percentile(latencies, 0.99) * 100) / 100,
    required_missed: rows.filter((r) => r.required && !r.hit).map((r) => r.id),
    recall_gate: incomplete ? 'indexed' : 'all',
    ...(excludeId ? {
      exclude_chat: excludeId, exclude_family_size: Number(excludeSize),
      exclude_p50_ms: Math.round(percentile(excludeTimes, 0.5) * 100) / 100,
      exclude_p95_ms: Math.round(percentile(excludeTimes, 0.95) * 100) / 100,
      exclude_p99_ms: Math.round(percentile(excludeTimes, 0.99) * 100) / 100,
    } : {}),
    ...(opts.stress ? {
      stress_queries: STRESS_QUERIES.length,
      stress_p50_ms: Math.round(percentile(stressTimes, 0.5) * 100) / 100,
      stress_p95_ms: Math.round(percentile(stressTimes, 0.95) * 100) / 100,
      stress_max_ms: Math.round(Math.max(...stressTimes) * 100) / 100,
    } : {}),
  };
  const latencyOk = (p95, p99) => p95 <= TARGETS.p95 && p99 <= TARGETS.p99;
  const pass = gatedRecall >= TARGETS.recall && latencyOk(summary.p95_ms, summary.p99_ms)
    && (!excludeId || latencyOk(summary.exclude_p95_ms, summary.exclude_p99_ms)) && !summary.required_missed.length;
  if (opts.json) {
    console.log(JSON.stringify({ summary, pass, rows }, null, 2));
  } else {
    for (const r of rows) console.log(`${r.hit ? 'HIT ' : (r.indexed ? 'MISS' : 'N/A ')} ${r.rank ?? '-'}  ${r.id.padEnd(24)} ${r.mode.padEnd(7)} total=${r.total} p50=${r.p50.toFixed(2)}ms  ${r.hit ? '' : `top: ${r.top.join(' | ')}`}`);
    console.log(JSON.stringify(summary));
    console.log(pass ? 'PASS' : `FAIL (targets: recall@${k} >= ${TARGETS.recall}, p95 <= ${TARGETS.p95} ms, p99 <= ${TARGETS.p99} ms, required queries hit)`);
  }
  process.exit(pass ? 0 : 1);
}

main().catch((error) => { console.error(error); process.exit(2); });
