// Deterministic SQLite dataset for the realistic load benchmark (docs/perf-bench.md).
//
// Every row is synthetic and derived only from (seed, index): no file outside the benchmark
// directory is read. The stores are written with the server's own schema (CORE_MIGRATIONS via
// openStorageDb) and its offline handlers (history appendEvents, delegation upsert), so the server
// under test boots on the result exactly as on a migrated production data directory. Backend
// markers are published through the marker writers.
//
// Application modules are imported lazily inside generateSQLiteDataset(): lib/runtime-paths.js fixes
// the data directory at import time, so they may only load after bindBenchDataDir() (owner.mjs).
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { assertBenchDirectory } from './owner.mjs';

export { createBenchDirectory, assertBenchDirectory, removeBenchDirectory, releaseBenchDirectory, bindBenchDataDir, REPO_DATA_DIR } from './owner.mjs';

export const SQLITE_SIZES = Object.freeze({
  quick: Object.freeze({ chats: 20000, delegations: 10000, decisions: 20000, openDecisions: 50, todos: 2000, workspaces: 12, historyMb: 200 }),
  full: Object.freeze({ chats: 20000, delegations: 10000, decisions: 20000, openDecisions: 50, todos: 2000, workspaces: 12, historyMb: 3072 }),
});

const HISTORY_GENERATION = 'bench-history-1';
const PRODUCER = 'bench-producer';
const EPOCH = 'bench-epoch-1';
const BASE_MS = Date.UTC(2026, 0, 1);
const RECORD_BYTES = 4096;
/** Every generated title/text starts with this marker; tests use it to prove nothing foreign got in. */
export const MARKER_TEXT = 'Synthetic benchmark content';

/** Load the persistence modules after verifying the process data directory is the owned one. */
async function loadAppModules(dir) {
  const { resolveDataPath } = await import('../../../lib/runtime-paths.js');
  if (path.resolve(resolveDataPath()) !== path.resolve(dir)) {
    throw new Error(`Refusing to generate: the process data directory is ${resolveDataPath()}, not the benchmark directory (call bindBenchDataDir before importing application modules)`);
  }
  const [dbLifecycle, binding, history, marker, coordinator, receipts, delegation, delegationSchema, decisions, chats] = await Promise.all([
    import('../../../lib/storage/db-lifecycle.js'),
    import('../../../lib/storage/dataset-binding.js'),
    import('../../../lib/storage/chat-history-store.js'),
    import('../../../lib/persist/chat-history-backend-marker.js'),
    import('../../../lib/storage/coordinator.js'),
    import('../../../lib/storage/command-receipts.js'),
    import('../../../lib/persist/delegation-sqlite.js'),
    import('../../../lib/persist/delegation-schema.js'),
    import('../../../lib/persist/decisions-runtime.js'),
    import('../../../lib/persist/chats-legacy-store.js'),
  ]);
  return { ...dbLifecycle, ...binding, historyCommands: history.commands, HISTORY_MAX_APPEND_EVENTS: history.HISTORY_MAX_APPEND_EVENTS,
    HISTORY_RETENTION_LIMIT: history.HISTORY_RETENTION_LIMIT, HISTORY_MAX_COMMAND_BYTES: history.HISTORY_MAX_COMMAND_BYTES, ...marker, ...coordinator, ...receipts, ...delegation, ...delegationSchema, ...decisions, saveChats: chats.saveChats };
}

/** Deterministic PRNG so two runs build identical datasets. */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const hex = (n, width) => (n >>> 0).toString(16).padStart(width, '0').slice(-width);
/** UUID-shaped ids (accepted by every id validator) that encode seed and index. */
export const chatId = (seed, i) => `b0c4a7${hex(seed, 2)}-${hex(seed >>> 8, 4)}-4000-8000-${String(i).padStart(12, '0')}`;
export const sessionId = (seed, i) => `b0c45e55-${hex(seed, 4)}-4000-8000-${String(i).padStart(12, '0')}`;
export const todoId = (seed, w, i) => `b0c4d0d0-${hex(seed, 4)}-4${hex(w, 3)}-8000-${String(i).padStart(12, '0')}`;
export const decisionId = (seed, i) => `b0c4dec1-${hex(seed, 4)}-4000-8000-${String(i).padStart(12, '0')}`;
export const delegationId = (seed, i) => `b0c4de1e-${hex(seed, 4)}-4000-8000-${String(i).padStart(12, '0')}`;
const iso = (offsetMin) => new Date(BASE_MS + offsetMin * 60_000).toISOString();

/** Pseudo-random filler text of exactly `bytes` ASCII bytes (no repeated block, so SQLite pages do not compress away). */
function filler(rand, bytes) {
  const words = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet', 'kilo', 'lima'];
  let out = '';
  while (out.length < bytes) out += `${words[Math.floor(rand() * words.length)]} `;
  return out.slice(0, bytes);
}

/** Open a store file with the server's schema and bind it to its dataset generation. */
function openStore(m, dir, filename, generation) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const handle = m.openStorageDb({ dir, filename, create: true });
  m.bindDatasetGeneration(handle.db, generation);
  const prepared = new Map();
  const ctx = { db: handle.db, prepare: (sql) => { if (!prepared.has(sql)) prepared.set(sql, handle.db.prepare(sql)); return prepared.get(sql); } };
  return { handle, ctx, db: handle.db };
}

function inTransaction(db, work) {
  db.exec('BEGIN');
  try { const out = work(); db.exec('COMMIT'); return out; } catch (error) { db.exec('ROLLBACK'); throw error; }
}

/**
 * Pure: per-chat history plan for a byte target. Records are RECORD_BYTES each and a chat never
 * holds more than the store's retention limit.
 */
export function historyPlan(chats, historyBytes, retentionLimit = Infinity) {
  if (!chats || !historyBytes) return { perChat: 0, recordBytes: RECORD_BYTES };
  const perChat = Math.min(retentionLimit, Math.max(1, Math.round(historyBytes / chats / RECORD_BYTES)));
  return { perChat, recordBytes: RECORD_BYTES };
}

/**
 * Write the synthetic dataset into an owned data directory.
 *
 * @param {{ dir: string, seed?: number, chats?: number, delegations?: number, decisions?: number, openDecisions?: number,
 *   todos?: number, workspaces?: number, historyMb?: number, log?: (line: string) => void }} options
 */
export async function generateSQLiteDataset(options) {
  const { dir } = assertBenchDirectory(options.dir);
  // Checked before the application modules load: importing them may create runtime files in the data dir.
  if (fs.readdirSync(dir).length) throw new Error('Benchmark data directory must be empty');
  const m = await loadAppModules(dir);
  const seed = options.seed ?? 1;
  const sizes = { ...SQLITE_SIZES.quick, ...Object.fromEntries(Object.entries(options).filter(([k, v]) => k in SQLITE_SIZES.quick && v !== undefined)) };
  for (const [key, value] of Object.entries({ seed, ...sizes })) {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid ${key}: ${value}`);
  }
  if (sizes.workspaces < 1) throw new Error('At least one workspace is required');
  const log = options.log || (() => {});
  const started = Date.now();
  const rand = mulberry32(seed);
  const root = path.dirname(dir);
  const folders = Array.from({ length: sizes.workspaces }, (_, w) => path.join(root, 'workspaces', `synthetic-${String(w).padStart(2, '0')}`));
  for (const folder of folders) fs.mkdirSync(folder, { recursive: true });
  const files = [];
  const counts = {};

  // Chats: chats.json, the store the server boots on (the SQLite chats runtime exists but server start never
  // activates it). Forks every third chat after the first page, spread over the workspaces.
  {
    const chats = [];
    for (let i = 0; i < sizes.chats; i += 1) {
      chats.push({
        id: chatId(seed, i), title: `${MARKER_TEXT}: chat ${i}`, cursorSessionId: sessionId(seed, i), agentTransport: 'sdk',
        workspaceFolder: folders[i % folders.length], createdAt: iso(i), updatedAt: iso(i + 3),
        ...(i >= 200 && i % 3 === 0 ? { forkParentChatId: chatId(seed, i - folders.length * 4) } : {}),
      });
    }
    m.saveChats(chats);
    files.push(...fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => path.join(dir, entry.name)));
    counts.chats = chats.length;
    log(`chats: ${counts.chats}`);
  }

  // Todos: one document per workspace in the todos/<sha256(folder)>.json layout. The row-level SQLite todos
  // backend refuses the whole-document routes the UI uses (/api/todos, /blocked: DOCUMENT_API_UNSUPPORTED), so
  // production still serves todos from this layout. The first entries carry a draft plan for the open cards.
  const openPerWorkspace = Math.ceil(sizes.openDecisions / folders.length);
  const todoUpdatedAt = (w, i) => iso(10_000 + w * 10 + i);
  {
    const todosDir = path.join(dir, 'todos');
    fs.mkdirSync(todosDir, { recursive: true, mode: 0o700 });
    counts.todos = 0;
    folders.forEach((folder, w) => {
      const statuses = ['done', 'done', 'ready', 'idea', 'done', 'deferred'];
      const items = Array.from({ length: sizes.todos }, (_, i) => ({
        id: todoId(seed, w, i), title: `${MARKER_TEXT}: todo ${w}/${i}`, body: filler(rand, 200), status: i < openPerWorkspace ? 'idea' : statuses[i % statuses.length],
        parentId: i >= 40 && i % 5 !== 0 ? todoId(seed, w, i - (i % 5)) : '', siblingIndex: i, createdAt: iso(i), updatedAt: todoUpdatedAt(w, i),
        ...(i < openPerWorkspace ? { plan: { markdown: `${MARKER_TEXT}: plan ${w}/${i}\n\n${filler(rand, 400)}` } } : {}),
      }));
      const file = path.join(todosDir, `${createHash('sha256').update(folder, 'utf8').digest('hex')}.json`);
      fs.writeFileSync(file, JSON.stringify({ version: 1, updatedAt: iso(20_000), items, idempotency: {} }));
      files.push(file);
      counts.todos += items.length;
    });
    log(`todos: ${counts.todos} in ${folders.length} workspaces`);
  }

  // Chat history: localUser/assistant records of RECORD_BYTES each through the store's own append command.
  const plan = historyPlan(sizes.chats, sizes.historyMb * 1024 * 1024, m.HISTORY_RETENTION_LIMIT);
  {
    const store = openStore(m, path.join(dir, 'storage'), 'cretli-store.sqlite', HISTORY_GENERATION);
    let events = 0;
    let bytes = 0;
    const append = m.historyCommands['history.appendEvents'];
    // One command must stay under the store's byte limit: records are RECORD_BYTES plus ~0.5 KiB of envelope.
    const perCommand = Math.max(1, Math.min(m.HISTORY_MAX_APPEND_EVENTS, Math.floor((m.HISTORY_MAX_COMMAND_BYTES - 4096) / (RECORD_BYTES + 512))));
    try {
      for (let start = 0; start < sizes.chats; start += 50) {
        inTransaction(store.db, () => {
          for (let c = start; c < Math.min(sizes.chats, start + 50); c += 1) {
            for (let e = 0; e < plan.perChat; e += perCommand) {
              const batch = [];
              for (let k = e; k < Math.min(plan.perChat, e + perCommand); k += 1) {
                const text = `${MARKER_TEXT} ${c}/${k}: ${filler(rand, plan.recordBytes - 64)}`;
                const rec = k % 2 === 0
                  ? { kind: 'localUser', text }
                  : { kind: 'sdk', harness: 'bench', event: { type: 'assistant', streamTextMode: 'snapshot', message: { role: 'assistant', content: [{ type: 'text', text }] } } };
                batch.push({ clientSeq: k + 1, createdAt: BASE_MS + k * 1000, rec });
                bytes += text.length;
              }
              const payload = JSON.parse(JSON.stringify({
                datasetGeneration: HISTORY_GENERATION, chatId: chatId(seed, c), chatEpoch: EPOCH, producerId: PRODUCER,
                cursorSessionId: sessionId(seed, c), coalesce: false, events: batch,
              }));
              // Same receipt envelope the worker host builds, so the row encoding (incl. receipts) matches the live path.
              append({ ...store.ctx, commandId: `bench-${seed}-${c}-${e}`, name: 'history.appendEvents' }, {
                receipt: { v: m.RECEIPT_ENVELOPE_VERSION, datasetGeneration: HISTORY_GENERATION, requestDigest: m.computeRequestDigest('history.appendEvents', payload) },
                payload,
              });
              events += batch.length;
            }
          }
        });
        if (start % 2000 === 0) log(`history: ${start}/${sizes.chats} chats`);
      }
      counts.historyEvents = Number(store.db.prepare('SELECT count(*) AS n FROM chat_history_events').get().n);
      counts.historyTextBytes = bytes;
      if (counts.historyEvents !== events) throw new Error(`history count mismatch: ${counts.historyEvents} != ${events}`);
      files.push(store.handle.filePath);
    } finally { store.handle.close(); }
    // The marker is published like an operator cutover: under a short-lived coordinator lease, released before the server boots.
    const controlDir = path.join(dir, 'storage-control');
    const coordinator = m.createStorageCoordinator({ controlDir, autoRenew: false });
    coordinator.acquire();
    try {
      m.selectHistoryBackend({ controlDir, coordinator, backend: 'sqlite', expectedRevision: 0, confirmCutover: true, selectedBy: 'perf-bench', datasetGeneration: HISTORY_GENERATION, now: () => BASE_MS });
    } finally {
      try { coordinator.release(); } catch { /* close below still frees the lease */ }
      coordinator.close();
    }
    log(`history: ${counts.historyEvents} events, ${(bytes / 1024 / 1024).toFixed(0)} MiB text`);
  }

  // Decision cards: plan approvals over the draft-plan todos; only `openDecisions` stay pending.
  const openCards = [];
  {
    const store = openStore(m, path.join(dir, 'decisions'), m.DECISIONS_STORE_FILE, m.DECISIONS_DATASET_GENERATION);
    try {
      const insert = store.db.prepare(`INSERT INTO decisions (id, workspace_key, dedupe_key, status, revision, subject_updated_at, seq, doc_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
      inTransaction(store.db, () => {
        const options = [{ id: 'approve', label: 'Approve', effect: 'Approves the synthetic plan.' }, { id: 'reject', label: 'Reject', effect: 'Requests a synthetic plan revision.' }];
        let open = 0;
        for (let i = 0; i < sizes.decisions; i += 1) {
          const w = i % folders.length;
          const slot = Math.floor(i / folders.length);
          const pending = open < sizes.openDecisions && slot < openPerWorkspace;
          const t = pending ? slot : openPerWorkspace + (slot % Math.max(1, sizes.todos - openPerWorkspace));
          const subject = { todoId: todoId(seed, w, Math.min(t, Math.max(0, sizes.todos - 1))), updatedAt: pending ? todoUpdatedAt(w, slot) : iso(i) };
          const createdAt = iso(i);
          const card = {
            id: decisionId(seed, i), kind: 'plan_approval', workspaceFolder: folders[w], dedupeKey: `plan_approval:${folders[w]}:${subject.todoId}:${i}`,
            title: `${MARKER_TEXT}: decision ${i}`, summary: `${MARKER_TEXT}: plan approval`, evidence: [], producer: 'todo-adapter',
            status: pending ? 'pending' : 'decided', revision: pending ? 1 : 3, subject, options, recommended: 'approve', createdAt,
            events: [{ key: 'proposed', type: 'proposed', at: createdAt, snapshot: { title: `${MARKER_TEXT}: decision ${i}`, options: options.map((o) => ({ id: o.id, label: o.label })), recommended: 'approve' }, seq: 1 }],
            ...(pending ? {} : { optionId: 'reject', decidedAt: iso(i + 30), decidedBy: { kind: 'human' }, response: { text: '' } }),
          };
          if (pending) { open += 1; openCards.push({ id: card.id, workspaceFolder: card.workspaceFolder, revision: 1 }); }
          insert.run(card.id, card.workspaceFolder, card.dedupeKey, card.status, card.revision, subject.updatedAt, i + 1, JSON.stringify(card));
        }
        store.db.prepare('UPDATE decision_meta SET revision = ? WHERE id = 1').run(sizes.decisions);
      });
      counts.decisions = Number(store.db.prepare('SELECT count(*) AS n FROM decisions').get().n);
      counts.openDecisions = Number(store.db.prepare("SELECT count(*) AS n FROM decisions WHERE status = 'pending'").get().n);
      files.push(store.handle.filePath);
    } finally { store.handle.close(); }
    log(`decisions: ${counts.decisions} (${counts.openDecisions} open)`);
  }

  // Delegations: implement/review jobs between synthetic chats.
  {
    const db = m.openDelegationSqlite({ dataDir: dir });
    try {
      const statuses = ['completed', 'completed', 'completed', 'failed', 'cancelled'];
      db.exec('BEGIN');
      for (let i = 0; i < sizes.delegations; i += 1) {
        const at = iso(i);
        m.upsertDelegationSqlite(db, {
          id: delegationId(seed, i), revision: 1, parentChatId: sizes.chats ? chatId(seed, i % sizes.chats) : '',
          childChatId: sizes.chats ? chatId(seed, (i * 7 + 1) % sizes.chats) : '', workspaceFolder: folders[i % folders.length],
          status: statuses[i % statuses.length], assignment: i % 3 === 0 ? 'review' : 'implement', executor: { transport: 'sdk', model: 'synthetic-model' },
          createdAt: at, startedAt: iso(i + 1), finishedAt: iso(i + 3), lastTransitionAt: iso(i + 3), updatedAt: iso(i + 3),
          // Terminal jobs as production leaves them: the report reached the parent history, so boot reconciliation skips them.
          historyDeliveredAt: iso(i + 4),
          report: `${MARKER_TEXT}: report ${i}\n${filler(rand, 1500)}\nVERDICT: PASS`, attempts: [],
        });
      }
      db.exec('COMMIT');
      counts.delegations = Number(db.prepare('SELECT count(*) AS n FROM delegations').get().n);
    } finally { m.closeDelegationSqlite(); }
    files.push(path.join(dir, 'delegations.sqlite'));
    // Switched-store markers as left by the JSON -> SQLite migration (lib/persist/delegation-migrate.js), so a JSON
    // writer refuses; the server selects SQLite through CRETLI_DELEGATION_STORE=sqlite like the production unit.
    for (const name of ['delegations.json', 'delegation-mailbox.json']) {
      const file = path.join(dir, name);
      fs.writeFileSync(file, JSON.stringify({ v: m.DELEGATION_SQLITE_SCHEMA_VERSION, backend: 'sqlite', migratedAt: iso(0), backupDir: '', counts: { delegations: counts.delegations, mailbox: 0 } }));
      files.push(file);
    }
    log(`delegations: ${counts.delegations}`);
  }

  const manifest = {
    schema: 'cretli-perf-bench-dataset-v1', seed, sizes, counts, historyPerChat: plan.perChat, folders,
    sampleChatIds: Array.from({ length: Math.min(sizes.chats, 400) }, (_, i) => chatId(seed, i)),
    openCards, generationMs: Date.now() - started,
  };
  fs.writeFileSync(path.join(root, 'bench-manifest.json'), JSON.stringify(manifest));
  return { ...manifest, files: files.map((f) => path.relative(root, f)) };
}

/** sha256 over the row-count summary: same seed and sizes must give the same digest. */
export function datasetDigest(result) {
  return createHash('sha256').update(JSON.stringify({ seed: result.seed, counts: result.counts, perChat: result.historyPerChat })).digest('hex');
}
