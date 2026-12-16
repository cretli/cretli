/**
 * Build an in-memory chat search index from a corpus fixture (tests/fixtures/chat-search-corpus.json shape).
 * Shared by tests/chat-search-query.test.js and the fixture mode of scripts/chat-search-eval.mjs.
 */
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { migrateChatSearchDatabase } from '../../lib/chat-search/schema.js';
import { createChatSearchIndexStore } from '../../lib/chat-search/index-store.js';
import { extractChatTitleDocuments } from '../../lib/chat-search/extract.js';

export const CORPUS_PATH = new URL('../fixtures/chat-search-corpus.json', import.meta.url);

/** @param {string | URL} [file] */
export function readCorpus(file = CORPUS_PATH) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/**
 * @param {{ chats: any[] }} corpus
 * @param {{ noiseChats?: number, noiseDocs?: number, db?: DatabaseSync }} [options] noise adds generated chats with
 *   common words, for rough latency numbers on a larger index.
 */
export function buildCorpusIndex(corpus, options = {}) {
  const db = options.db ?? new DatabaseSync(':memory:');
  migrateChatSearchDatabase(db);
  const store = createChatSearchIndexStore(db);
  const byId = new Map(corpus.chats.map((c) => [c.id, c]));
  const rootOf = (c) => {
    let cur = c;
    for (let i = 0; i < 8 && cur?.parent && byId.has(cur.parent); i += 1) cur = byId.get(cur.parent);
    return cur && cur !== c ? cur.id : (c.parent || '');
  };
  for (const chat of corpus.chats) addChat(store, chat, rootOf(chat));
  const noise = options.noiseChats ?? 0;
  if (noise > 0) addNoise(store, noise, options.noiseDocs ?? 40);
  return { db, store };
}

/** @param {any} store @param {any} chat @param {string} rootId */
export function addChat(store, chat, rootId = '') {
  const last = Date.parse(chat.lastActivityAt ?? '2026-01-01T00:00:00.000Z');
  const events = chat.events ?? [];
  const docs = [
    ...extractChatTitleDocuments({ title: chat.title, workspace: chat.workspace, harness: chat.harness, createdAt: chat.createdAt ?? '' }),
    ...events.map(([role, text], i) => ({ seq: i + 1, role, text, createdAt: new Date(last - (events.length - i) * 60_000).toISOString() })),
  ].map((d) => ({ ...d, chatId: chat.id }));
  // `archivedThrough` marks the head of the chat as archive memory (trimmed from history, archived_tier = 1).
  const through = Number(chat.archivedThrough) || 0;
  const live = docs.filter((d) => d.text && !(d.seq > 0 && d.seq <= through));
  const archived = docs.filter((d) => d.text && d.seq > 0 && d.seq <= through);
  if (live.length) store.upsertDocs(live);
  if (archived.length) store.upsertDocs(archived, { archivedTier: 1 });
  store.setMeta({
    chat_id: chat.id, workspace_key: chat.workspace ?? '', archived: chat.archived ? 1 : 0, harness: chat.harness ?? '',
    parent_id: chat.parent ?? '', root_id: rootId, title: chat.title ?? '', last_activity_at: chat.lastActivityAt ?? '',
    src_epoch: 'e1', src_next_seq: events.length + 1,
  });
}

const NOISE_WORDS = ('test serwer czat todo review plan implementacja błąd poprawka build front backend worker storage sqlite '
  + 'indeks watcher delegacja model harness pętla kolejka sesja użytkownik ustawienia panel widok komponent stan zdarzenie '
  + 'raport wynik plik katalog commit gałąź integracja migracja schemat tabela zapytanie ranking wydajność pamięć cache').split(' ');

/** Noise chats per family: each block is a chain (fork of a fork …) under its first chat, like long delegation trees. */
const NOISE_FAMILY = 50;

/** Deterministic pseudo-random noise chats (LCG), so latency runs are comparable. */
function addNoise(store, count, docsPerChat) {
  let seed = 42;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const sentence = (n) => Array.from({ length: n }, () => NOISE_WORDS[Math.floor(rnd() * NOISE_WORDS.length)]).join(' ');
  const roles = ['user', 'assistant', 'assistant', 'tool', 'thinking'];
  for (let c = 0; c < count; c += 1) {
    const id = `noise-${String(c).padStart(6, '0')}`;
    const events = Array.from({ length: docsPerChat }, () => [roles[Math.floor(rnd() * roles.length)], sentence(12 + Math.floor(rnd() * 40))]);
    const first = c - (c % NOISE_FAMILY);
    const parent = c === first ? '' : `noise-${String(c - 1).padStart(6, '0')}`;
    addChat(store, {
      id, title: `Noise ${sentence(5)}`, workspace: `/ws/${first % 7}`, harness: 'claude', archived: c % 5 === 0, parent,
      lastActivityAt: new Date(Date.UTC(2026, 0, 1) + (c % 330) * 86_400_000).toISOString(), events,
    }, parent ? `noise-${String(first).padStart(6, '0')}` : '');
  }
}
