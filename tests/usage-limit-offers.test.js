import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  OFFERS_FEED_MAX_BYTES, addLimitOffer, dispatchOfferReminders, listLimitOffers, offerReminderText, pollOffersFeed, setLimitOfferStatus,
} from '../lib/usage/limit-offers.ts';
import { applyUsageSettingsPatch, normalizeOffersFeedUrl } from '../lib/usage/usage-settings.ts';
import { registerUsageRoutes } from '../lib/routes/usage-routes.js';

const HOUR = 3_600_000;
const NOW = Date.parse('2026-12-25T12:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();
const newDir = () => mkdtempSync(path.join(tmpdir(), 'limit-offers-'));
const offer = (hours, extra = {}) => ({ name: 'Free reset', provider: 'Claude', endsAt: iso(NOW + hours * HOUR), ...extra });
const add = (dataDir, value, now = NOW) => addLimitOffer({ dataDir, now, source: 'manual', offer: value });

function sender(dataDir) {
  const sent = [];
  return { sent, run: (now) => dispatchOfferReminders({ dataDir, now, lang: 'en', publish: async (n) => { sent.push(n); }, push: async () => {} }) };
}

test('reminders: on adding, 48 h and 6 h before the end, each once', async () => {
  const dataDir = newDir();
  const { sent, run } = sender(dataDir);
  add(dataDir, offer(100));
  for (const hour of [0, 1, 51, 53, 60, 93, 95, 99, 101]) await run(NOW + hour * HOUR);
  assert.deepEqual(sent.map((n) => n.fingerprint.split(':').pop()), ['added', '48h', '6h']);
  assert.equal(new Set(sent.map((n) => n.fingerprint)).size, 3);
  assert.equal(listLimitOffers({ dataDir, now: NOW + 101 * HOUR }).offers[0].status, 'expired');
});

test('a late addition sends one reminder, not all missed ones', async () => {
  const dataDir = newDir();
  const { sent, run } = sender(dataDir);
  add(dataDir, offer(5));
  await Promise.all([run(NOW), run(NOW)]);
  assert.equal(sent.length, 1);
  assert.match(sent[0].title, /5 h/);
});

test('used and skipped offers are silent; restoring brings reminders back', async () => {
  for (const status of ['used', 'skipped']) {
    const dataDir = newDir();
    const { sent, run } = sender(dataDir);
    const { offer: row } = add(dataDir, offer(100));
    await run(NOW);
    assert.equal(setLimitOfferStatus({ dataDir, now: NOW, id: row.id, status }).ok, true);
    await run(NOW + 60 * HOUR);
    assert.equal(sent.length, 1);
    setLimitOfferStatus({ dataDir, now: NOW, id: row.id, status: 'active' });
    await run(NOW + 60 * HOUR);
    assert.equal(sent.length, 2);
  }
});

test('a decision made while a reminder is being sent is kept', async () => {
  const dataDir = newDir();
  const { offer: row } = add(dataDir, offer(100));
  await dispatchOfferReminders({
    dataDir, now: NOW, lang: 'en', push: async () => {},
    publish: async () => { setLimitOfferStatus({ dataDir, now: NOW, id: row.id, status: 'used' }); },
  });
  assert.equal(listLimitOffers({ dataDir, now: NOW }).offers[0].status, 'used');
});

test('a failed notification is retried on the next tick', async () => {
  const dataDir = newDir();
  add(dataDir, offer(100));
  await dispatchOfferReminders({ dataDir, now: NOW, publish: async () => { throw new Error('disk'); }, push: async () => {} });
  const { sent, run } = sender(dataDir);
  await run(NOW);
  assert.equal(sent.length, 1);
});

test('instants need a zone and mean the same moment everywhere', () => {
  const dataDir = newDir();
  assert.equal(add(dataDir, offer(0, { endsAt: '2026-12-31T16:00:00' })).error, 'offer_end_invalid');
  const row = add(dataDir, offer(0, { endsAt: '2026-12-31T16:00:00+01:00' })).offer;
  assert.equal(row.endsAt, '2026-12-31T15:00:00.000Z');
  assert.match(offerReminderText(row, 'added', 140, 'pl', 'Europe/Warsaw').body, /31 grudnia 2026, 16:00 CET/);
  assert.match(offerReminderText(row, 'added', 140, 'en', 'America/New_York').body, /31 December 2026, 10:00/);
  assert.match(offerReminderText(row, 'added', 140, 'en').body, /Reset for free/);
  // Same instant in another notation is the same offer.
  assert.equal(add(dataDir, offer(0, { endsAt: '2026-12-31T15:00:00Z' })).created, false);
});

test('invalid offers are refused, text is flattened', () => {
  const dataDir = newDir();
  assert.equal(add(dataDir, offer(10, { name: ' ' })).error, 'offer_name_required');
  assert.equal(add(dataDir, offer(10, { provider: '' })).error, 'offer_provider_required');
  assert.equal(add(dataDir, offer(-1)).error, 'offer_already_ended');
  assert.equal(add(dataDir, offer(10, { url: 'javascript:alert(1)' })).error, 'offer_url_invalid');
  assert.equal(add(dataDir, offer(10, { startsAt: iso(NOW + 20 * HOUR) })).error, 'offer_start_after_end');
  assert.equal(add(dataDir, offer(10, { name: 'A\n\u202eB' })).offer.name, 'A B');
});

test('a damaged store is not overwritten', () => {
  const dataDir = newDir();
  mkdirSync(path.join(dataDir, 'usage'));
  const file = path.join(dataDir, 'usage', 'limit-offers.json');
  writeFileSync(file, '{broken');
  assert.throws(() => add(dataDir, offer(10)));
  assert.equal(readFileSync(file, 'utf8'), '{broken');
});

test('feed address: this computer only', () => {
  for (const url of ['http://127.0.0.1:9/a', 'https://localhost/a']) assert.equal(normalizeOffersFeedUrl(url), url);
  for (const url of ['http://example.com/', 'http://127.0.0.1.example.com/', 'http://user:pw@localhost/', 'file:///etc/passwd', 'http://192.168.1.2/', 'http://localhost@example.com/', 'x']) {
    assert.equal(normalizeOffersFeedUrl(url), '', url);
  }
  const current = { offers: { feedUrl: 'http://localhost/a' } };
  assert.equal(applyUsageSettingsPatch(current, { offers: { feedUrl: 'http://example.com' } }).offers.feedUrl, 'http://localhost/a');
  assert.equal(applyUsageSettingsPatch(current, { offers: { feedUrl: '' } }).offers.feedUrl, '');
  assert.equal(applyUsageSettingsPatch(current, { alerts: {} }).offers.feedUrl, 'http://localhost/a');
});

test('feed: import, status kept, refusals', async (t) => {
  const dataDir = newDir();
  let respond = (res) => res.end('[]');
  let foreignHits = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/elsewhere') { foreignHits += 1; res.end('[]'); return; }
    respond(res);
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', () => resolve()); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const feedUrl = `http://127.0.0.1:${/** @type {any} */ (server.address()).port}/offers.json`;
  const poll = (now = NOW, timeoutMs = 2000) => pollOffersFeed({ dataDir, now, feedUrl, timeoutMs });
  const send = (value) => { respond = (res) => res.end(JSON.stringify(value)); };

  send({ events: [{ id: 'a', ...offer(100, { name: '<b>Reset</b>' }), status: 'used' }, { id: 'bad', name: 'x' }, { id: 'old', ...offer(-5) }] });
  assert.equal((await poll()).error, 'feed_item_invalid');
  let rows = listLimitOffers({ dataDir, now: NOW }).offers;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'active', 'the feed cannot set a status');
  assert.equal(rows[0].name, '<b>Reset</b>', 'plain text, escaped by the UI');

  setLimitOfferStatus({ dataDir, now: NOW, id: rows[0].id, status: 'used' });
  send([{ id: 'a', ...offer(120) }]);
  assert.equal((await poll()).ok, true);
  rows = listLimitOffers({ dataDir, now: NOW }).offers;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'used');
  assert.equal(rows[0].endsAt, iso(NOW + 120 * HOUR));

  respond = (res) => { res.writeHead(302, { location: '/elsewhere' }); res.end(); };
  assert.equal((await poll()).error, 'feed_redirect');
  assert.equal(foreignHits, 0);
  respond = (res) => { res.write('['); res.end(' '.repeat(OFFERS_FEED_MAX_BYTES + 10)); };
  assert.equal((await poll()).error, 'feed_too_large');
  respond = (res) => res.end('not json');
  assert.equal((await poll()).error, 'feed_invalid');
  respond = (res) => { res.statusCode = 500; res.end('[]'); };
  assert.equal((await poll()).error, 'feed_http_error');
  respond = () => {};
  assert.equal((await poll(NOW, 50)).error, 'feed_timeout');
  assert.equal((await pollOffersFeed({ dataDir, now: NOW, feedUrl: 'http://example.com/' })).error, 'feed_url_invalid');
  assert.equal(listLimitOffers({ dataDir, now: NOW }).offers.length, 1);

  // An offer entered by hand is linked, not doubled, and outlives the feed.
  addLimitOffer({ dataDir, now: NOW, source: 'manual', offer: offer(90, { name: 'By hand' }) });
  send([{ id: 'hand', ...offer(90, { name: 'By hand' }) }, { id: 'gone', ...offer(80, { name: 'Withdrawn' }) }]);
  assert.equal((await poll()).ok, true);
  const names = () => listLimitOffers({ dataDir, now: NOW }).offers.map((row) => `${row.name}:${row.status}`).sort();
  assert.equal(names().filter((name) => name.startsWith('By hand')).length, 1);
  assert.ok(names().includes('Withdrawn:active'));
  // A failed or partly invalid answer removes nothing; a complete one does.
  for (const answer of [[{ id: 'bad', name: 'x' }], [null], [7, ['x']], [null, { id: 'hand', ...offer(90, { name: 'By hand' }) }]]) {
    send(answer);
    assert.equal((await poll()).error, 'feed_item_invalid', JSON.stringify(answer));
    assert.ok(names().includes('Withdrawn:active'), JSON.stringify(answer));
  }
  // The other order: imported first, then added by hand.
  send([{ id: 'both', ...offer(70, { name: 'Both' }) }, { id: 'gone', ...offer(80, { name: 'Withdrawn' }) }]);
  assert.equal((await poll()).ok, true);
  assert.equal(addLimitOffer({ dataDir, now: NOW, source: 'manual', offer: offer(70, { name: 'Both' }) }).ok, true);
  send([]);
  assert.equal((await poll()).changed, 1);
  assert.ok(!names().includes('Withdrawn:active'));
  assert.ok(names().includes('By hand:active'));
  assert.ok(names().includes('Both:active'));
  assert.equal(names().length, 3, 'the offer marked as used stays');

  // Switching the feed off clears its last error.
  respond = (res) => { res.statusCode = 500; res.end(); };
  await poll();
  assert.equal(listLimitOffers({ dataDir, now: NOW }).feed?.error, 'feed_http_error');
  await pollOffersFeed({ dataDir, now: NOW, feedUrl: '' });
  assert.equal(listLimitOffers({ dataDir, now: NOW }).feed, null);
});

test('routes: owner only; adding notifies; a bad feed address is refused', async () => {
  const dataDir = newDir();
  const routes = new Map();
  let store = {};
  let dispatched = 0;
  registerUsageRoutes(/** @type {any} */ ({ get: (r, h) => routes.set(`GET ${r}`, h), post: (r, h) => routes.set(`POST ${r}`, h) }), {
    dataDir, loadSettings: () => store, saveSettings: (next) => { store = next; }, dispatchOfferReminders: async () => { dispatched += 1; },
  });
  const call = async (name, req) => {
    const res = { code: 200, body: null, status(code) { res.code = code; return res; }, json(body) { res.body = body; return res; } };
    await routes.get(name)({ body: {}, query: {}, ...req }, res);
    return res;
  };
  for (const name of ['GET /api/usage/limit-offers', 'POST /api/usage/limit-offers', 'POST /api/usage/limit-offers/status']) {
    assert.equal((await call(name, { mcpIntegration: true })).code, 403);
    assert.equal((await call(name, { widgetAccess: true })).code, 403);
  }
  const body = { name: 'Reset', provider: 'Claude', endsAt: iso(Date.now() + 90 * HOUR) };
  const created = await call('POST /api/usage/limit-offers', { body });
  assert.equal(created.body.created, true);
  assert.equal(created.body.offer.source, 'manual');
  await call('POST /api/usage/limit-offers', { body });
  assert.equal(dispatched, 1);
  assert.equal((await call('POST /api/usage/limit-offers', { body: {} })).code, 400);
  assert.equal((await call('POST /api/usage/limit-offers/status', { body: { id: 'x', status: 'used' } })).code, 404);
  assert.equal((await call('POST /api/usage/limit-offers/status', { body: { id: created.body.offer.id, status: 'used' } })).body.offer.status, 'used');
  const list = await call('GET /api/usage/limit-offers', {});
  assert.equal(list.body.offers.length, 1);
  assert.deepEqual(list.body.unusedWeeks, []);
  const refused = await call('POST /api/usage/settings', { body: { offers: { feedUrl: 'http://example.com' } } });
  assert.equal(refused.code, 400);
  assert.equal(refused.body.error, 'offers_feed_url_invalid');
  assert.deepEqual(store, {});
});
