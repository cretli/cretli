/**
 * Provider cost readers (Admin API) that keep wallet balances current between
 * manual readings.
 *
 * Anthropic (`GET /v1/organizations/cost_report`) and OpenAI
 * (`GET /v1/organization/costs`) report organization COST per day, not the
 * credit balance. A wallet linked to a provider therefore gets a projected
 * balance: its latest balance reading minus the cost reported since it. Both
 * APIs only report whole UTC days, so the day of the reading is split by time:
 * the share of that day's cost after the reading is assumed proportional to the
 * time left in the day (or elapsed so far, for today). Such a result is marked
 * `approximate`; later whole days count in full. Admin keys are read per call from the
 * environment (`ANTHROPIC_ADMIN_KEY`, `OPENAI_ADMIN_KEY`) or settings
 * (`anthropicAdminApiKey`, `openaiAdminApiKey`); they are never returned,
 * logged or put into error text.
 */

import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from '../persist/atomic-write.js';
import { loadSettings } from '../persist/settings.js';
import { resolveDataPath } from '../runtime-paths.js';

export const COST_PROVIDERS = Object.freeze(['anthropic', 'openai']);
export type CostProvider = 'anthropic' | 'openai';

const PAGE_LIMIT = 31;
const MAX_PAGES = 12;
const TIMEOUT_MS = 15_000;
/** Refresh cadence of the maintenance loop; cost reports update a few times a day. */
export const PROVIDER_COST_REFRESH_MS = 60 * 60 * 1000;

const ENV_KEYS: Record<CostProvider, string> = { anthropic: 'ANTHROPIC_ADMIN_KEY', openai: 'OPENAI_ADMIN_KEY' };
const SETTING_KEYS: Record<CostProvider, string> = { anthropic: 'anthropicAdminApiKey', openai: 'openaiAdminApiKey' };

export function getAdminKey(provider: CostProvider, settings: Record<string, unknown> = loadSettings() as Record<string, unknown>): string {
  const fromEnv = String(process.env[ENV_KEYS[provider]] || '').trim();
  if (fromEnv) return fromEnv;
  const stored = settings[SETTING_KEYS[provider]];
  return typeof stored === 'string' ? stored.trim() : '';
}

/**
 * Expiry day (YYYY-MM-DD) the user entered for each stored admin key
 * (`billingCostKeyExpiry`). Providers do not return it through the API.
 */
export function getKeyExpiry(settings: Record<string, unknown> = loadSettings() as Record<string, unknown>): Partial<Record<CostProvider, string>> {
  const raw = settings.billingCostKeyExpiry;
  if (!raw || typeof raw !== 'object') return {};
  return Object.fromEntries(Object.entries(raw as Record<string, unknown>)
    .filter(([p, day]) => COST_PROVIDERS.includes(p) && typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day))) as Partial<Record<CostProvider, string>>;
}

/** Client-safe key metadata. */
export function getAdminKeyMeta(settings: Record<string, unknown> = loadSettings() as Record<string, unknown>) {
  const expiry = getKeyExpiry(settings);
  return Object.fromEntries(COST_PROVIDERS.map((p) => [p, {
    configured: !!getAdminKey(p as CostProvider, settings),
    fromEnv: !!String(process.env[ENV_KEYS[p as CostProvider]] || '').trim(),
    expiresAt: expiry[p as CostProvider] || null,
  }]));
}

/** Days before an admin key's expiry at which a warning fires (largest first). */
export const ADMIN_KEY_EXPIRY_STAGES_DAYS = Object.freeze([14, 3, 0]);

/**
 * Admin keys whose entered expiry is near (pure; `sent` holds delivered keys).
 * A key that is no longer configured is skipped.
 */
export function selectAdminKeyExpiryAlerts({ settings, today, sent = {} }: { settings: Record<string, unknown>; today: string; sent?: Record<string, string> }) {
  const out: Array<{ key: string; provider: CostProvider; expiresAt: string; daysLeft: number; stageDays: number }> = [];
  for (const [provider, expiresAt] of Object.entries(getKeyExpiry(settings)) as Array<[CostProvider, string]>) {
    if (!getAdminKey(provider, settings)) continue;
    const daysLeft = Math.round((Date.parse(`${expiresAt}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
    const stage = [...ADMIN_KEY_EXPIRY_STAGES_DAYS].reverse().find((days) => daysLeft <= days);
    if (stage === undefined) continue;
    const key = `${provider}:${expiresAt}:${stage}d`;
    if (sent[key]) continue;
    out.push({ key, provider, expiresAt, daysLeft, stageDays: stage });
  }
  return out;
}

/** Wallet → provider links (`billingCostLinks: { [ledgerAccountId]: provider }`). */
export function getCostLinks(settings: Record<string, unknown> = loadSettings() as Record<string, unknown>): Record<string, CostProvider> {
  const raw = settings.billingCostLinks;
  if (!raw || typeof raw !== 'object') return {};
  return Object.fromEntries(Object.entries(raw as Record<string, unknown>)
    .filter(([id, p]) => id && COST_PROVIDERS.includes(String(p))) as Array<[string, CostProvider]>);
}

export function settingKeyFor(provider: CostProvider): string {
  return SETTING_KEYS[provider];
}

type FetchFn = (url: string, init: { headers: Record<string, string>; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json: () => Promise<any> }>;

async function getJson(fetchFn: FetchFn, url: string, headers: Record<string, string>) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetchFn(url, { headers, signal: controller.signal });
    if (!res.ok) {
      const err = new Error(`cost report HTTP ${res.status}`);
      (err as any).status = res.status;
      throw err;
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

const DAY_MS = 86_400_000;

/** Start of a cost bucket in ms, or null when the provider did not send one. */
function bucketStartMs(provider: CostProvider, bucket: any): number | null {
  const raw = provider === 'anthropic' ? Date.parse(String(bucket?.starting_at || '')) : Number(bucket?.start_time) * 1000;
  return Number.isFinite(raw) && raw > 0 ? raw : null;
}

/**
 * Cost in USD after `since` until `now`. The bucket of the reading's own UTC day
 * is pro-rated by the time after the reading (`approximate: true`); a bucket
 * without a start time counts in full. Anthropic `amount` is a decimal string in
 * the lowest currency unit (cents); OpenAI reports dollars.
 */
export async function fetchProviderCost(provider: CostProvider, { since, adminKey, fetchFn = fetch as unknown as FetchFn, now = Date.now() }: { since: Date; adminKey: string; fetchFn?: FetchFn; now?: number }): Promise<{ spentUsd: number; approximate: boolean }> {
  const day = new Date(Date.UTC(since.getUTCFullYear(), since.getUTCMonth(), since.getUTCDate()));
  const dayStart = day.getTime();
  // Share of the reading day that lies after the reading (today: of the time elapsed so far).
  const dayEnd = Math.min(dayStart + DAY_MS, Math.max(now, since.getTime()));
  const afterShare = dayEnd > dayStart ? Math.max(0, Math.min(1, (dayEnd - since.getTime()) / (dayEnd - dayStart))) : 0;
  let total = 0;
  let approximate = false;
  let page: string | null = null;
  for (let i = 0; i < MAX_PAGES; i += 1) {
    let json: any;
    if (provider === 'anthropic') {
      const params = new URLSearchParams({ starting_at: day.toISOString(), bucket_width: '1d', limit: String(PAGE_LIMIT) });
      if (page) params.set('page', page);
      json = await getJson(fetchFn, `https://api.anthropic.com/v1/organizations/cost_report?${params}`, {
        'x-api-key': adminKey, 'anthropic-version': '2023-06-01',
      });
    } else {
      const params = new URLSearchParams({ start_time: String(Math.floor(dayStart / 1000)), bucket_width: '1d', limit: String(PAGE_LIMIT) });
      if (page) params.set('page', page);
      json = await getJson(fetchFn, `https://api.openai.com/v1/organization/costs?${params}`, {
        Authorization: `Bearer ${adminKey}`,
      });
    }
    for (const bucket of json?.data || []) {
      let bucketTotal = 0;
      for (const row of bucket?.results || []) {
        if (provider === 'anthropic') {
          if (String(row?.currency || 'USD').toUpperCase() !== 'USD') continue;
          const cents = Number(row?.amount);
          if (Number.isFinite(cents)) bucketTotal += cents / 100;
        } else {
          if (String(row?.amount?.currency || 'usd').toLowerCase() !== 'usd') continue;
          const value = Number(row?.amount?.value);
          if (Number.isFinite(value)) bucketTotal += value;
        }
      }
      const start = bucketStartMs(provider, bucket);
      if (start !== null && start < dayStart) continue;
      if (start === dayStart && afterShare < 1) {
        if (bucketTotal > 0) approximate = true;
        bucketTotal *= afterShare;
      }
      total += bucketTotal;
    }
    if (!json?.has_more || !json?.next_page) break;
    page = String(json.next_page);
  }
  return { spentUsd: Math.round(total * 100) / 100, approximate };
}

/** Total cost in USD after `since` (see `fetchProviderCost`). */
export async function fetchProviderCostUsd(provider: CostProvider, options: { since: Date; adminKey: string; fetchFn?: FetchFn; now?: number }): Promise<number> {
  return (await fetchProviderCost(provider, options)).spentUsd;
}

export interface ProviderCostEntry {
  provider: CostProvider;
  since: string;
  spentUsd: number | null;
  /** The reading day's cost was pro-rated by time (daily buckets only). */
  approximate?: boolean;
  fetchedAt: string;
  error: string | null;
}

export function resolveProviderCostsPath(dataDir?: unknown): string {
  const root = String(dataDir || '').trim() || resolveDataPath();
  return path.join(root, 'usage', 'provider-costs.json');
}

export function readProviderCosts(dataDir?: unknown): Record<string, ProviderCostEntry> {
  try {
    const parsed = JSON.parse(fs.readFileSync(resolveProviderCostsPath(dataDir), 'utf8'));
    return parsed?.accounts && typeof parsed.accounts === 'object' ? parsed.accounts : {};
  } catch {
    return {};
  }
}

/**
 * Refresh the cost of every linked wallet since its latest balance reading and
 * store it. `readingAt` maps account id → ISO time of that reading.
 */
export async function refreshProviderCosts({ dataDir, readingAt, settings, fetchFn, now = Date.now() }: {
  dataDir?: string;
  readingAt: Record<string, string | null>;
  settings?: Record<string, unknown>;
  fetchFn?: FetchFn;
  now?: number;
}): Promise<Record<string, ProviderCostEntry>> {
  const cfg = settings || (loadSettings() as Record<string, unknown>);
  const links = getCostLinks(cfg);
  const out: Record<string, ProviderCostEntry> = {};
  for (const [accountId, provider] of Object.entries(links)) {
    const adminKey = getAdminKey(provider, cfg);
    const sinceIso = readingAt[accountId];
    const fetchedAt = new Date(now).toISOString();
    if (!adminKey || !sinceIso) {
      out[accountId] = { provider, since: sinceIso || '', spentUsd: null, fetchedAt, error: adminKey ? 'no_reading' : 'no_admin_key' };
      continue;
    }
    try {
      const { spentUsd, approximate } = await fetchProviderCost(provider, { since: new Date(sinceIso), adminKey, fetchFn, now });
      out[accountId] = { provider, since: sinceIso, spentUsd, approximate, fetchedAt, error: null };
    } catch (error) {
      const status = Number((error as any)?.status) || 0;
      out[accountId] = { provider, since: sinceIso, spentUsd: null, fetchedAt, error: status ? `http_${status}` : 'network' };
    }
  }
  const file = resolveProviderCostsPath(dataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeJsonAtomic(file, { version: 1, accounts: out });
  return out;
}

const KEY_EXPIRY_STATE = 'admin-key-expiry-alert-state.json';
const PROVIDER_NAMES: Record<CostProvider, string> = { anthropic: 'Anthropic', openai: 'OpenAI' };

/**
 * Warn once per key, expiry day and stage (14 / 3 / 0 days) before an admin key
 * the user dated runs out; after that the cost read fails with an HTTP error.
 */
export async function dispatchAdminKeyExpiryAlerts(input: Partial<{
  dataDir: string;
  now: number;
  settings: Record<string, unknown>;
  publish: (notification: Record<string, unknown>) => Promise<unknown> | unknown;
  push: (payload: Record<string, unknown>) => Promise<unknown> | unknown;
}> = {}): Promise<{ notified: string[] }> {
  const asOf = new Date(input.now ?? Date.now()).toISOString();
  const root = String(input.dataDir || '').trim() || resolveDataPath();
  const file = path.join(root, 'usage', KEY_EXPIRY_STATE);
  let sent: Record<string, string> = {};
  try { sent = JSON.parse(fs.readFileSync(file, 'utf8'))?.sent || {}; } catch { sent = {}; }
  const due = selectAdminKeyExpiryAlerts({ settings: input.settings || (loadSettings() as Record<string, unknown>), today: asOf.slice(0, 10), sent });
  if (!due.length) return { notified: [] };
  const publish = input.publish || (async (notification: Record<string, unknown>) => {
    const { publishNotification } = await import('../notifications/notification-store.ts');
    return publishNotification(notification, input.dataDir ? { storePath: path.join(input.dataDir, 'notification-center.json') } : {});
  });
  const push = input.push || (async (payload: Record<string, unknown>) => {
    const { broadcastPush } = await import('../push.js');
    return broadcastPush(payload);
  });
  const actionUrl = '/?panel=settings&tab=usage';
  const notified: string[] = [];
  for (const alert of due) {
    const name = PROVIDER_NAMES[alert.provider];
    const when = alert.daysLeft < 0 ? `expired on ${alert.expiresAt}` : alert.daysLeft === 0 ? 'expires today' : `expires in ${alert.daysLeft} days (${alert.expiresAt})`;
    const title = `${name} Admin API key ${alert.daysLeft < 0 ? 'expired' : 'expires soon'}`;
    const body = `The ${name} Admin API key used for automatic API costs ${when}. Create a new key and save it in Billing → Admin API costs, or the projected balance stops updating.`;
    try {
      await publish({ category: 'system', severity: 'warning', title, body, actionUrl, fingerprint: `admin-key-expiry:${alert.key}` });
    } catch {
      continue;
    }
    try {
      await push({ title: `Cretli — ${title}`, body, tag: `admin-key-expiry-${alert.key}`, data: { type: 'balance-alert', url: actionUrl } });
    } catch { /* push is best effort */ }
    sent[alert.key] = asOf;
    notified.push(alert.key);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeJsonAtomic(file, { version: 1, sent });
  return { notified };
}
