import { prefix, sharedKeys, sharedStats, scheduleSync, updateSync } from './quickReplySync.js';
import { QUICK_REPLY_AI_MODES } from '../../../lib/chat-quick-replies.js';

// Keep draft attribution in memory. Only aggregate counts survive a reload.
let pending = new WeakMap();
const replyTopics = ['coding', 'planning', 'diagnostics', 'general'];
const outcomes = ['used', 'edited', 'skipped'];



function storageKey(chat) {
  return prefix + (chat.workspaceId || chat.workspaceFile || chat.workspaceFolder || 'global');
}

function readStats(chat) {
  return sharedStats(storageKey(chat), ownStats(chat));
}

function saveStats(chat, stats) {
  localStorage.setItem(storageKey(chat), JSON.stringify(stats));
  scheduleSync();
}

function ownStats(chat) {
  let saved;
  try { saved = JSON.parse(localStorage.getItem(storageKey(chat)) || '{}'); } catch { /* Storage may be disabled. */ }
  return saved;
}

function counts(chat, totals = false, saved = readStats(chat)) {
  const result = {};
  if (totals) saved = saved?.totals;
  for (const mode of QUICK_REPLY_AI_MODES) {
    result[mode] = {};
    for (const key of outcomes) {
      const n = saved?.[mode]?.[key];
      result[mode][key] = Number.isSafeInteger(n) && n >= 0 && (totals || n <= 1000) ? n : 0;
    }
  }
  return result;
}

// Learn only a small vocabulary of intents, never the objects of requests.
const intentPatterns = {
  resume: /^(?:kontynuuj|dalej|continue|resume)(?=[\s.!?,]|$)/iu,
  check: /^(?:sprawdź|zweryfikuj|przetestuj|check|verify|test)(?=[\s.!?,]|$)/iu,
  fix: /^(?:napraw|popraw|fix|repair)(?=[\s.!?,]|$)/iu,
};

// Only command categories cross turns. The previous command is scoped to the live chat.
let lastCommand = new WeakMap();
const commands = {
  next: /^(?:co dalej|what['’]?s next|what next)$/,
  execute: /^(?:wykonaj|wdroz plan|zrealizuj|do it|implement(?: the plan)?|execute)(?: |$)/,
  refine: /^(?:dopracuj plan|refine the plan)$/,
  test: /^(?:przetestuj|uruchom testy|run the tests|test it)(?: |$)/,
  regression: /^(?:sprawdz regresje|check for regressions)$/,
  fix: /^(?:napraw|fix)(?: |$)/,
  diagnose: /^(?:znajdz przyczyne|find the cause)$/,
  summary: /^(?:podsumuj|summarize)(?: |$)/,
};

export function commandIntent(text) {
  const value = normalized(String(text || '').slice(0, 512));
  return Object.keys(commands).find(key => commands[key].test(value));
}

export function nextCommandCounts(chat, previous) {
  if (!localLearningEnabled() || !Object.hasOwn(commands, previous)) return {};
  return readStats(chat)?.sequences?.[previous] || {};
}

function countCommand(stats, id) {
  if (!id) return;
  stats.commandUses ??= {};
  const count = stats.commandUses[id];
  stats.commandUses[id] = Number.isSafeInteger(count) && count > 0 ? count + 1 : 1;
}

function rememberCommand(chat, text, stats) {
  const previous = lastCommand.get(chat);
  const current = commandIntent(text);
  lastCommand.set(chat, { scope: storageKey(chat), current });
  if (!current) return false;
  countCommand(stats, current);
  if (!previous?.current || previous.scope !== storageKey(chat)) return true;
  stats.sequences ??= {};
  const row = stats.sequences[previous.current] ??= {};
  row[current] = (row[current] || 0) + 1;
  if (row[current] >= 100) {
    for (const key of Object.keys(row)) row[key] = Math.floor(row[key] / 2);
  }
  return true;
}

function replyIntent(text) {
  const request = String(text || '').trim().replace(/^(?:ok|okay|proszę|please)[, ]+/iu, '');
  return Object.keys(intentPatterns).find(key => intentPatterns[key].test(request));
}

function intentCounts(saved) {
  return Object.fromEntries(Object.keys(intentPatterns).map(key => {
    const n = saved?.intents?.[key];
    return [key, Number.isSafeInteger(n) && n > 0 && n <= 100 ? n : 0];
  }));
}

// Only bounded preferences by mode and model is retained, never the rated text.
export function rateReply(chat, mode, delta, sources = []) {
  if (!localLearningEnabled()) return false;
  if (!QUICK_REPLY_AI_MODES.includes(mode) || ![1, -1].includes(delta)) return false;
  const saved = ownStats(chat) || {};
  saved.ratings = { ...saved.ratings };
  const adjust = key => {
    saved.ratings[key] = Math.max(-5, Math.min(5, (Number(saved.ratings[key]) || 0) + delta));
  };
  adjust(mode);
  for (const { provider, model } of sources) adjust(JSON.stringify([provider, model]));
  try {
    saveStats(chat, saved);
    return true;
  } catch { return false; }
}

function ratingBonus(saved, mode) {
  const rating = saved?.ratings?.[mode];
  return Number.isInteger(rating) && Math.abs(rating) <= 5 ? rating * 0.05 : 0;
}

const learningKey = 'cretli-local-reply-learning';
// Only the current tab remembers repeated skips. Keep at most 64 projects.
const ignored = new Map();

export function localLearningEnabled() {
  try { return localStorage.getItem(learningKey) !== 'off'; } catch { return false; }
}

export function setLocalLearning(enabled) {
  localStorage.setItem(learningKey, enabled ? 'on' : 'off');
  updateSync();
  pending = new WeakMap();
  lastCommand = new WeakMap();
  ignored.clear();
}

function normalized(text) {
  return text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/ł/g, 'l')
    .trim().replace(/^(?:ok|okay|prosze|please)[, ]+/u, '').replace(/[.!?]+$/, '').replace(/\s+/gu, ' ');
}

// Require an ordered match. Only a single optional modifier may differ.
function matchStrength(a, b) {
  if (a === b) return 2;
  const shorter = a.length < b.length ? a : b;
  const longer = a.length < b.length ? b : a;
  if (shorter.split(' ').length < 2) return 0;
  return longer.replace(/(?:^| )(?:teraz|jeszcze|dokladnie|prosze|now|please|carefully)(?= |$)/u, '').trim() === shorter ? 1 : 0;
}

function features(text) {
  const size = text.trim().split(/\s+/u).length;
  return [size <= 3 ? 'short' : size <= 9 ? 'medium' : 'long',
    /\?\s*$/u.test(text) ? 'question' : /^(?:please|proszę|prosze)[, ]/iu.test(text) ? 'polite' : 'direct'];
}

function profileOf(saved) {
  const profile = {};
  for (const key of ['short', 'medium', 'long', 'question', 'polite', 'direct', 'typed', 'matched', 'first', 'turns']) {
    const n = saved?.profile?.[key];
    profile[key] = Number.isSafeInteger(n) && n > 0 ? n : 0;
  }
  return profile;
}

export function personalQuality(scope = '') {
  const total = profileOf(null);
  for (const key of feedbackKeys(scope)) {
    const profile = profileOf(readStats({ workspaceId: key.slice(prefix.length) }));
    for (const field of Object.keys(total)) total[field] += profile[field];
  }
  return total;
}

function personalScore(chat, saved) {
  const profile = profileOf(saved);
  const samples = profile.short + profile.medium + profile.long;
  const recent = ignored.get(storageKey(chat));
  return text => {
    const [length, style] = features(text);
    const fit = samples < 4 ? 0 : (profile[length] + profile[style]) * 0.1 / (samples + 4);
    const skips = recent?.get(normalized(text)) || 0;
    return fit - Math.min(0.25, 0.03 * Math.max(0, skips - 2));
  };
}

function learnProfile(chat, state, sent, stats, saved) {
  const profile = stats.profile = profileOf(saved);
  const typed = !state.chosen.size;
  const text = sent[0];
  const wording = text.length <= 512 ? normalized(text) : '';
  let best = 0;
  let match;
  const options = state.offered.filter(item => item.mode !== 'answer');
  if (typed && wording) {
    for (const item of options) {
      const strength = matchStrength(wording, normalized(item.text));
      if (strength > best) {
        best = strength;
        match = item;
      } else if (strength && strength === best) match = undefined;
    }
  }
  if (!options.length) return match;
  const accepted = item => item === match || state.chosen.has(item.text);
  profile.turns++;
  if (accepted(options[0])) profile.first++;
  if (typed) profile.typed++;
  if (match) profile.matched++;
  // Avoid training on unchanged generated wording.
  if ((typed || !state.chosen.has(text)) && text.length <= 512 && !state.offered.some(item => item.mode === 'answer' && item.text === text)) {
    for (const key of features(text)) profile[key]++;
  }
  const key = storageKey(chat);
  const recent = ignored.get(key) || new Map();
  ignored.delete(key);
  ignored.set(key, recent);
  if (ignored.size > 64) ignored.delete(ignored.keys().next().value);
  for (const item of options) {
    const phrase = normalized(item.text);
    const count = recent.get(phrase) || 0;
    recent.delete(phrase);
    // An edit may reproduce a different suggestion without clicking it.
    if (!accepted(item) && !matchStrength(wording, phrase)) recent.set(phrase, count + 1);
    if (recent.size > 64) recent.delete(recent.keys().next().value);
  }
  return match;
}

export function rankReplies(chat, items) {
  if (!localLearningEnabled()) return items;
  if (!chat || !items.length) return items;
  const saved = readStats(chat);
  const stats = counts(chat, false, saved);
  const intents = intentCounts(saved);
  const personal = personalScore(chat, saved);
  const score = ({ mode, text }) => {
    const { used, edited, skipped } = stats[mode];
    const n = intents[replyIntent(text)] || 0;
    // A small bounded bonus breaks ties without overriding strong mode preferences.
    return (used + edited * 0.6 + 1) / (used + edited + skipped + 2) + 0.15 * n / (n + 3) + ratingBonus(saved, mode) + personal(text);
  };
  // Explicit choices and actions retain their positions regardless of past preferences.
  const movable = item => !item.action && item.mode !== 'answer' && QUICK_REPLY_AI_MODES.includes(item.mode);
  const sorted = items.filter(movable).sort((a, b) => score(b) - score(a));
  let index = 0;
  return items.map(item => movable(item) ? sorted[index++] : item);
}

export function showReplies(chat, items, publish = null, prediction = null) {
  if (!localLearningEnabled()) return;
  const old = pending.get(chat);
  if (old?.chosen.size) return;
  const offered = items.filter(item => !item.action && QUICK_REPLY_AI_MODES.includes(item.mode));
  if (offered.length) pending.set(chat, { offered, prediction, chosen: new Set(), clicked: old?.clicked || new Set(), publish, batch: false });
  else pending.delete(chat);
}

function dailyModel(row, today) {
  row.history ??= {};
  for (const key of Object.keys(row.history)) if (+key < today - 29) delete row.history[key];
  return row.history[today] ??= { clicks: 0, turns: 0, picked: 0 };
}

export function countReplyClick(chat, sources) {
  if (!localLearningEnabled()) return;
  if (!sources?.length) return;
  const stats = ownStats(chat) || {};
  stats.models ??= {};
  for (const { provider, model } of sources) {
    const id = JSON.stringify([provider, model]);
    const row = stats.models[id] ??= { turns: 0, picked: 0 };
    pending.get(chat)?.clicked.add(id);
    row.clicks = (row.clicks || 0) + 1;
    dailyModel(row, dayNumber(new Date())).clicks++;
  }
  try { saveStats(chat, stats); } catch { /* Optional feedback. */ }
}

export function chooseReply(chat, text) {
  const state = pending.get(chat);
  if (state?.offered.some(item => item.text === text)) state.chosen.add(text);
}

export function forgetReplies(chat) {
  if (!pending.get(chat)?.batch) pending.delete(chat);
}

// Local calendar days, including across daylight saving transitions.
function dayNumber(date) {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000;
}

function recentDays(saved, today) {
  const days = {};
  for (let day = today - 29; day <= today; day++) {
    const row = saved?.days?.[day];
    if (Number.isSafeInteger(row?.turns) && Number.isSafeInteger(row?.picked)
      && row.turns > 0 && row.picked >= 0 && row.picked <= row.turns) {
      days[day] = { turns: row.turns, picked: row.picked };
    }
  }
  return days;
}

const savingKey = 'cretli-local-reply-saving';

export function localSavingEnabled() {
  try { return localLearningEnabled() && localStorage.getItem(savingKey) === 'on'; } catch { return false; }
}

export function setLocalSaving(enabled) {
  localStorage.setItem(savingKey, enabled ? 'on' : 'off');
}

const sampleSize = 30;
const entryHits = 27;
const retentionHits = 24;

function confidenceFor(row) {
  const hits = Array.isArray(row?.hits) ? row.hits.slice(-sampleSize).filter(n => n === 0 || n === 1) : [];
  const correct = hits.filter(n => n === 1).length;
  const ready = hits.length === sampleSize && correct >= (row?.active === true ? retentionHits : entryHits);
  return { attempts: hits.length, correct, ready };
}

export function trustedSteps(chat) {
  if (!localSavingEnabled()) return [];
  const saved = readStats(chat)?.confidence;
  return Object.keys(commands).filter(id => confidenceFor(saved?.[id]).ready);
}

// Never combine confidence windows across workspaces, even in the global view.
export function commandReadiness(scope = '') {
  function group(workspaceId) {
    const saved = readStats({ workspaceId });
    const rows = Object.keys(commands).map(id => {
      const count = saved?.commandUses?.[id];
      const uses = Number.isSafeInteger(count) && count > 0 ? count : 0;
      return { id, uses, ...confidenceFor(saved?.confidence?.[id]) };
    }).sort((a, b) => b.uses - a.uses || b.attempts - a.attempts);
    return { workspaceId, rows, sampleSize };
  }
  if (scope) return [group(scope)];
  const groups = feedbackKeys('').map(key => group(key.slice(prefix.length)))
    .filter(({ rows }) => rows.some(row => row.uses || row.attempts));
  return groups.length ? groups : [group('global')];
}

function learnConfidence(stats, prediction, sent) {
  const { id, text } = prediction;
  if (!Object.hasOwn(commands, id)) return;
  const previous = stats.confidence?.[id];
  const hits = Array.isArray(previous?.hits) ? previous.hits.slice(1 - sampleSize) : [];
  hits.push(Number(sent.length === 1 && normalized(sent[0]) === normalized(text)));
  const active = confidenceFor({ hits, active: previous?.active }).ready;
  const times = Array.isArray(previous?.times) ? previous.times.slice(1 - sampleSize) : Array(hits.length - 1).fill(0);
  times.push(Date.now());
  stats.confidence = { ...stats.confidence, [id]: { hits, times, active } };
}

function observationCounts(saved) {
  const result = {};
  for (const key of ['turns', 'localHits', 'aiHits', 'eligible', 'skips', 'skipHits', 'aiOnly']) {
    const n = saved?.observation?.[key];
    result[key] = Number.isSafeInteger(n) && n > 0 ? n : 0;
  }
  return result;
}

export function predictionQuality(scope = '') {
  const total = observationCounts(null);
  for (const key of feedbackKeys(scope)) {
    const counts = observationCounts(readStats({ workspaceId: key.slice(prefix.length) }));
    for (const field of Object.keys(total)) total[field] += counts[field];
  }
  return total;
}

function observePrediction(stats, { id, text, ai }, sent) {
  if (!Object.hasOwn(commands, id) || !ai) return;
  const recent = stats.observation?.recent || {};
  const history = Array.isArray(recent[id]) ? recent[id].slice(-10) : [];
  const row = observationCounts(stats);
  const actual = sent.length === 1 ? normalized(sent[0]) : '';
  const hit = Number(actual === normalized(text));
  const aiHit = Number(actual === normalized(ai));
  row.turns++;
  row.localHits += hit;
  row.aiHits += aiHit;
  // Decide from prior results only. Reserve every tenth eligible turn for comparison.
  if (history.length === 10 && history.filter(value => value === 1).length >= 8) {
    row.eligible++;
    if (row.eligible % 10 !== 0) {
      row.skips++;
      row.skipHits += hit;
      row.aiOnly += aiHit && !hit ? 1 : 0;
    }
  }
  stats.observation = { ...row, recent: { ...recent, [id]: [...history.slice(-9), hit] } };
}

function record(chat, state, sent) {
  if (!localLearningEnabled()) return;
  const saved = ownStats(chat);
  const stats = counts(chat, false, saved);
  stats.confidence = saved?.confidence;
  stats.observation = saved?.observation;
  if (state.prediction) {
    learnConfidence(stats, state.prediction, sent);
    observePrediction(stats, state.prediction, sent);
    state.prediction = null;
  }
  const match = learnProfile(chat, state, sent, stats, saved);
  stats.commandUses = { ...saved?.commandUses };
  if (sent.length > 1) for (const text of sent) countCommand(stats, commandIntent(text));
  stats.sequences = saved?.sequences;
  rememberCommand(chat, sent.length === 1 ? sent[0] : '', stats);
  stats.ratings = saved?.ratings;
  stats.intents = intentCounts(saved);
  // Only accepted messages count, including typed replies and the final wording of edits.
  for (const intent of new Set(sent.map(replyIntent))) {
    if (!intent) continue;
    if (++stats.intents[intent] >= 100) {
      for (const key of Object.keys(intentPatterns)) stats.intents[key] = Math.floor(stats.intents[key] / 2);
    }
  }
  // Each model gets one opportunity per answered turn, even with multiple chips.
  const offered = new Map();
  const topic = state.offered.flatMap(item => item.sources || []).find(source => replyTopics.includes(source.topic))?.topic;
  for (const item of state.offered) {
    for (const { provider, model } of item.sources || []) {
      const id = JSON.stringify([provider, model]);
      offered.set(id, offered.get(id) || state.chosen.has(item.text));
    }
  }
  const today = dayNumber(new Date());
  stats.models = { ...saved?.models };
  for (const [id, picked] of offered) {
    const row = stats.models[id] || { turns: 0, picked: 0 };
    const bucket = dailyModel(row, today);
    bucket.turns++;
    // Older buckets lack click attribution. Keep a separate denominator.
    bucket.measured = (bucket.measured || 0) + 1;
    bucket.clicked = (bucket.clicked || 0) + Number(state.clicked.has(id));
    bucket.picked += Number(picked);
    if (topic) {
      bucket.topics ??= {};
      const sample = bucket.topics[topic] ??= { turns: 0, picked: 0 };
      sample.turns++;
      sample.picked += Number(picked);
    }
    stats.models[id] = { ...row, turns: row.turns + 1, picked: row.picked + Number(picked) };
  }
  stats.totals = counts(chat, true, saved);
  stats.days = recentDays(saved, today);
  const day = stats.days[today] ??= { turns: 0, picked: 0 };
  day.turns++;
  if (state.offered.some(item => state.chosen.has(item.text))) day.picked++;
  for (const item of state.offered) {
    const { mode, text } = item;
    const row = stats[mode];
    const outcome = !state.chosen.has(text) ? 'skipped' : sent.includes(text) ? 'used' : 'edited';
    stats.totals[mode][outcome]++;
    row[item === match ? 'used' : outcome]++;
    // Let newer preferences outweigh older ones.
    if (row.used + row.edited + row.skipped >= 100) {
      for (const key of outcomes) row[key] = Math.floor(row[key] / 2);
    }
  }
  try { saveStats(chat, stats); } catch { /* Sending must still work. */ }
  state.publish?.();
}

export function acceptReply(chat, text) {
  const state = pending.get(chat);
  if (state?.batch || !localLearningEnabled()) return;
  if (!state) {
    const stats = ownStats(chat) || {};
    if (rememberCommand(chat, text, stats)) {
      try { saveStats(chat, stats); } catch { /* Optional learning. */ }
    }
    return;
  }
  if (!text?.trim()) return forgetReplies(chat);
  pending.delete(chat);
  record(chat, state, [text.trim()]);
}

export function sendReplyBatch(chat, texts, joined, send) {
  const state = pending.get(chat);
  if (!state) return send();
  state.batch = true;
  try {
    const accepted = send();
    if (accepted) {
      const sent = joined ? texts : texts.slice(0, accepted);
      record(chat, { ...state, chosen: new Set(sent) }, sent);
      state.prediction = null;
      if (!state.chosen.size) pending.delete(chat);
    }
    return accepted;
  } finally {
    state.batch = false;
  }
}

function feedbackKeys(scope) {
  if (scope) return [prefix + scope];
  const keys = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (key?.startsWith(prefix)) keys.push(key);
  }
  return [...new Set([...keys, ...sharedKeys(keys)])];
}

/** An empty scope includes every project in the current browser. */
export function replyQuality(scope = '') {
  const picks = new Map();
  const result = { used: 0, edited: 0, skipped: 0 };
  for (const key of feedbackKeys(scope)) {
    const totals = counts({ workspaceId: key.slice(prefix.length) }, true);
    for (const mode of QUICK_REPLY_AI_MODES) {
      const row = totals[mode];
      for (const outcome of outcomes) result[outcome] += row[outcome];
      picks.set(mode, (picks.get(mode) || 0) + row.used + row.edited);
    }
  }
  const total = result.used + result.edited + result.skipped;
  const rate = total ? (result.used + result.edited) / total : null;
  const modes = [...picks].filter(([, n]) => n).sort((a, b) => b[1] - a[1]);
  return { ...result, rate, modes };
}

export function resetReplyQuality(scope = '') {
  lastCommand = new WeakMap();
  if (scope) ignored.delete(prefix + scope);
  else ignored.clear();
  for (const key of feedbackKeys(scope)) localStorage.removeItem(key);
  scheduleSync(0);
}

// Compare turns rather than chips so shorter suggestion lists cannot inflate the rate.
export function replyTrends(scope = '', now = new Date()) {
  const today = dayNumber(now);
  const week = { turns: 0, picked: 0 };
  const earlier = { turns: 0, picked: 0 };
  for (const key of feedbackKeys(scope)) {
    const saved = readStats({ workspaceId: key.slice(prefix.length) });
    for (const [day, row] of Object.entries(recentDays(saved, today))) {
      const bucket = today - Number(day) < 7 ? week : earlier;
      bucket.turns += row.turns;
      bucket.picked += row.picked;
    }
  }
  const month = { turns: week.turns + earlier.turns, picked: week.picked + earlier.picked };
  const declining = week.turns >= 20 && earlier.turns >= 20
    && earlier.picked / earlier.turns - week.picked / week.turns >= 0.15;
  return { week, month, declining };
}

export function modelReplyQuality(scope = '', period = 0) {
  const today = dayNumber(new Date());
  const totals = new Map();
  for (const key of feedbackKeys(scope)) {
    const saved = readStats({ workspaceId: key.slice(prefix.length) });
    for (const [id, modelRow] of Object.entries(saved?.models || {})) {
      let counts = modelRow;
      if (period) {
        counts = { turns: 0, picked: 0, clicks: 0, measured: 0, clicked: 0 };
        for (let age = 0; age < period; age++) {
          const bucket = modelRow?.history?.[today - age];
          if (!bucket) continue;
          for (const field of Object.keys(counts)) counts[field] += bucket[field] ?? 0;
        }
        if (!counts.turns && !counts.clicks) continue;
      }
      if (!Number.isSafeInteger(counts?.turns) || counts.turns < 0 ||
          !Number.isSafeInteger(counts.picked) || counts.picked < 0 || counts.picked > counts.turns) continue;
      let pair;
      try { pair = JSON.parse(id); } catch { continue; }
      if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(value => typeof value === 'string')) continue;
      const [provider, model] = pair;
      const row = totals.get(id) || { provider, model, turns: 0, picked: 0, clicks: 0 };
      if (Number.isSafeInteger(counts.clicks) && counts.clicks > 0) row.clicks += counts.clicks;
      if (period && Number.isSafeInteger(counts.measured) && counts.measured >= 0 && counts.measured <= counts.turns
        && Number.isSafeInteger(counts.clicked) && counts.clicked >= 0 && counts.clicked <= counts.measured) {
        row.measured = (row.measured || 0) + counts.measured;
        row.clicked = (row.clicked || 0) + counts.clicked;
      }
      row.turns += counts.turns;
      row.picked += counts.picked;
      totals.set(id, row);
    }
  }
  return [...totals.values()].sort((a, b) => b.picked / (b.turns || 1) - a.picked / (a.turns || 1) || b.turns - a.turns);
}

// Smooth sparse local selections. Latency and per-call cost have bounded influence.
export function modelScore(usage, performance) {
  const turns = usage?.turns || 0;
  const preference = ((usage?.picked || 0) + 1) / (turns + 2);
  const latency = performance?.averageMs;
  const cost = performance?.averageUsd;
  return preference - 0.1 * (latency == null ? 0.5 : latency / (latency + 3000))
    - 0.1 * (cost == null ? 0.5 : cost / (cost + 0.001));
}

export function rankComparedReplies(chat, items, visible = []) {
  if (!localLearningEnabled()) return items;
  const scope = storageKey(chat).slice(prefix.length);
  const usage = new Map(modelReplyQuality(scope, 30).map(row => [JSON.stringify([row.provider, row.model]), row]));
  const saved = readStats(chat);
  const personal = personalScore(chat, saved);
  const score = item => personal(item.text) + ratingBonus(saved, item.mode) + Math.max(...item.sources.map(source =>
    modelScore(usage.get(JSON.stringify([source.provider, source.model])), source)
      + ratingBonus(saved, JSON.stringify([source.provider, source.model]))));
  // Never move existing buttons under the pointer while slower models finish.
  const movable = item => item.sources?.length && !item.action && item.mode !== 'answer';
  const sorted = items.filter(movable).sort((a, b) => {
    const x = visible.indexOf(a.text);
    const y = visible.indexOf(b.text);
    if (x >= 0 || y >= 0) return (x < 0 ? Infinity : x) - (y < 0 ? Infinity : y);
    return score(b) - score(a);
  });
  let index = 0;
  return items.map(item => movable(item) ? sorted[index++] : item);
}

function topicPreferences(history) {
  const today = dayNumber(new Date());
  const topics = {};
  for (const topic of replyTopics) {
    let picked = 0;
    let turns = 0;
    for (let age = 0; age < 30; age++) {
      const row = history?.[today - age]?.topics?.[topic];
      if (!Number.isSafeInteger(row?.turns) || !Number.isSafeInteger(row.picked)
        || row.picked < 0 || row.picked > row.turns) continue;
      turns += row.turns;
      picked += row.picked;
    }
    // Shrink the selection rate toward neutral until enough turns are available.
    if (turns) topics[topic] = Math.round(3000 * (picked - turns / 2) / (turns + 4)) / 10000;
  }
  return topics;
}

// Send only bounded score adjustments for configured models.
export function pairPreferences(chat, candidates) {
  const scope = storageKey(chat).slice(prefix.length);
  const rows = modelReplyQuality(scope, 30);
  const saved = readStats(chat);
  return candidates.map(({ provider, model }) => {
    const row = rows.find(r => r.provider === provider && r.model === model);
    const votes = ratingBonus(saved, JSON.stringify([provider, model]));
    // Four neutral observations temper small samples. No observations = no change.
    const clicks = row?.measured ? 0.3 * (row.clicked - row.measured / 2) / (row.measured + 4) : 0;
    const topics = topicPreferences(saved?.models?.[JSON.stringify([provider, model])]?.history);
    return { provider, model, ...(Object.keys(topics).length ? { topics } : {}), bonus: Math.round((votes + clicks) * 10000) / 10000 };
  });
}
