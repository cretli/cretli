import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import { combineLearning, learningSnapshot } from '../../../lib/quick-reply-learning.js';

export const prefix = 'cretli-quick-reply-v1:';
const deviceKey = 'cretli-reply-device';
const syncKey = 'cretli-reply-sync';
const learningKey = 'cretli-local-reply-learning';
let peers = new Map();
let timer;
let started = false;
let generation = 0;
let queue = Promise.resolve();
let notify = (_state, _changed) => {};
const aliases = new Map();

// Workspace identifiers can be absolute paths. Use a stable opaque lookup key
// even on LAN origins without Web Crypto digest support.
function scopeKey(scope) {
  if (aliases.has(scope)) return aliases.get(scope);
  let hash = 14695981039346656037n;
  for (const byte of new TextEncoder().encode(scope)) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 1099511628211n);
  }
  const key = hash.toString(16).padStart(16, '0');
  aliases.set(scope, key);
  return key;
}

export function registerLearningScopes(ids) {
  for (const id of ids) scopeKey(id);
}

export function syncEnabled() {
  try { return localStorage.getItem(syncKey) !== 'off' && localStorage.getItem(learningKey) !== 'off'; }
  catch { return false; }
}

export function sharedKeys(localKeys) {
  if (!syncEnabled()) return [];
  for (const key of localKeys) scopeKey(key.slice(prefix.length));
  const names = new Map([...aliases].map(([name, key]) => [key, name]));
  return [...peers.keys()].map(key => prefix + (names.get(key) || '@' + key));
}

export function sharedStats(key, own) {
  if (!syncEnabled() || !peers.size) return own;
  const scope = key.slice(prefix.length);
  const others = peers.get(/^@[a-f0-9]{16}$/.test(scope) ? scope.slice(1) : scopeKey(scope));
  return others ? combineLearning([learningSnapshot(own), ...others]) : own;
}

function deviceId() {
  let id = localStorage.getItem(deviceKey);
  if (!id) {
    id = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
    localStorage.setItem(deviceKey, id);
  }
  return id;
}

async function exchange(version) {
  if (version !== generation || !syncEnabled()) return;
  const projects = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key?.startsWith(prefix)) continue;
    const scope = key.slice(prefix.length);
    if (!scope) continue;
    let stats;
    try { stats = learningSnapshot(JSON.parse(localStorage.getItem(key))); }
    catch { continue; }
    projects.push({ scope: scopeKey(scope), stats });
  }
  const response = await cretliApiFetch('/api/settings/quick-reply-learning', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ device: deviceId(), projects }), signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error('Sync unavailable');
  const data = await response.json();
  if (version !== generation || !syncEnabled()) return;
  if (!Array.isArray(data.peers)) throw new Error('Invalid sync response');
  const next = new Map();
  for (const { scope, stats } of data.peers) {
    const key = scope;
    if (!next.has(key)) next.set(key, []);
    next.get(key).push(learningSnapshot(stats));
  }
  const changed = JSON.stringify([...peers]) !== JSON.stringify([...next]);
  peers = next;
  notify('synced', changed);
}

export function scheduleSync(delay = 500) {
  if (!started || !syncEnabled()) return;
  clearTimeout(timer);
  const version = generation;
  timer = setTimeout(() => {
    const run = () => exchange(version);
    queue = queue.then(() => navigator.locks ? navigator.locks.request(syncKey, run) : run())
      .catch(() => { if (version === generation) notify('offline', false); });
  }, delay);
}

export function updateSync(enabled) {
  if (enabled !== undefined) localStorage.setItem(syncKey, enabled ? 'on' : 'off');
  generation++;
  peers.clear();
  notify(syncEnabled() ? 'pending' : 'off', true);
  scheduleSync(0);
}

export function startSync(listener) {
  notify = listener;
  if (started) return;
  started = true;
  window.addEventListener('storage', event => {
    if (!event.key || [syncKey, learningKey].includes(event.key)) updateSync();
  });
  window.addEventListener('online', () => scheduleSync(0));
  window.addEventListener('focus', () => scheduleSync());
  setInterval(() => { if (!document.hidden) scheduleSync(); }, 60000);
  updateSync();
}
