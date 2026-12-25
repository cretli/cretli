/**
 * Offers with a deadline (a one-time limit reset, a promotion): storage,
 * reminders and the optional JSON feed on this computer.
 *
 * Providers do not report such offers through their SDKs, so nothing here
 * guesses that an account has one. All text comes from outside and is plain
 * text; only a person marks an offer as used or skipped.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { writeJsonAtomic } from '../persist/atomic-write.js';
import { resolveDataPath } from '../runtime-paths.js';
import { msgLang } from '../messages.js';
import { resolveCommunicationLanguage } from '../communication-language.js';
import { normalizeOffersFeedUrl } from './usage-settings.ts';
import { dateInstant } from './limit-reminder-text.ts';

const HOUR_MS = 60 * 60 * 1000;
/** Hours before the end at which a reminder is due. */
export const OFFER_REMINDER_HOURS = Object.freeze([48, 6]);
export const OFFER_MAX_ACTIVE = 200;
const OFFER_KEEP_CLOSED_MS = 90 * 24 * HOUR_MS;
export const OFFERS_FEED_MAX_BYTES = 256 * 1024;
export const OFFERS_FEED_MAX_ITEMS = 100;
export const OFFERS_FEED_TIMEOUT_MS = 5000;
const ACTION_URL = '/?panel=settings&tab=usage';

export type OfferStatus = 'active' | 'used' | 'skipped' | 'expired';
export interface LimitOffer {
  id: string;
  name: string;
  provider: string;
  account: string;
  startsAt: string;
  endsAt: string;
  url: string;
  status: OfferStatus;
  source: 'manual' | 'agent' | 'feed';
  feedId: string;
  createdAt: string;
  updatedAt: string;
  /** Reminder stages already sent: `added`, `48h`, `6h`. */
  notified: string[];
}
interface OffersFeedState { at: string; error: string }
interface OffersDocument { version: number; offers: LimitOffer[]; feed: OffersFeedState | null }
type OfferFields = Pick<LimitOffer, 'name' | 'provider' | 'account' | 'startsAt' | 'endsAt' | 'url'>;
export type OfferResult = { ok: true; offer: LimitOffer; created: boolean } | { ok: false; error: string };

function storePath(dataDir?: unknown): string {
  return path.join(String(dataDir || '').trim() || resolveDataPath(), 'usage', 'limit-offers.json');
}

function readDocument(dataDir?: unknown): OffersDocument {
  let raw: string;
  try {
    raw = fs.readFileSync(storePath(dataDir), 'utf8');
  } catch (error) {
    // Only a missing file is an empty list; any other failure must not lead to an overwrite.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, offers: [], feed: null };
    throw error;
  }
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed?.offers)) throw new Error('limit-offers.json is damaged');
  return { version: 1, offers: parsed.offers, feed: parsed.feed || null };
}

function writeDocument(dataDir: unknown, doc: OffersDocument): void {
  fs.mkdirSync(path.dirname(storePath(dataDir)), { recursive: true });
  writeJsonAtomic(storePath(dataDir), doc);
}

/** One line of plain text without control or direction-override characters. */
function plainText(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  // eslint-disable-next-line no-control-regex -- control characters are what is being removed
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** Instants need an explicit zone: a bare local time means another moment on every machine. */
function parseInstant(value: unknown): number {
  const raw = typeof value === 'string' ? value.trim() : '';
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i.test(raw) ? Date.parse(raw) : NaN;
}

function parseLink(value: unknown): string | null {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return '';
  if (raw.length > 500) return null;
  try {
    const url = new URL(raw);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

function parseFields(input: Record<string, unknown>): { fields: OfferFields } | { error: string } {
  const name = plainText(input.name, 120);
  const provider = plainText(input.provider, 60);
  if (!name) return { error: 'offer_name_required' };
  if (!provider) return { error: 'offer_provider_required' };
  const endMs = parseInstant(input.endsAt);
  if (!Number.isFinite(endMs)) return { error: 'offer_end_invalid' };
  const hasStart = input.startsAt != null && input.startsAt !== '';
  const startMs = hasStart ? parseInstant(input.startsAt) : NaN;
  if (hasStart && !Number.isFinite(startMs)) return { error: 'offer_start_invalid' };
  if (hasStart && startMs >= endMs) return { error: 'offer_start_after_end' };
  const url = parseLink(input.url);
  if (url === null) return { error: 'offer_url_invalid' };
  return {
    fields: {
      name, provider, account: plainText(input.account, 100), url,
      startsAt: hasStart ? new Date(startMs).toISOString() : '', endsAt: new Date(endMs).toISOString(),
    },
  };
}

function settle(doc: OffersDocument, now: number): void {
  for (const offer of doc.offers) {
    if (offer.status === 'active' && Date.parse(offer.endsAt) <= now) offer.status = 'expired';
  }
  doc.offers = doc.offers.filter((offer) => offer.status === 'active' || Date.parse(offer.endsAt) > now - OFFER_KEEP_CLOSED_MS);
}

const activeCount = (doc: OffersDocument) => doc.offers.filter((offer) => offer.status === 'active').length;

/** Active offers first (soonest end first), then closed ones, newest first. */
export function listLimitOffers(input: { dataDir?: unknown; now?: number } = {}): { offers: LimitOffer[]; feed: OffersFeedState | null } {
  const doc = readDocument(input.dataDir);
  settle(doc, input.now ?? Date.now());
  const rank = (offer: LimitOffer) => (offer.status === 'active' ? 0 : 1);
  doc.offers.sort((a, b) => rank(a) - rank(b)
    || (rank(a) ? b.endsAt.localeCompare(a.endsAt) : a.endsAt.localeCompare(b.endsAt)));
  return { offers: doc.offers, feed: doc.feed };
}

/** Two rows with the same identity are the same offer. */
const identity = (row: OfferFields) => JSON.stringify([row.name, row.provider, row.account, row.endsAt].map((part) => part.toLowerCase()));

/** Add an offer; the same offer added twice stays one row with its current status. */
export function addLimitOffer(input: { dataDir?: unknown; now?: number; source: 'manual' | 'agent'; offer: Record<string, unknown> }): OfferResult {
  const now = input.now ?? Date.now();
  const parsed = parseFields(input.offer || {});
  if ('error' in parsed) return { ok: false, error: parsed.error };
  if (Date.parse(parsed.fields.endsAt) <= now) return { ok: false, error: 'offer_already_ended' };
  const doc = readDocument(input.dataDir);
  settle(doc, now);
  const existing = doc.offers.find((row) => identity(row) === identity(parsed.fields));
  if (existing) {
    // Added on this side too, so the feed may no longer withdraw it.
    if (existing.source === 'feed') {
      existing.source = input.source;
      writeDocument(input.dataDir, doc);
    }
    return { ok: true, offer: existing, created: false };
  }
  if (activeCount(doc) >= OFFER_MAX_ACTIVE) return { ok: false, error: 'offer_limit_reached' };
  const at = new Date(now).toISOString();
  const offer: LimitOffer = {
    id: randomUUID(), ...parsed.fields, status: 'active', source: input.source, feedId: '', createdAt: at, updatedAt: at, notified: [],
  };
  doc.offers.push(offer);
  writeDocument(input.dataDir, doc);
  return { ok: true, offer, created: true };
}

/** A person's decision about an offer. `active` takes a mistaken click back. */
export function setLimitOfferStatus(input: { dataDir?: unknown; now?: number; id: unknown; status: unknown }): OfferResult {
  const now = input.now ?? Date.now();
  const status = String(input.status || '');
  if (!['active', 'used', 'skipped'].includes(status)) return { ok: false, error: 'offer_status_invalid' };
  const doc = readDocument(input.dataDir);
  settle(doc, now);
  const offer = doc.offers.find((row) => row.id === String(input.id || ''));
  if (!offer) return { ok: false, error: 'offer_not_found' };
  if (status === 'active' && Date.parse(offer.endsAt) <= now) return { ok: false, error: 'offer_already_ended' };
  offer.status = status as OfferStatus;
  offer.updatedAt = new Date(now).toISOString();
  writeDocument(input.dataDir, doc);
  return { ok: true, offer, created: false };
}

/** The reminder due now with the wider stages it replaces, or null. */
export function dueOfferReminder(offer: LimitOffer, now: number): { stage: string; covers: string[]; hoursLeft: number } | null {
  if (offer.status !== 'active') return null;
  const hoursLeft = (Date.parse(offer.endsAt) - now) / HOUR_MS;
  if (!(hoursLeft > 0)) return null;
  const covers = ['added', ...OFFER_REMINDER_HOURS.filter((hours) => hoursLeft <= hours).map((hours) => `${hours}h`)];
  const stage = covers[covers.length - 1];
  return offer.notified.includes(stage) ? null : { stage, covers, hoursLeft };
}

/** Claude's free reset is a button on claude.ai; the terminal has none. */
export function isClaudeResetOffer(offer: Pick<LimitOffer, 'name' | 'provider'>): boolean {
  return /claude|anthropic/i.test(offer.provider) && /reset/i.test(offer.name);
}

export function offerReminderText(offer: LimitOffer, stage: string, hoursLeft: number, lang: string, timeZone?: string): { title: string; body: string } {
  const hours = Math.floor(hoursLeft);
  const key = stage === 'added' ? 'offerAdded' : hours < 1 ? 'offerEndingSoon' : 'offerEnding';
  const account = offer.account && !offer.account.includes('@') ? `, ${offer.account}` : '';
  const body = [msgLang(lang, `limitReminder.${offer.startsAt ? 'offerWindow' : 'offerUntil'}`, {
    start: offer.startsAt ? dateInstant(Date.parse(offer.startsAt), lang, timeZone) : '',
    end: dateInstant(Date.parse(offer.endsAt), lang, timeZone), provider: `${offer.provider}${account}`,
  })];
  if (isClaudeResetOffer(offer)) body.push(msgLang(lang, 'limitReminder.claudeReset'));
  return { title: msgLang(lang, `limitReminder.${key}`, { hours, name: offer.name }), body: body.join(' ') };
}

type ReminderInput = Partial<{
  dataDir: unknown;
  now: number;
  lang: string;
  timeZone: string;
  publish: (notification: Record<string, unknown>) => Promise<unknown> | unknown;
  push: (payload: Record<string, unknown>) => Promise<unknown> | unknown;
}>;
/** One delivery at a time per store: adding an offer and the periodic tick may meet. */
const reminderQueue = new Map<string, Promise<unknown>>();

export function dispatchOfferReminders(input: ReminderInput = {}): Promise<{ notified: string[] }> {
  const key = storePath(input.dataDir);
  const run = (reminderQueue.get(key) || Promise.resolve()).catch(() => {}).then(() => deliverReminders(input));
  reminderQueue.set(key, run);
  void run.catch(() => {}).finally(() => { if (reminderQueue.get(key) === run) reminderQueue.delete(key); });
  return run;
}

async function deliverReminders(input: ReminderInput): Promise<{ notified: string[] }> {
  const now = input.now ?? Date.now();
  const dataDir = String(input.dataDir || '').trim();
  const lang = input.lang || resolveCommunicationLanguage();
  const publish = input.publish || (async (notification: Record<string, unknown>) => {
    const { publishNotification } = await import('../notifications/notification-store.ts');
    return publishNotification(notification, dataDir ? { storePath: path.join(dataDir, 'notification-center.json') } : {});
  });
  const push = input.push || (async (payload: Record<string, unknown>) => {
    const { broadcastPush } = await import('../push.js');
    return broadcastPush(payload);
  });
  const notified: string[] = [];
  for (const { id } of readDocument(input.dataDir).offers) {
    // Re-read per offer: a person may have closed it while the previous one was being sent.
    const offer = readDocument(input.dataDir).offers.find((row) => row.id === id);
    const due = offer && dueOfferReminder(offer, now);
    if (!offer || !due) continue;
    const { title, body } = offerReminderText(offer, due.stage, due.hoursLeft, lang, input.timeZone);
    // The end is part of the identity: a prolonged offer is reminded about again.
    const fingerprint = `limit-offer:${id}:${offer.endsAt}:${due.stage}`;
    try {
      await publish({ category: 'system', severity: 'warning', title, body, actionUrl: ACTION_URL, fingerprint });
    } catch (error) {
      console.warn('[limit-offers] notification failed:', (error as Error)?.message || error);
      continue;
    }
    try {
      await push({ title: `Cretli — ${title}`, body, tag: `limit-offer-${id}`, data: { type: 'usage-alert', kind: 'limit-offer', url: ACTION_URL } });
    } catch { /* push is best effort; the in-app notification is the record */ }
    const doc = readDocument(input.dataDir);
    const current = doc.offers.find((row) => row.id === id);
    if (current && current.endsAt === offer.endsAt) {
      current.notified = [...new Set([...current.notified, ...due.covers])];
      writeDocument(input.dataDir, doc);
    }
    notified.push(`${id}:${due.stage}`);
  }
  return { notified };
}

/** Read a response body up to the limit; the rest is never buffered. */
async function readLimitedText(response: Response): Promise<string> {
  if (Number(response.headers.get('content-length')) > OFFERS_FEED_MAX_BYTES) throw new Error('feed_too_large');
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > OFFERS_FEED_MAX_BYTES) throw new Error('feed_too_large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function fetchFeed(feedUrl: string, timeoutMs: number): Promise<unknown[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(feedUrl, { redirect: 'manual', signal: controller.signal, headers: { accept: 'application/json' } });
    if (response.status >= 300 && response.status < 400) throw new Error('feed_redirect');
    if (response.status !== 200) throw new Error('feed_http_error');
    const text = await readLimitedText(response);
    let parsed: any;
    try { parsed = JSON.parse(text); } catch { throw new Error('feed_invalid'); }
    const events = Array.isArray(parsed) ? parsed : parsed?.events;
    if (!Array.isArray(events)) throw new Error('feed_invalid');
    if (events.length > OFFERS_FEED_MAX_ITEMS) throw new Error('feed_too_many_items');
    return events;
  } catch (error) {
    if (controller.signal.aborted) throw new Error('feed_timeout');
    const message = (error as Error)?.message || '';
    throw new Error(message.startsWith('feed_') ? message : 'feed_unreachable');
  } finally {
    clearTimeout(timer);
    // Drops the connection of a refused (redirect, oversized) answer.
    controller.abort();
  }
}

/**
 * Merge the feed into the store. The feed owns names, dates and links of its
 * offers, never their status: an offer closed by a person stays closed. An
 * active offer the feed no longer lists was withdrawn and is removed.
 */
export async function pollOffersFeed(input: { dataDir?: unknown; now?: number; feedUrl?: unknown; timeoutMs?: number } = {}): Promise<{ ok: boolean; error: string; changed: number }> {
  const feedUrl = normalizeOffersFeedUrl(input.feedUrl);
  if (!feedUrl) {
    if (input.feedUrl) return { ok: false, error: 'feed_url_invalid', changed: 0 };
    // The last error belongs to a feed that is switched off now.
    const doc = readDocument(input.dataDir);
    if (doc.feed) writeDocument(input.dataDir, { ...doc, feed: null });
    return { ok: true, error: '', changed: 0 };
  }
  let events: unknown[] = [];
  let error = '';
  try {
    events = await fetchFeed(feedUrl, input.timeoutMs ?? OFFERS_FEED_TIMEOUT_MS);
  } catch (cause) {
    error = (cause as Error).message;
  }
  // Read after the request, so a change made meanwhile is kept.
  const now = input.now ?? Date.now();
  const at = new Date(now).toISOString();
  const doc = readDocument(input.dataDir);
  settle(doc, now);
  let changed = 0;
  const listed = new Set<string>();
  for (const item of events) {
    // Every malformed entry counts as an error: it must also block the removal below.
    const event = (item && typeof item === 'object' && !Array.isArray(item) ? item : {}) as Record<string, unknown>;
    const externalId = plainText(event.id, 200);
    const parsed = parseFields(event);
    if (!externalId || 'error' in parsed) {
      error = 'feed_item_invalid';
      continue;
    }
    const feedId = createHash('sha256').update(externalId).digest('hex').slice(0, 32);
    listed.add(feedId);
    let existing = doc.offers.find((row) => row.feedId === feedId);
    if (!existing) {
      // The same offer entered by hand earlier: link it instead of reminding twice.
      existing = doc.offers.find((row) => !row.feedId && identity(row) === identity(parsed.fields));
      if (existing) existing.feedId = feedId;
    }
    const ended = Date.parse(parsed.fields.endsAt) <= now;
    if (!existing) {
      if (ended) continue;
      if (activeCount(doc) >= OFFER_MAX_ACTIVE) { error = 'offer_limit_reached'; break; }
      doc.offers.push({ id: randomUUID(), ...parsed.fields, status: 'active', source: 'feed', feedId, createdAt: at, updatedAt: at, notified: [] });
      changed += 1;
      continue;
    }
    const keys = Object.keys(parsed.fields) as (keyof OfferFields)[];
    if (keys.every((key) => existing[key] === parsed.fields[key])) continue;
    if (existing.endsAt !== parsed.fields.endsAt) existing.notified = existing.notified.filter((stage) => stage === 'added');
    Object.assign(existing, parsed.fields, { updatedAt: at });
    if (ended && existing.status === 'active') existing.status = 'expired';
    if (!ended && existing.status === 'expired') existing.status = 'active';
    changed += 1;
  }
  // Only a complete, valid answer can prove that an offer is gone.
  if (!error) {
    const kept = doc.offers.filter((row) => row.source !== 'feed' || row.status !== 'active' || listed.has(row.feedId));
    changed += doc.offers.length - kept.length;
    doc.offers = kept;
  }
  doc.feed = { at, error };
  writeDocument(input.dataDir, doc);
  return { ok: !error, error, changed };
}
