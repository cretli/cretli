import { scheduleSync, startSync, syncEnabled, updateSync } from '../chat/quickReplySync.js';
import { resolveEffectiveAiQuickReplySettings } from '../../../lib/chat-quick-replies.js';
import { stepModes } from '../chat/quickReplySteps.js';
import { getCurrentLang, t } from '../../i18n/index.js';
import { crConfirm } from '../../lib/crDialogs.js';
import { commandReadiness, localSavingEnabled, setLocalSaving, localLearningEnabled, setLocalLearning, personalQuality, predictionQuality, modelScore, modelReplyQuality, replyQuality, replyTrends, resetReplyQuality } from '../chat/quickReplyFeedback.js';
import { loadWhenShown } from './loadWhenShown.js';

export function mountAiQuality(anchor, getScope, fetchJson, el, getConfig, workspaceLabel) {
  const card = el('div', { class: 'cr-card cr-settings-card', id: 'ai-quality' });
  const local = el('div');
  const server = el('div', { class: 'auto-title-grid' });
  const performance = el('div');
  const reset = el('cr-bar-button', {}, t('quickReplies.qualityReset'));
  const refresh = el('cr-bar-button', {}, t('quickReplies.qualityRefresh'));
  const controls = el('div', { class: 'cr-row' });
  const status = el('span', { class: 'cr-status', role: 'status' });
  const learning = /** @type {any} */ (el('cr-checkbox', { id: 'ai-local-learning' }));
  learning.append(el('span', {}, t('quickReplies.localLearning')));
  learning.addEventListener('change', () => {
    try {
      setLocalLearning(learning.checked);
      renderLocal();
    } catch {
      learning.checked = localLearningEnabled();
      status.textContent = t('quickReplies.qualityUnavailable');
    }
  });
  const saving = /** @type {any} */ (el('cr-checkbox', { id: 'ai-local-saving' }));
  saving.append(el('span', {}, t('quickReplies.localSaving')));
  saving.addEventListener('change', () => {
    try { setLocalSaving(saving.checked); renderLocal(); }
    catch {
      saving.checked = localSavingEnabled();
      status.textContent = t('quickReplies.qualityUnavailable');
    }
  });
  const sync = /** @type {any} */ (el('cr-checkbox', { id: 'ai-reply-sync' }));
  const syncStatus = el('span', { class: 'cr-status', role: 'status' });
  sync.append(el('span', {}, t('quickReplies.sync.title')));
  sync.addEventListener('change', () => {
    try { updateSync(sync.checked); }
    catch {
      sync.checked = syncEnabled();
      syncStatus.textContent = t('quickReplies.qualityUnavailable');
    }
  });
  controls.append(refresh, reset, status);
  card.append(el('h4', { class: 'cr-section-title' }, t('quickReplies.qualityTitle')), learning,
    el('p', { class: 'cr-hint' }, t('quickReplies.localLearningHint')), sync, syncStatus,
    el('p', { class: 'cr-hint' }, t('quickReplies.sync.hint')), saving,
    el('p', { class: 'cr-hint' }, t('quickReplies.localSavingHint')), local,
    el('p', { class: 'cr-hint' }, t('quickReplies.qualityHint')), server,
    el('p', { class: 'cr-hint' }, t('quickReplies.qualityServerHint')), performance, controls);
  anchor.after(card);

  const percent = new Intl.NumberFormat(getCurrentLang(), { style: 'percent', maximumFractionDigits: 1 });
  const metric = (key, value) => {
    const field = el('div', { class: 'cr-field', 'data-metric': key });
    field.append(el('span', { class: 'cr-field-label' }, t('quickReplies.' + key)), el('strong', {}, String(value)));
    return field;
  };
  let results = [];
  let lastPair = null;
  let modeStats = [];
  function renderModes() {
    if (!modeStats.length) return;
    const usd = new Intl.NumberFormat(getCurrentLang(), { maximumFractionDigits: 6 });
    const wrap = el('div', { class: 'cr-table-wrap' });
    const table = el('table');
    const header = el('tr');
    for (const key of ['strategy', 'modeTurns', 'modeComplete', 'columnLatency', 'modeSaved', 'modeUsd']) {
      header.append(el('th', { scope: 'col' }, t('quickReplies.' + key)));
    }
    const head = el('thead');
    head.append(header);
    const body = el('tbody');
    for (const row of modeStats) {
      const tr = el('tr');
      tr.append(el('th', { scope: 'row' }, t('quickReplies.strategyName.' + row.mode)));
      const estimate = row.priced ? usd.format(row.usd) + ' USD (' + row.priced + '/' + row.saved + ')' : '—';
      for (const value of [row.turns, row.mode === 'local' ? '—' : percent.format(row.complete / row.turns), row.mode === 'local' ? '—' : row.averageMs + ' ms', row.saved, estimate]) {
        tr.append(el('td', {}, String(value)));
      }
      body.append(tr);
    }
    table.append(head, body);
    wrap.append(table);
    performance.append(el('h4', { class: 'cr-section-title' }, t('quickReplies.modeStatsTitle')), wrap,
      el('p', { class: 'cr-hint' }, t('quickReplies.modeStatsHint')));
  }
  function renderSelection() {
    performance.append(el('h4', { class: 'cr-section-title' }, t('quickReplies.lastSelection')));
    if (!lastPair) {
      performance.append(el('p', { class: 'cr-hint' }, t('quickReplies.noSelection')));
      return;
    }
    const { at, topic, ranking, paused, unavailable } = lastPair;
    const selected = ranking.filter(r => r.reason !== 'other').map(r => r.model);
    const number = new Intl.NumberFormat(getCurrentLang(), { maximumFractionDigits: 1 });
    const date = new Date(at).toLocaleString(getCurrentLang());
    performance.append(el('strong', {}, selected.join(' + ') || t('quickReplies.noneAvailable')),
      el('p', { class: 'cr-hint' }, date + ' · ' + t('quickReplies.topic.' + topic)
        + (lastPair.mode ? ' · ' + t('quickReplies.strategyName.' + lastPair.mode) : '')),
      el('p', { class: 'cr-hint' }, t('quickReplies.selectionHint')));
    for (const row of ranking) {
      const points = value => number.format(value * 100);
      performance.append(el('p', {}, row.provider + ' · ' + row.model + ' · ' +
        t('quickReplies.selectionReason.' + row.reason) + ' · ' +
        t('quickReplies.selectionScore', { score: points(row.score), base: points(row.base),
          topic: points(row.adjustment), count: row.calls, bonus: points(row.bonus) })));
    }
    if (paused.length) performance.append(el('p', {}, t('quickReplies.selectionPaused', { names: paused.join(', ') })));
    if (unavailable.length) performance.append(el('p', {}, t('quickReplies.selectionUnavailable', { names: unavailable.join(', ') })));
  }
  function renderComparison(scope) {
    performance.replaceChildren();
    renderModes();
    renderSelection();
    if (!results.length) return;
    const usd = new Intl.NumberFormat(getCurrentLang(), { maximumFractionDigits: 6 });
    const wrap = el('div', { class: 'cr-table-wrap' });
    const table = el('table');
    const head = el('thead');
    const header = el('tr');
    for (const key of ['Model', 'Period', 'Latency', 'Success', 'Cost', 'Usage', 'Ctr', 'Errors', 'Skipped']) {
      header.append(el('th', { scope: 'col' }, t('quickReplies.column' + key)));
    }
    head.append(header);
    const body = el('tbody');
    table.append(head, body);
    wrap.append(table);
    performance.append(el('h4', { class: 'cr-section-title' }, t('quickReplies.performanceTitle')),
      el('p', { class: 'cr-hint' }, t('quickReplies.performanceHint')), wrap);
    const ratio = (value, total) => total ? percent.format(value / total) + ' (' + value + '/' + total + ')' : '—';
    const monthly = modelReplyQuality(scope, 30);
    const weekly = modelReplyQuality(scope, 7);
    for (const model of results) {
      const name = model.provider + ' · ' + model.model;
      for (const [period, row, usage] of [['periodMonth', model, monthly], ['periodWeek', model.week, weekly]]) {
        if (!row) continue;
        const localRow = usage.find(r => r.provider === model.provider && r.model === model.model);
        const tr = el('tr');
        tr.append(el('th', { scope: 'row' }, name));
        for (const value of [t('quickReplies.' + period), row.calls ? row.averageMs + ' ms' : '—',
          ratio(row.useful, row.calls), row.priced ? usd.format(row.usd) + ' USD (' + row.priced + '/' + row.calls + ')' : '—',
          ratio(localRow?.picked, localRow?.turns), ratio(localRow?.clicked, localRow?.measured), row.errors, row.skipped]) tr.append(el('td', {}, String(value)));
        body.append(tr);
      }
      if (model.retryInMs) performance.append(el('p', { class: 'cr-hint' }, name + ' · HTTP ' + model.pauseStatus + ' · ' +
        t('quickReplies.modelPause', { seconds: Math.ceil(model.retryInMs / 1000) })));
    }
  }
  function renderReadiness(scope) {
    const groups = commandReadiness(scope);
    const config = getConfig();
    const ai = config.aiSuggestions;
    const enabled = saving.checked && config.enabled && ai.enabled && ai.layout !== 'staticOnly'
      && ai.provider === 'compare' && ai.smartPair;
    local.append(el('h4', { class: 'cr-section-title' }, t('quickReplies.readiness.title')),
      el('p', { class: 'cr-hint' }, t('quickReplies.readiness.hint')));
    groups.forEach(({ workspaceId, rows, sampleSize }, index) => {
      const effective = resolveEffectiveAiQuickReplySettings(ai, workspaceId);
      const ready = rows.filter(row => row.ready).length;
      const summary = t('quickReplies.readiness.total', { ready, total: rows.length });
      const group = el(groups.length > 1 ? 'details' : 'div');
      if (groups.length > 1) {
        const name = workspaceLabel(workspaceId) || t('quickReplies.readiness.project', { number: index + 1 });
        group.append(el('summary', {}, name + ' · ' + summary));
      } else group.append(el('strong', {}, summary));
      const wrap = el('div', { class: 'cr-table-wrap' });
      const table = el('table', { 'aria-label': t('quickReplies.readiness.title') });
      const head = el('thead');
      const header = el('tr');
      for (const field of ['command', 'uses', 'attempts', 'accuracy', 'status']) {
        header.append(el('th', { scope: 'col' }, t('quickReplies.readiness.' + field)));
      }
      head.append(header);
      const body = el('tbody');
      for (const row of rows) {
        const active = enabled && !effective.customInstructions && (!Array.isArray(effective.modes)
          || effective.modes.includes(stepModes[row.id] || 'next'));
        const state = !learning.checked ? 'paused' : row.ready ? (active ? 'active' : 'ready')
          : row.attempts < sampleSize ? 'learning' : 'needsAi';
        const tr = el('tr', { 'data-readiness': row.id });
        tr.append(el('th', { scope: 'row' }, t('quickReplies.steps.' + row.id)),
          el('td', {}, String(row.uses)), el('td', {}, row.attempts + '/' + sampleSize),
          el('td', {}, row.attempts ? percent.format(row.correct / row.attempts) : '—'),
          el('td', {}, t('quickReplies.readiness.' + state)));
        body.append(tr);
      }
      table.append(head, body);
      wrap.append(table);
      group.append(wrap);
      local.append(group);
    });
  }

  function renderLocal() {
    learning.checked = localLearningEnabled();
    sync.disabled = !learning.checked;
    sync.checked = syncEnabled();
    saving.disabled = !learning.checked;
    saving.checked = localSavingEnabled();
    status.textContent = '';
    const scope = getScope();
    const grid = el('div', { class: 'auto-title-grid' });
    try {
      renderComparison(scope);
      const stats = replyQuality(scope);
      grid.append(metric('qualityRate', stats.rate === null ? '—' : percent.format(stats.rate)),
        metric('qualityUsed', stats.used), metric('qualityEdited', stats.edited), metric('qualitySkipped', stats.skipped));
      const modes = stats.modes.map(([mode, n]) => t('quickReplies.aiModes.' + mode) + ' (' + n + ')');
      const { week, month, declining } = replyTrends(scope);
      const format = row => row.turns ? percent.format(row.picked / row.turns) + ' (' + row.picked + '/' + row.turns + ')' : '—';
      const trends = el('div', { class: 'auto-title-grid' });
      trends.append(metric('qualityWeek', format(week)), metric('qualityMonth', format(month)));
      local.replaceChildren(grid, metric('qualityModes', modes.join(' · ') || '—'), trends,
        el('p', { class: 'cr-hint' }, t('quickReplies.qualityTrendHint')));
      const profile = personalQuality(scope);
      const matching = el('div', { class: 'auto-title-grid' });
      matching.append(metric('qualityManual', format({ turns: profile.typed, picked: profile.matched })),
        metric('qualityFirst', format({ turns: profile.turns, picked: profile.first })));
      local.append(matching, el('p', { class: 'cr-hint' }, t('quickReplies.personalHint')));
      const observation = predictionQuality(scope);
      const comparison = el('div', { class: 'auto-title-grid' });
      const rate = (picked, turns = observation.turns) => format({ picked, turns });
      comparison.append(metric('predictionLocal', rate(observation.localHits)),
        metric('predictionAi', rate(observation.aiHits)),
        metric('predictionSavings', rate(observation.skips)),
        metric('predictionAccuracy', rate(observation.skipHits, observation.skips)),
        metric('predictionLoss', observation.aiOnly));
      local.append(el('h4', { class: 'cr-section-title' }, t('quickReplies.predictionTitle')),
        comparison, el('p', { class: 'cr-hint' }, t('quickReplies.predictionHint')));
      renderReadiness(scope);
      const models = modelReplyQuality(scope);
      if (models.length) {
        local.append(el('h4', { class: 'cr-section-title' }, t('quickReplies.modelRanking')),
          el('p', { class: 'cr-hint' }, t('quickReplies.modelRankingHint')));
        const match = (rows, model) => rows.find(r => r.provider === model.provider && r.model === model.model);
        const weekly = modelReplyQuality(scope, 7);
        const monthly = modelReplyQuality(scope, 30);
        const score = row => {
          const perf = match(results, row);
          return modelScore(match(monthly, row), { averageMs: perf?.averageMs,
            averageUsd: perf?.priced ? perf.usd / perf.priced : null });
        };
        const describe = row => row ? format(row) + ' · ' + t('quickReplies.modelClicks', { count: row.clicks }) : '—';
        for (const row of models.sort((a, b) => score(b) - score(a))) {
          local.append(el('strong', {}, row.provider + ' · ' + row.model),
            el('p', {}, t('quickReplies.periodWeek') + ' ' + describe(match(weekly, row))
              + ' · ' + t('quickReplies.periodMonth') + ' ' + describe(match(monthly, row))
              + ' · ' + t('quickReplies.periodAll') + ' ' + describe(row)));
        }
      }
      if (declining) local.append(el('strong', { role: 'status' }, t('quickReplies.qualityDecline')));
    } catch {
      local.textContent = t('quickReplies.qualityUnavailable');
    }
    reset.textContent = t(scope ? 'quickReplies.qualityReset' : 'quickReplies.qualityResetAll');
  }
  let version = 0;
  async function reload() {
    renderLocal();
    const id = ++version;
    const data = await fetchJson('/api/settings/ai-quality');
    if (version !== id) return;
    modeStats = data?.modeStats || [];
    lastPair = data?.lastPair || null;
    results = data?.quickReplies || [];
    renderLocal();
    if (!data?.titles || !data?.ollama) {
      server.textContent = t('quickReplies.qualityUnavailable');
      return;
    }
    const { automatic, corrected } = data.titles;
    const { averageMs, successful, slowdown } = data.ollama;
    server.replaceChildren(
      metric('qualityTitles', automatic ? percent.format(corrected / automatic) + ' (' + corrected + '/' + automatic + ')' : '—'),
      metric('qualityTime', successful ? t('quickReplies.qualityMs', { ms: averageMs, count: successful }) : '—'));
    if (slowdown) server.append(el('strong', { role: 'status' }, t('quickReplies.qualitySlowdown', slowdown)));
  }
  reset.addEventListener('click', async () => {
    const scope = getScope();
    if (!await crConfirm(t(scope ? 'quickReplies.qualityConfirm' : 'quickReplies.qualityConfirmAll'), { danger: true })) return;
    if (getScope() !== scope) return;
    try {
      resetReplyQuality(scope);
      renderLocal();
      status.textContent = t('quickReplies.qualityCleared');
    } catch {
      status.textContent = t('quickReplies.qualityUnavailable');
    }
  });
  startSync((state, changed) => {
    syncStatus.textContent = t('quickReplies.sync.' + state);
    if (changed) renderLocal();
  });
  refresh.addEventListener('click', () => { scheduleSync(0); void reload(); });
  loadWhenShown(card, reload);
  return renderLocal;
}
