/**
 * Install statistics from the monthly CSV reports Google Play stores in the developer's Cloud Storage bucket.
 *
 * The read-only Google grant lives in its own vault entry, apart from the connection that publishes releases:
 * connecting or disconnecting statistics never touches a release token. Nothing here writes to Google.
 */
import path from 'node:path';
import { fail } from './vault.js';
import { PlayOAuth, installationScope } from './oauth.js';

export const REPORTS_SCOPE = 'https://www.googleapis.com/auth/devstorage.read_only';
const STORAGE = 'https://storage.googleapis.com/storage/v1/b/';
const PREFIX = 'stats/installs/';
const MAX_PAGES = 20, MAX_FILE_BYTES = 8 * 1024 * 1024, MAX_CACHED_FILES = 300, PARALLEL = 6, MONTHS = 4, TOP = 8, WINDOW_DAYS = 90;
const DAY_MS = 86400000;
const PACKAGE = /^[A-Za-z][\w]*(?:\.[A-Za-z][\w]*)+$/;
const BREAKDOWNS = Object.freeze({ versions: ['app_version', 'App Version Code'], countries: ['country', 'Country'], devices: ['device', 'Device'], systems: ['os_version', 'Android OS Version'] });
// Google renamed some columns over the years; the first one present wins.
const COLUMNS = Object.freeze({
  active: ['Active Device Installs', 'Installs on active devices', 'Current Device Installs'],
  installs: ['Daily Device Installs'],
  uninstalls: ['Daily Device Uninstalls'],
  upgrades: ['Daily Device Upgrades'],
});

export const reportsScope = (owner) => owner + '\nplay-reports';

/** Accepts the copied `gs://…/stats/installs/` address or the bare bucket name. */
export function parseReportsBucket(value) {
  const match = /^(?:gs:\/\/)?(pubsite_prod(?:_rev)?_\d{6,30})(?:\/[\w./-]*)?$/.exec(typeof value === 'string' ? value.trim() : '');
  if (!match) throw fail('invalid-reports-bucket');
  return match[1];
}

/** Google writes these files as UTF-16LE with a byte-order mark; UTF-8 is accepted as well. */
export function decodeReport(bytes) {
  const buffer = Buffer.from(bytes);
  const utf16 = buffer[0] === 0xff && buffer[1] === 0xfe;
  return buffer.toString(utf16 ? 'utf16le' : 'utf8').replace(/^\uFEFF/, '');
}

/** @param {string} text @returns {Record<string, string>[]} rows keyed by the header */
export function parseCsv(text) {
  const rows = [];
  let row = [], cell = '', quoted = false;
  const endRow = () => { row.push(cell); cell = ''; if (row.length > 1 || row[0]) rows.push(row); row = []; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) { if (c !== '"') cell += c; else if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false; }
    else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n') endRow();
    else if (c !== '\r') cell += c;
  }
  if (cell || row.length) endRow();
  const header = (rows.shift() || []).map((name) => name.trim());
  return rows.map((values) => Object.fromEntries(header.map((name, i) => [name, (values[i] || '').trim()])));
}

/** A missing or non-numeric cell is `null` (unknown), never 0. */
function metric(row, name) {
  const column = COLUMNS[name].find((candidate) => Object.hasOwn(row, candidate));
  const value = column ? row[column] : '';
  return /^\d+$/.test(value) ? Number(value) : null;
}
const dated = (rows) => rows.filter((row) => /^\d{4}-\d{2}-\d{2}$/.test(row.Date)).sort((a, b) => a.Date.localeCompare(b.Date));
/** Sum of the known values, or `null` when none is known. */
const sum = (values) => { const known = values.filter((v) => v !== null); return known.length ? known.reduce((a, b) => a + b, 0) : null; };
const dayBefore = (date, days) => new Date(Date.parse(date + 'T00:00:00Z') - days * DAY_MS).toISOString().slice(0, 10);

/** The last 90 calendar days up to the newest reported one; a day missing in the report keeps unknown values. */
export function summarizeOverview(rows) {
  const all = dated(rows), last = all.at(-1);
  if (!last) return null;
  const byDate = new Map(all.map((row) => [row.Date, row])), first = all[0].Date, days = [];
  for (let back = WINDOW_DAYS - 1; back >= 0; back--) {
    const date = dayBefore(last.Date, back), row = byDate.get(date) || {};
    if (date >= first) days.push({ date, active: metric(row, 'active'), installs: metric(row, 'installs'), uninstalls: metric(row, 'uninstalls'), upgrades: metric(row, 'upgrades') });
  }
  return { date: last.Date, active: days.findLast((day) => day.active !== null)?.active ?? null, days };
}

/** Active devices per value on the newest day of the file; the tail is folded into `rest`. */
export function summarizeBreakdown(rows, column) {
  const all = dated(rows), date = all.at(-1)?.Date;
  if (!date) return null;
  const values = all.filter((row) => row.Date === date).map((row) => ({ key: row[column] || '', active: metric(row, 'active') })).filter((row) => row.active > 0).sort((a, b) => b.active - a.active || a.key.localeCompare(b.key));
  return { date, items: values.slice(0, TOP), rest: sum(values.slice(TOP).map((row) => row.active)) || 0 };
}

const word = (value) => value.toLowerCase().replace(/[^a-z0-9]/g, '');
const GENERIC_SEGMENTS = new Set(['app', 'apps', 'android', 'com', 'pl', 'org', 'net', 'io', 'dev']);
/**
 * A reported package no project builds any more (the project switched to a new application id) is named after
 * the project folder that one of its segments spells, e.g. `pl.autokoszt.app` → the `AutoKoszt` folder.
 */
function formerName(packageName, projects) {
  const segments = new Set(packageName.split('.').map(word).filter((segment) => segment.length >= 4 && !GENERIC_SEGMENTS.has(segment)));
  const folders = [...new Set([...projects.values()].map((project) => project.folder))].filter((folder) => segments.has(word(folder)));
  return folders.length === 1 ? folders[0] : null;
}

async function mapLimited(items, fn) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(PARALLEL, items.length) }, async () => { while (next < items.length) { const i = next++; results[i] = await fn(items[i]); } }));
  return results;
}

export class PlayStats {
  /**
   * @param {{ vault: import('./vault.js').PlayVault, fetcher?: typeof fetch, oauth?: PlayOAuth, listFolders?: () => string[], packageOf?: (folder: string) => string | null, labelOf?: (folder: string) => string | null }} options
   */
  constructor({ vault, fetcher = fetch, oauth = new PlayOAuth(vault, { fetcher, oauthScope: REPORTS_SCOPE }), listFolders = () => [], packageOf = () => null, labelOf = () => null }) {
    this.vault = vault; this.fetcher = fetcher; this.oauth = oauth; this.listFolders = listFolders; this.packageOf = packageOf; this.labelOf = labelOf;
    /** @type {Map<string, Record<string, string>[]>} parsed files keyed by bucket, name and generation, so a cached copy is never stale */
    this.files = new Map();
  }

  status(owner) {
    const scope = reportsScope(owner), bag = this.vault.read(scope);
    const tokens = this.oauth.resolveTokens(scope, bag);
    // Without an own token resolveTokens falls back to the release connection, which cannot read reports.
    const own = tokens.source === 'own';
    return { clientConfigured: !!this.vault.read(installationScope(owner)).oauth, connected: own && tokens.connected, reconnect: own && !tokens.connected, bucket: bag.bucket || null };
  }

  setBucket(owner, value) {
    const bucket = parseReportsBucket(value), scope = reportsScope(owner), bag = this.vault.read(scope);
    bag.bucket = bucket; this.vault.write(scope, bag);
    return { bucket };
  }
  connect(owner, session) { return { authorizationUrl: this.oauth.start(reportsScope(owner), session) }; }
  /** True when the OAuth state in a callback belongs to a statistics connection. */
  owns(state) { return this.oauth.pending.has(String(state)); }
  async finish(state, code, session, owner) { await this.oauth.callback(state, code, session, owner); return { state: 'connected' }; }
  /** Local only: Google revokes a whole client grant at once, which would also cut the release connection. */
  disconnect(owner) { return this.oauth.disconnect(reportsScope(owner), { revoke: false }); }

  requireReady(owner) {
    const status = this.status(owner);
    if (!status.connected) throw fail(status.reconnect ? 'oauth-config-changed' : 'reports-not-connected', 409);
    if (!status.bucket) throw fail('reports-bucket-required', 409);
    return status.bucket;
  }

  async get(owner, url) {
    const token = await this.oauth.token(reportsScope(owner));
    let response;
    try { response = await this.fetcher(url, { headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(30000), redirect: 'error' }); }
    catch { throw fail('reports-unavailable', 502); }
    if (response.ok) return response;
    let reasons = [];
    try { reasons = ((await response.json()).error?.errors || []).map((item) => item?.reason); } catch { /* the status code decides */ }
    if (reasons.includes('accessNotConfigured')) throw fail('reports-api-disabled', 502);
    if (response.status === 401 || response.status === 403) throw fail('reports-access-denied', 502);
    if (response.status === 404) throw fail('reports-bucket-not-found', 502);
    throw fail('reports-unavailable', 502);
  }

  /** @returns {Promise<Map<string, Map<string, { name: string, generation: string, size: number, month: string }[]>>>} package → dimension → files, newest first */
  async index(owner, bucket, packageName = '') {
    const result = new Map();
    let pageToken = '';
    for (let page = 0; page < MAX_PAGES; page++) {
      const query = new URLSearchParams({ prefix: PREFIX + 'installs_' + (packageName ? packageName + '_' : ''), fields: 'items(name,generation,size),nextPageToken', maxResults: '1000', ...(pageToken ? { pageToken } : {}) });
      const body = await (await this.get(owner, `${STORAGE}${bucket}/o?${query}`)).json();
      for (const item of body.items || []) {
        const match = /^stats\/installs\/installs_(.+)_(\d{6})_([a-z_]+)\.csv$/.exec(item.name || '');
        if (!match || !PACKAGE.test(match[1]) || (packageName && match[1] !== packageName)) continue;
        const dimensions = result.get(match[1]) || new Map(), files = dimensions.get(match[3]) || [];
        files.push({ name: item.name, generation: String(item.generation || ''), size: Number(item.size) || 0, month: match[2] });
        dimensions.set(match[3], files); result.set(match[1], dimensions);
      }
      pageToken = body.nextPageToken || '';
      if (!pageToken) break;
    }
    if (pageToken) throw fail('reports-too-many-files', 502);
    for (const dimensions of result.values()) for (const files of dimensions.values()) files.sort((a, b) => b.month.localeCompare(a.month));
    return result;
  }

  async rows(owner, bucket, file) {
    const key = `${bucket}/${file.name}#${file.generation}`, cached = this.files.get(key);
    if (cached) return cached;
    if (file.size > MAX_FILE_BYTES) throw fail('reports-file-too-large', 502);
    const query = new URLSearchParams({ alt: 'media', ...(file.generation ? { generation: file.generation } : {}) });
    const response = await this.get(owner, `${STORAGE}${bucket}/o/${encodeURIComponent(file.name)}?${query}`);
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength > MAX_FILE_BYTES) throw fail('reports-file-too-large', 502);
    const rows = parseCsv(decodeReport(bytes));
    if (this.files.size >= MAX_CACHED_FILES) this.files.delete(this.files.keys().next().value);
    this.files.set(key, rows);
    return rows;
  }
  async months(owner, bucket, files, count) { return (await mapLimited((files || []).slice(0, count), (file) => this.rows(owner, bucket, file))).flat(); }

  /** Package → launcher name, folder name, known versions and whether Cretli ever sent a release of it. */
  projects(owner) {
    const result = new Map();
    for (const folder of this.listFolders()) {
      let packageName; try { packageName = this.packageOf(folder); } catch { continue; }
      if (!packageName) continue;
      let label = null; try { label = this.labelOf(folder); } catch { /* the folder name stands in */ }
      const project = result.get(packageName) || { name: label || path.basename(folder), folder: path.basename(folder), versions: {}, published: false };
      try {
        const bag = this.vault.read(owner + '\n' + path.resolve(folder));
        for (const release of [...(bag.history || []), ...(bag.release ? [bag.release] : [])]) {
          if (release.packageName !== packageName) continue;
          project.versions[String(release.versionCode)] = String(release.versionName || '');
          project.published = true;
        }
      } catch { /* names are optional */ }
      result.set(packageName, project);
    }
    return result;
  }

  /** Every app with reports, plus the registered projects Google has no report for (`overview: null`). */
  async apps(owner) {
    const bucket = this.requireReady(owner), index = await this.index(owner, bucket), projects = this.projects(owner);
    const names = [...new Set([...index.keys(), ...projects.keys()])];
    const apps = await mapLimited(names, async (packageName) => {
      const overview = summarizeOverview(await this.months(owner, bucket, index.get(packageName)?.get('overview'), MONTHS));
      const { days: _days, ...totals } = overview || {}, project = projects.get(packageName);
      return { packageName, name: project?.name || formerName(packageName, projects) || packageName, overview: overview ? totals : null, ...(project && !overview ? { published: project.published } : {}) };
    });
    return { apps: apps.sort((a, b) => Number(!!b.overview) - Number(!!a.overview) || (b.overview?.active || 0) - (a.overview?.active || 0) || a.name.localeCompare(b.name)) };
  }

  async app(owner, packageName) {
    if (typeof packageName !== 'string' || !PACKAGE.test(packageName)) throw fail('invalid-production-package');
    const bucket = this.requireReady(owner), dimensions = (await this.index(owner, bucket, packageName)).get(packageName);
    const overview = summarizeOverview(await this.months(owner, bucket, dimensions?.get('overview'), MONTHS));
    const entries = await Promise.all(Object.entries(BREAKDOWNS).map(async ([key, [dimension, column]]) => [key, summarizeBreakdown(await this.months(owner, bucket, dimensions?.get(dimension), 1), column)]));
    const breakdowns = Object.fromEntries(entries), versions = this.projects(owner).get(packageName)?.versions || {};
    for (const item of breakdowns.versions?.items || []) if (versions[item.key]) item.name = versions[item.key];
    return { packageName, overview, ...breakdowns };
  }
}
