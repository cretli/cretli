import { QUICK_REPLY_AI_MODES } from './chat-quick-replies.js';
import { stages } from './quick-reply-stages.js';

const steps = Object.values(stages).flat();
const topics = ['coding', 'planning', 'diagnostics', 'general'];
const outcomes = ['used', 'edited', 'skipped'];
const modelFields = ['turns', 'picked', 'clicks', 'clicked', 'measured'];
const profile = ['short', 'medium', 'long', 'question', 'polite', 'direct', 'typed', 'matched', 'first', 'turns'];
const observation = ['turns', 'localHits', 'aiHits', 'eligible', 'skips', 'skipHits', 'aiOnly'];

function numbers(source, keys, signed = false) {
  return Object.fromEntries(keys.filter(key => Number.isSafeInteger(source?.[key])
    && (signed ? Math.abs(source[key]) <= 5 : source[key] >= 0)).map(key => [key, source[key]]));
}

function mapRows(source, keys, project) {
  return Object.fromEntries(keys.filter(key => source?.[key] && typeof source[key] === 'object')
    .map(key => [key, project(source[key])]));
}

function modelKey(key) {
  return /^\["[a-z0-9_-]{1,48}","[a-zA-Z0-9._:/@+-]{1,160}"\]$/.test(key);
}

function days(source) {
  return mapRows(source, Object.keys(source || {}).filter(day => /^\d{5}$/.test(day)).sort().slice(-30),
    row => ({ ...numbers(row, modelFields), topics: mapRows(row.topics, topics, x => numbers(x, modelFields)) }));
}

// Project both before transport and before persistence. No open-ended text fields.
export function learningSnapshot(source) {
  const modes = rows => mapRows(rows, QUICK_REPLY_AI_MODES, row => numbers(row, outcomes));
  return {
    ...modes(source), totals: modes(source?.totals), days: days(source?.days),
    profile: numbers(source?.profile, profile), intents: numbers(source?.intents, ['resume', 'check', 'fix']),
    observation: numbers(source?.observation, observation), commandUses: numbers(source?.commandUses, steps),
    sequences: mapRows(source?.sequences, steps, row => numbers(row, steps)),
    ratings: numbers(source?.ratings, [...QUICK_REPLY_AI_MODES, ...Object.keys(source?.ratings || {}).filter(modelKey).slice(0, 100)], true),
    models: mapRows(source?.models, Object.keys(source?.models || {}).filter(modelKey).slice(0, 100),
      row => ({ ...numbers(row, modelFields), history: days(row.history) })),
    confidence: mapRows(source?.confidence, steps, row => {
      const hits = Array.isArray(row.hits) ? row.hits.slice(-30).filter(n => n === 0 || n === 1) : [];
      const times = hits.map((_, i) => Number.isSafeInteger(row.times?.[i]) ? row.times[i] : 0);
      return { hits, times, active: row.active === true };
    }),
  };
}

function add(target, source) {
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === 'number') target[key] = (target[key] || 0) + value;
    else add(target[key] ??= {}, value);
  }
}

// Keep each device's contribution separate on disk. A merged view is never uploaded.
export function combineLearning(snapshots) {
  const total = {};
  const trials = {};
  for (const snapshot of snapshots) {
    const { confidence, ...counters } = snapshot;
    add(total, counters);
    for (const [id, row] of Object.entries(confidence)) {
      const list = trials[id] ??= [];
      row.hits.forEach((hit, i) => list.push({ hit, time: row.times[i], index: i - row.hits.length, active: row.active }));
    }
  }
  for (const key of Object.keys(total.ratings || {})) total.ratings[key] = Math.max(-5, Math.min(5, total.ratings[key]));
  total.confidence = {};
  for (const [id, list] of Object.entries(trials)) {
    list.sort((a, b) => a.time - b.time || a.index - b.index || a.hit - b.hit);
    let active = list.some(item => item.active);
    const hits = [];
    for (const { hit } of list) {
      hits.push(hit);
      if (hits.length > 30) hits.shift();
      if (hits.length === 30) active = hits.filter(Boolean).length >= (active ? 24 : 27);
    }
    total.confidence[id] = { hits, active };
  }
  return total;
}

export function validLearningScope(key) {
  return typeof key === 'string' && /^[a-f0-9]{16}$/.test(key);
}
