import './helpers/isolated-data-dir.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  CHAT_SEARCH_LIMITS, CHAT_SEARCH_RANKING, buildSnippet, createChatSearchQuery, normalizeChatSearchFilters, parseChatSearchQuery, stemWord,
} from '../lib/chat-search/query.js';
import { buildCorpusIndex, readCorpus } from './helpers/chat-search-corpus.js';

const NOW = '2026-12-05T00:00:00.000Z';
const DAY = 86_400_000;
const ADB_CHAT = '64dceaa4-52fc-4026-812c-ed3f98494128';

/** In-memory engine over a small ad-hoc corpus. */
function engineOf(chats) {
  const { db } = buildCorpusIndex({ chats });
  return { db, engine: createChatSearchQuery(db) };
}

/** A chat with sane defaults; `events` is a list of [role, text]. */
const chat = (id, events, extra = {}) => ({
  id, title: extra.title ?? `Chat ${id}`, workspace: '/ws/a', harness: 'claude', lastActivityAt: '2026-12-01T00:00:00.000Z', events, ...extra,
});

const ids = (result) => result.items.map((i) => i.chat_id);

describe('chat search query: normalization and sanitization', () => {
  it('reduces every word to letters/digits so FTS5 syntax never reaches MATCH', () => {
    const parsed = parseChatSearchQuery({ query: 'foo" OR bar* NEAR(x y) title:secret ^start {user} -minus AND' });
    const fts = parsed.groups.flatMap((g) => g.alternatives.map((a) => a.fts));
    for (const expr of fts) assert.match(expr, /^"[\p{L}\p{N}_ ]+"\*?$/u, `unsafe alternative ${expr}`);
    assert.deepEqual(parsed.groups.map((g) => g.label[0]), ['foo', 'bar', 'near', 'x', 'y', 'title', 'secret', 'start']);
  });

  it('runs hostile input through the engine without SQL/FTS errors', () => {
    const { engine } = engineOf([chat('c1', [['user', 'quote "test" and star * near title']])]);
    for (const query of ['"', '*', 'NEAR(', ')(', 'title:', '{user}:x', "'; DROP TABLE chat_doc; --", 'a"b*c^d', '   ', '']) {
      assert.doesNotThrow(() => engine.search({ query, now: NOW }), `query ${JSON.stringify(query)}`);
    }
    assert.deepEqual(ids(engine.search({ query: 'quote" test*', now: NOW })), ['c1']);
  });

  it('drops words without a letter or digit (underscore-only would be an empty FTS5 phrase)', () => {
    assert.deepEqual(parseChatSearchQuery({ query: '___ __ foo_bar _x_' }).groups.map((g) => g.label[0]), ['foo_bar', '_x_']);
    assert.equal(parseChatSearchQuery({ query: '____' }).groups.length, 0);
    assert.deepEqual(parseChatSearchQuery({ groups: [['___'], ['____long']] }).groups.map((g) => g.label), [['____long']]);
    const { engine } = engineOf([chat('c1', [['user', 'foo_bar lives here']])]);
    for (const request of [{ query: '___' }, { query: '________' }, { groups: [['___', '__']] }, { query: '___', filters: { roles: ['user'] } }]) {
      const result = engine.search({ ...request, now: NOW });
      assert.equal(result.items.length, 0, JSON.stringify(request));
      assert.equal(result.query.mode, 'none');
    }
    // An underscore-only group disappears; the remaining group still applies.
    assert.deepEqual(ids(engine.search({ groups: [['___', '__'], ['foo']], now: NOW })), ['c1']);
    // A mixed word keeps working; unicode61 splits it into the phrase "foo bar".
    assert.deepEqual(ids(engine.search({ query: 'foo_bar', now: NOW })), ['c1']);
    assert.deepEqual(ids(engine.search({ query: '___ foo_bar', filters: { roles: ['user'] }, now: NOW })), ['c1']);
  });

  it('rejects an unparsable now instead of producing NaN scores', () => {
    const { engine } = engineOf([chat('c1', [['user', 'kestrel']])]);
    assert.throws(() => engine.search({ query: 'kestrel', now: 'yesterday-ish' }), { code: 'CHAT_SEARCH_INVALID_QUERY' });
    assert.throws(() => engine.search({ query: 'kestrel', now: Number.NaN }), { code: 'CHAT_SEARCH_INVALID_QUERY' });
    for (const now of [undefined, null, '', NOW, Date.parse(NOW)]) {
      const [item] = engine.search({ query: 'kestrel', now }).items;
      assert.ok(Number.isFinite(item.score), `now ${String(now)}`);
    }
  });

  it('drops stopwords, stems long words into prefixes and keeps short words exact', () => {
    const parsed = parseChatSearchQuery({ query: 'instalowanie APK przez VPN' });
    assert.deepEqual(parsed.groups.map((g) => g.label[0]), ['instalowanie', 'apk', 'vpn']);
    assert.equal(parsed.groups[0].alternatives[0].fts, `"${stemWord('instalowanie')}"*`);
    assert.equal(parsed.groups[1].alternatives[0].fts, '"apk"');
    // Only stopwords: they are kept rather than producing an empty query.
    assert.deepEqual(parseChatSearchQuery({ query: 'to jest' }).groups.map((g) => g.label[0]), ['to', 'jest']);
  });

  it('caps groups and alternatives', () => {
    const many = Array.from({ length: 20 }, (_, i) => `word${i}`).join(' ');
    assert.equal(parseChatSearchQuery({ query: many }).groups.length, CHAT_SEARCH_LIMITS.maxGroups);
    const groups = Array.from({ length: 8 }, (_, g) => Array.from({ length: 5 }, (_, a) => `g${g}alt${a}`));
    const total = parseChatSearchQuery({ groups }).groups.reduce((n, g) => n + g.alternatives.length, 0);
    assert.equal(total, CHAT_SEARCH_LIMITS.maxTerms);
  });

  it('validates filters and dates', () => {
    assert.throws(() => normalizeChatSearchFilters({ filters: { roles: ['system'] } }), { code: 'CHAT_SEARCH_INVALID_QUERY' });
    assert.throws(() => normalizeChatSearchFilters({ filters: { since: 'not a date' } }), { code: 'CHAT_SEARCH_INVALID_QUERY' });
    assert.throws(() => normalizeChatSearchFilters({ filters: { archived: 'maybe' } }), { code: 'CHAT_SEARCH_INVALID_QUERY' });
    assert.equal(normalizeChatSearchFilters({ filters: { since: '2026-01-02' } }).since, '2026-01-02T00:00:00.000Z');
  });

  it('cuts snippets around the first matching word', () => {
    const text = `${'lorem '.repeat(60)}Tailscale działa ${'ipsum '.repeat(60)}`;
    const snippet = buildSnippet(text, ['tailscale'], 80);
    assert.ok(snippet.includes('Tailscale'));
    assert.ok(snippet.startsWith('…') && snippet.endsWith('…'));
    assert.equal(buildSnippet('short text', ['x']), 'short text');
  });
});

describe('chat search query: groups and ranking', () => {
  it('ORs alternatives inside a group and ANDs groups on the chat (across documents)', () => {
    const { engine } = engineOf([
      chat('both-split', [['user', 'adb connect fails'], ['assistant', 'use tailscale address']]),
      chat('adb-only', [['user', 'adb connect fails again']]),
      chat('vpn-only', [['user', 'wireguard tunnel is up']]),
      chat('both-one-doc', [['user', 'adb over vpn works']]),
    ]);
    const result = engine.search({ groups: [['adb'], ['vpn', 'tailscale', 'wireguard']], now: NOW });
    assert.deepEqual(new Set(ids(result)), new Set(['both-split', 'both-one-doc']));
    assert.ok(result.items.every((i) => i.match === 'all' && i.matched_groups.length === 2));
  });

  it('scores a synonym group by its best alternative, never by their sum', () => {
    const { engine } = engineOf([
      chat('lists-all', [['tool', 'grep vpn tailscale wireguard docs']]),
      chat('other', [['user', 'unrelated words here']]),
    ]);
    const score = (groups) => engine.search({ groups, now: NOW }).items.find((i) => i.chat_id === 'lists-all').score;
    const single = Math.max(score([['vpn']]), score([['tailscale']]), score([['wireguard']]));
    assert.ok(Math.abs(score([['vpn', 'tailscale', 'wireguard']]) - single) < 1e-6);
  });

  it('weights roles: user over tool, and a title hit gets the title bonus', () => {
    const { engine } = engineOf([
      chat('in-tool', [['tool', 'kestrel appears here once'], ['user', 'filler words only']]),
      chat('in-user', [['user', 'kestrel appears here once'], ['tool', 'filler words only']]),
    ]);
    assert.deepEqual(ids(engine.search({ query: 'kestrel', now: NOW })), ['in-user', 'in-tool']);

    const titled = engineOf([
      chat('title-hit', [['assistant', 'kestrel appears here once']], { title: 'Kestrel migration' }),
      chat('no-title', [['assistant', 'kestrel appears here once']], { title: 'Something else' }),
    ]).engine.search({ query: 'kestrel', now: NOW });
    assert.deepEqual(ids(titled), ['title-hit', 'no-title']);
    const ratio = titled.items[0].score / titled.items[1].score;
    assert.ok(ratio > 1 + CHAT_SEARCH_RANKING.titleBonus * 0.5, `title ratio ${ratio}`);
  });

  it('gives the exact-phrase bonus to free text found as a phrase', () => {
    const { engine } = engineOf([
      chat('scattered', [['user', 'the event is blocked loop here today']]),
      chat('phrase', [['user', 'the event loop is blocked here today']]),
    ]);
    assert.deepEqual(ids(engine.search({ query: 'event loop', now: NOW })), ['phrase', 'scattered']);
  });

  it('prefers recent chats when everything else is equal', () => {
    const { engine } = engineOf([
      chat('old', [['user', 'kestrel nest']], { lastActivityAt: new Date(Date.parse(NOW) - 400 * DAY).toISOString() }),
      chat('new', [['user', 'kestrel nest']], { lastActivityAt: new Date(Date.parse(NOW) - DAY).toISOString() }),
    ]);
    assert.deepEqual(ids(engine.search({ query: 'kestrel', now: NOW })), ['new', 'old']);
  });

  it('keeps chats missing one word of a 3+ word free-text query as a lower partial tier', () => {
    const { engine } = engineOf([
      chat('partial', [['user', 'alpha beta gamma gamma gamma gamma']]),
      chat('full', [['user', 'alpha beta gamma delta']]),
    ]);
    const result = engine.search({ query: 'alpha beta delta gamma', now: NOW });
    assert.deepEqual(ids(result), ['full', 'partial']);
    assert.deepEqual(result.items.map((i) => i.match), ['all', 'partial']);
    // Two words: strict AND, no partial tier.
    assert.deepEqual(ids(engine.search({ query: 'alpha delta', now: NOW })), ['full']);
  });
});

describe('chat search query: families, exclusion and fallback', () => {
  const family = () => engineOf([
    chat('root', [['user', 'planning the feature']], { title: 'Root plan' }),
    chat('child', [['assistant', 'kestrel implementation finished']], { parent: 'root', title: 'Root plan (task)' }),
    chat('grandchild', [['assistant', 'kestrel review passed']], { parent: 'child', title: 'Root plan (review)' }),
    chat('stranger', [['user', 'kestrel elsewhere']]),
  ]);

  it('collapses forks and subchats to the family root', () => {
    const { engine } = family();
    const result = engine.search({ query: 'kestrel', now: NOW });
    const item = result.items.find((i) => i.chat_id === 'root');
    assert.ok(item, `items ${ids(result)}`);
    assert.ok(['child', 'grandchild'].includes(item.best_chat_id));
    assert.deepEqual(new Set(item.children.map((c) => c.chat_id)), new Set(['child', 'grandchild']));
    assert.equal(result.items.length, 2);
    assert.ok(item.hits.every((h) => h.pointer === `cretli-ref chat=${h.chat_id} seq=${h.seq}`));

    const flat = engine.search({ query: 'kestrel', now: NOW, collapse: false });
    assert.deepEqual(new Set(ids(flat)), new Set(['child', 'grandchild', 'stranger']));
  });

  it('excludes the calling chat and its descendants', () => {
    const { engine } = family();
    assert.deepEqual(ids(engine.search({ query: 'kestrel', now: NOW, excludeChatId: 'root' })), ['stranger']);
    const fromChild = engine.search({ query: 'kestrel', now: NOW, excludeChatId: 'child', collapse: false });
    assert.deepEqual(ids(fromChild), ['stranger']);
  });

  it('falls back to trigram substring search when words are not tokens', () => {
    const { engine } = engineOf([
      chat('identifier', [['assistant', 'patched chatsearchservice and reran']]),
      chat('noise', [['assistant', 'nothing relevant']]),
    ]);
    const result = engine.search({ query: 'searchserv', now: NOW });
    assert.deepEqual(ids(result), ['identifier']);
    assert.equal(result.query.mode, 'trigram');
    assert.equal(result.items[0].match, 'substring');
  });

  it('lists a chat once when it is both a trigram full match and a partial word match', () => {
    const { engine } = engineOf([
      chat('root', [['user', 'unrelated planning notes']], { title: 'Root plan' }),
      chat('member', [['assistant', 'alpha beta patched chatsearchservice']], { parent: 'root', title: 'Root plan (task)' }),
    ]);
    // FTS: alpha + beta match, `searchserv*` does not (partial tier); trigram: all three match as substrings.
    const result = engine.search({ query: 'alpha beta searchserv', now: NOW });
    assert.equal(result.items.length, 1);
    const [item] = result.items;
    assert.equal(item.chat_id, 'root');
    assert.equal(item.match, 'substring');
    assert.deepEqual(item.children.map((c) => c.chat_id), ['member']);
    assert.deepEqual(ids(engine.search({ query: 'alpha beta searchserv', now: NOW, collapse: false })), ['member']);
  });

  it('appends trigram matches after word matches when the word index finds too little', () => {
    const { engine } = engineOf([
      chat('word', [['user', 'the nest flew']]),
      // A word prefix would match `nest*`; only the trigram projection finds it inside the token.
      chat('substring', [['user', 'see kestrelnest module']]),
    ]);
    const result = engine.search({ query: 'nest', now: NOW });
    assert.equal(result.query.mode, 'mixed');
    assert.deepEqual(result.items.map((i) => [i.chat_id, i.match]), [['word', 'all'], ['substring', 'substring']]);
  });
});

describe('chat search query: scope, range and pagination', () => {
  it('pages with a cursor bound to the query', () => {
    const chats = Array.from({ length: 25 }, (_, i) => chat(`c${String(i).padStart(2, '0')}`, [['user', `kestrel ${'x '.repeat(i)}`]]));
    const { engine } = engineOf(chats);
    const seen = [];
    let cursor = null;
    let pages = 0;
    do {
      const page = engine.search({ query: 'kestrel', now: NOW, limit: 10, cursor });
      assert.equal(page.total, 25);
      seen.push(...ids(page));
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor);
    assert.equal(pages, 3);
    assert.equal(new Set(seen).size, 25);
    const first = engine.search({ query: 'kestrel', now: NOW, limit: 10 });
    assert.throws(() => engine.search({ query: 'other', now: NOW, cursor: first.nextCursor }), { code: 'CHAT_SEARCH_INVALID_CURSOR' });
    assert.throws(() => engine.search({ query: 'kestrel', now: NOW, cursor: 'garbage' }), { code: 'CHAT_SEARCH_INVALID_CURSOR' });
    assert.equal(engine.search({ query: 'kestrel', now: NOW, limit: 1000 }).items.length, Math.min(25, CHAT_SEARCH_LIMITS.maxLimit));
    assert.equal(engine.search({ query: 'kestrel', now: NOW }).items.length, CHAT_SEARCH_LIMITS.defaultLimit);
  });

  it('applies the date range per document before ranking', () => {
    // addChat dates event i of n at lastActivityAt − (n − i) minutes.
    const { engine } = engineOf([
      chat('old-hit', [['user', 'kestrel early'], ['user', 'later filler']], { lastActivityAt: '2026-06-01T00:00:00.000Z' }),
      chat('new-hit', [['user', 'kestrel recent']], { lastActivityAt: '2026-11-01T00:00:00.000Z' }),
      chat('mixed', [['user', 'kestrel early'], ...Array.from({ length: 3 }, () => ['user', 'filler'])], { lastActivityAt: '2026-11-02T00:00:00.000Z' }),
    ]);
    assert.deepEqual(new Set(ids(engine.search({ query: 'kestrel', now: NOW }))), new Set(['old-hit', 'new-hit', 'mixed']));
    assert.deepEqual(ids(engine.search({ query: 'kestrel', now: NOW, filters: { since: '2026-10-01' } })).sort(), ['mixed', 'new-hit']);
    assert.deepEqual(ids(engine.search({ query: 'kestrel', now: NOW, filters: { until: '2026-07-01' } })), ['old-hit']);
    // `mixed` has its only kestrel document 4 minutes before its last activity.
    assert.deepEqual(ids(engine.search({ query: 'kestrel', now: NOW, filters: { since: '2026-11-01T23:57:00.000Z' } })), []);
  });

  it('filters by workspace, archive state, harness and role inside SQL', () => {
    const { engine } = engineOf([
      chat('ws-a', [['user', 'kestrel']], { workspace: '/ws/a' }),
      chat('ws-b', [['tool', 'kestrel']], { workspace: '/ws/b', harness: 'codex' }),
      chat('archived', [['assistant', 'kestrel']], { workspace: '/ws/a', archived: true }),
    ]);
    const q = (filters) => ids(engine.search({ query: 'kestrel', now: NOW, filters })).sort();
    assert.deepEqual(q({ workspaces: ['/ws/a'] }), ['archived', 'ws-a']);
    assert.deepEqual(q({ workspaces: [] }), []);
    assert.deepEqual(q({ archived: 'exclude' }), ['ws-a', 'ws-b']);
    assert.deepEqual(q({ archived: 'only' }), ['archived']);
    assert.deepEqual(q({ harness: ['codex'] }), ['ws-b']);
    assert.deepEqual(q({ roles: ['user', 'assistant'] }), ['archived', 'ws-a']);
    assert.deepEqual(q({ chatIds: ['ws-b'] }), ['ws-b']);
  });

  it('intersects user workspace filters with the access scope instead of replacing it', () => {
    const { engine } = engineOf([
      chat('ws-a', [['user', 'kestrel']], { workspace: '/ws/a' }),
      chat('ws-b', [['user', 'kestrel']], { workspace: '/ws/b' }),
      chat('ws-c', [['user', 'kestrel']], { workspace: '/ws/c' }),
    ]);
    const q = (scope, filters) => ids(engine.search({ query: 'kestrel', now: NOW, scope: { workspaces: scope }, filters })).sort();
    assert.deepEqual(q(['/ws/a', '/ws/b'], {}), ['ws-a', 'ws-b']);
    assert.deepEqual(q(['/ws/a'], { workspaces: ['/ws/b'] }), [], 'a filter outside the scope must not leak');
    assert.deepEqual(q(['/ws/a'], { workspace: '/ws/c' }), []);
    assert.deepEqual(q(['/ws/a', '/ws/b'], { workspaces: ['/ws/b', '/ws/c'] }), ['ws-b']);
    assert.deepEqual(q([], { workspaces: ['/ws/a'] }), [], 'an empty scope stays empty');
    assert.deepEqual(normalizeChatSearchFilters({ scope: { workspaces: ['/ws/a'] }, filters: { workspaces: ['/ws/a', '/ws/z'] } }).workspaces, ['/ws/a']);
    // No scope: the user filter alone applies.
    assert.deepEqual(ids(engine.search({ query: 'kestrel', now: NOW, filters: { workspaces: ['/ws/c'] } })), ['ws-c']);
  });
});

describe('chat search query: golden set on the fixture corpus', () => {
  const corpus = readCorpus();
  const golden = JSON.parse(fs.readFileSync(new URL('./fixtures/chat-search-golden.json', import.meta.url), 'utf8'));
  const engine = createChatSearchQuery(buildCorpusIndex(corpus).db);
  const k = Number(golden.k) || 3;
  const request = (q) => ({ ...(q.groups ? { groups: q.groups } : { query: q.query }), limit: 10, now: corpus.now });
  const rankOf = (q) => engine.search(request(q)).items.slice(0, k)
    .findIndex((item) => [item.chat_id, item.best_chat_id, ...(item.children ?? []).map((c) => c.chat_id)].some((id) => q.expected.includes(id)));

  it('has at least 20 queries', () => assert.ok(golden.queries.length >= 20));

  it(`reaches recall@${k} >= 0.85`, () => {
    const misses = golden.queries.filter((q) => rankOf(q) < 0);
    const recall = 1 - misses.length / golden.queries.length;
    assert.ok(recall >= 0.85, `recall ${recall}, misses ${misses.map((q) => q.id)}`);
  });

  it('finds the ADB over VPN chat for the synonym groups and the dictated variant', () => {
    for (const request of [{ groups: [['adb'], ['vpn', 'tailscale', 'wireguard']] }, { query: 'instalowanie APK przez VPN' }]) {
      const top = engine.search({ ...request, limit: 10, now: corpus.now }).items.slice(0, 3);
      assert.ok(top.some((i) => i.chat_id === ADB_CHAT || i.best_chat_id === ADB_CHAT), `${JSON.stringify(request)} -> ${top.map((i) => i.chat_id)}`);
    }
    for (const q of golden.queries.filter((x) => x.required)) assert.ok(rankOf(q) >= 0, q.id);
  });
});
