import fs from 'node:fs';
import { writeJsonCoalesced } from './atomic-write.js';

const fields = ['calls', 'useful', 'errors', 'elapsed', 'priced', 'usd', 'skipped'];

const strategies = ['economy', 'adaptive', 'parallel', 'local'];
const counters = ['turns', 'complete', 'elapsed', 'saved', 'priced', 'usd'];
/** @returns {Record<string, number>} */
const emptyMode = () => Object.fromEntries(counters.map(field => [field, 0]));

const topics = new Set(['coding', 'planning', 'diagnostics', 'general']);
const valid = row => fields.every(field => Number.isFinite(row?.[field]) && row[field] >= 0);

function calendarDay(ms) {
  const d = new Date(ms);
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000;
}

// Only daily counters leave memory. No chat identifiers, prompts or replies.
export function createReplyStats(now, file) {
  const days = {};
  const modes = {};
  if (file) {
    try {
      const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (doc?.v === 1) {
        const today = calendarDay(now());
        for (let day = today - 29; day <= today; day++) {
          for (const mode of strategies) {
            const row = doc.modes?.[day]?.[mode];
            if (counters.every(k => Number.isFinite(row?.[k]) && row[k] >= 0)) {
              (modes[day] ??= {})[mode] = row;
            }
          }
          for (const row of Object.values(doc.days?.[day] || {})) {
            if (typeof row?.provider !== 'string' || typeof row.model !== 'string'
              || !valid(row)) continue;
            row.topics = Object.fromEntries([...topics].filter(t => valid(row.topics?.[t])).map(t => [t, row.topics[t]]));
            const bucket = days[day] ??= {};
            bucket[JSON.stringify([row.provider, row.model])] = row;
          }
        }
      }
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn('[quick-replies] Cannot read model statistics');
    }
  }

  function record({ provider, model, usd }, elapsed, outcome, topic = null) {
    const today = calendarDay(now());
    const bucket = days[today] ??= {};
    const key = JSON.stringify([provider, model]);
    const row = bucket[key] ??= { provider, model, calls: 0, useful: 0, errors: 0, elapsed: 0, priced: 0, usd: 0, skipped: 0 };
    increment(row);
    if (topics.has(topic)) {
      row.topics ??= {};
      increment(row.topics[topic] ??= Object.fromEntries(fields.map(field => [field, 0])));
    }
    function increment(row) {
      if (outcome === 'skipped') row.skipped++;
      else {
        row.calls++;
        row.elapsed += elapsed;
        if (outcome === 'useful') row.useful++;
        if (outcome === 'error') row.errors++;
        if (Number.isFinite(usd)) {
          row.priced++;
          row.usd += usd;
        }
      }
    }
    save(today);
  }

  function save(today) {
    for (const buckets of [days, modes]) {
      for (const day of Object.keys(buckets)) if (Number(day) < today - 29) delete buckets[day];
    }
    if (file) writeJsonCoalesced(file, { v: 1, days, modes }, 'utf8', { maxDelayMs: 2000 });
  }

  function totals(topic = null) {
    const today = calendarDay(now());
    const models = new Map();
    for (let age = 0; age < 30; age++) {
      for (const row of Object.values(days[today - age] || {})) {
        const counts = topic ? row.topics?.[topic] : row;
        if (!counts) continue;
        const key = JSON.stringify([row.provider, row.model]);
        const total = models.get(key) || { provider: row.provider, model: row.model, week: {} };
        for (const field of fields) {
          total[field] = (total[field] || 0) + counts[field];
          total.week[field] = (total.week[field] || 0) + (age < 7 ? counts[field] : 0);
        }
        models.set(key, total);
      }
    }
    for (const total of models.values()) {
      for (const period of [total, total.week]) {
        period.averageMs = period.calls ? Math.round(period.elapsed / period.calls) : null;
        delete period.elapsed;
      }
    }
    return models;
  }
  function recordMode(mode, elapsed, complete, estimates) {
    const today = calendarDay(now());
    const row = (modes[today] ??= {})[mode] ??= emptyMode();
    row.turns++;
    row.elapsed += elapsed;
    if (complete) row.complete++;
    for (const cost of estimates) {
      row.saved++;
      if (Number.isFinite(cost) && cost >= 0) {
        row.priced++;
        row.usd += cost;
      }
    }
    save(today);
  }

  function modeStats() {
    const today = calendarDay(now());
    return strategies.map(mode => {
      const row = emptyMode();
      for (let age = 0; age < 30; age++) {
        const sample = modes[today - age]?.[mode];
        if (sample) for (const key of counters) row[key] += sample[key];
      }
      const { elapsed, ...counts } = row;
      return { mode, ...counts, averageMs: row.turns ? Math.round(elapsed / row.turns) : null };
    }).filter((/** @type {Record<string, any>} */ row) => row.turns);
  }
  return { record, totals, recordMode, modeStats };
}
