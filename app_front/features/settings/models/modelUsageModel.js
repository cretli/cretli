/**
 * DOM-free view model of the read-only "where models are used" overview in
 * Settings → Model selection. Each row names one use of a model, what applies
 * now, its scope and the single editor that owns it. A missing response or
 * value is reported as "no data", never guessed.
 */
import { t } from '../../../i18n/index.js';
import { DELEGATION_MODEL_EDITOR_TABS, summarizeReviewerPolicy } from '../delegationSettings.js';

const ROLE_RULES_TAB = 'harness-overview-roles';
const SCOUT_PROFILES_SHOWN = 3;

/**
 * @typedef {{ kind: 'global' | 'server' | 'folder' | 'per-item' | 'local', name: string }} UsageScope
 * @typedef {{ tab: string, labelKey: string }} UsageEditor
 * @typedef {{ id: string, value: string, scope: UsageScope | null, source: string, editor: UsageEditor | null, note: string }} UsageRow
 */

const key = (name) => `settings.aiUsage.${name}`;
const noData = () => t(key('noData'));

/** @returns {UsageScope} */
const scope = (kind, name = '') => ({ kind, name });

/**
 * @param {string} harness
 * @param {string} model
 * @returns {string} `harness · model`, or '' when both are empty
 */
function pair(harness, model) {
  return [harness, model].map((part) => String(part || '').trim()).filter(Boolean).join(' · ');
}

/** @param {string} folder */
function folderName(folder) {
  return String(folder || '').split(/[\\/]/).filter(Boolean).pop() || '';
}

/**
 * @param {Array<Record<string, any>> | null | undefined} overrides
 * @param {number} now
 * @returns {Array<Record<string, any>> | null} null when the list could not be read
 */
function activeOverrides(overrides, now) {
  if (!Array.isArray(overrides)) return null;
  return overrides.filter((row) => !row.revokedAt && Date.parse(row.expiresAt) > now);
}

/** @param {Array<unknown> | null} active */
function exceptionCount(active) {
  if (!active) return noData();
  return active.length ? t(key('exceptionsActive'), { count: String(active.length) }) : t(key('exceptionsNone'));
}

/** @param {Record<string, any>} data */
function newChatsRow(data) {
  const last = data.device?.lastExecutor;
  const lastText = pair(last?.harness, last?.model);
  const fallback = String(data.settings?.defaultNewChatHarness || '').trim();
  let value = noData();
  let rowScope = null;
  if (lastText) {
    value = t(key('newChatsLast'), { executor: lastText });
    rowScope = scope('local');
  } else if (fallback) {
    value = t(key('newChatsDefault'), { harness: fallback });
    rowScope = scope('global');
  }
  return { id: 'newChats', value, scope: rowScope, editor: { tab: 'harness', labelKey: 'editDefaultHarness' } };
}

/**
 * Reviewer policy of one subject, with the configured members spelled out.
 *
 * @param {Record<string, any> | null | undefined} delegation
 * @param {'plan' | 'code'} subject
 */
function reviewValue(delegation, subject) {
  const entry = delegation?.reviewerPolicy?.[subject];
  if (!entry) return noData();
  const members = (entry.members || []).map((member) => pair(member.harness, member.model)).filter(Boolean);
  const summary = summarizeReviewerPolicy(subject, entry);
  return entry.selection === 'fixed_pair' && members.length ? `${summary} (${members.join(' + ')})` : summary;
}

/** Scope of a delegation field as the API declares it; null when it does not. */
function delegationScope(data, field) {
  const declared = data.delegation?.scope?.[field];
  if (declared === 'server') return scope('server');
  if (declared === 'workspace') return scope('folder', folderName(data.folder) || noData());
  return null;
}

/** @param {Record<string, any>} data */
function reviewRows(data) {
  const editor = { tab: DELEGATION_MODEL_EDITOR_TABS.review, labelKey: 'editDelegationReview' };
  /** @type {Array<{ id: string, value: string, scope: UsageScope | null, editor: UsageEditor }>} */
  const rows = ['plan', 'code'].map((subject) => ({
    id: subject === 'plan' ? 'reviewPlan' : 'reviewCode',
    value: reviewValue(data.delegation, /** @type {'plan' | 'code'} */ (subject)),
    scope: delegationScope(data, 'reviewer_policy'),
    editor,
  }));
  const policy = data.delegation?.reviewerPolicy;
  const sessions = ['plan', 'code']
    .filter((subject) => policy?.[subject])
    .map((subject) => `${t(`settings.reviewerSubject_${subject}`)}: ${t(`settings.reviewerSummarySession_${policy[subject].session || 'fresh'}`)}`);
  return rows.concat({
    id: 'reviewSessions',
    value: sessions.join('; ') || noData(),
    scope: delegationScope(data, 'reviewer_policy'),
    editor: { tab: DELEGATION_MODEL_EDITOR_TABS.sessions, labelKey: 'editDelegationSessions' },
  });
}

/** @param {Record<string, any>} data */
function orchestratorValue(data) {
  const policy = data.watcher?.policy;
  if (!policy) return noData();
  return pair(policy.orchestrator?.harness, policy.orchestrator?.model) || t(key('orchestratorAuto'));
}

/** @param {Record<string, any>} data */
function scoutValue(data) {
  if (!Array.isArray(data.scouts)) return noData();
  const profiles = data.scouts.filter((profile) => !profile.archivedAt);
  if (!profiles.length) return t(key('scoutNone'));
  const shown = profiles.slice(0, SCOUT_PROFILES_SHOWN).map((profile) => (
    `${profile.name || profile.scoutId || '?'}: ${pair(profile.executor?.harness, profile.executor?.model) || t(key('automatic'))}`
  ));
  if (profiles.length > shown.length) shown.push(`+${profiles.length - shown.length}`);
  return shown.join('; ');
}

/** @param {Record<string, any>} data */
function titlesValue(data) {
  const titles = data.titles;
  const effective = pair(titles?.effective?.provider, titles?.effective?.model);
  if (!effective) return noData();
  return (titles.selected?.provider || 'auto') === 'auto' ? `${t(key('automatic'))} → ${effective}` : effective;
}

/** @param {Record<string, any>} data */
function quickRepliesValue(data) {
  const ai = data.settings?.chatQuickReplies?.aiSuggestions;
  if (!ai) return noData();
  if (ai.enabled === false) return t(key('off'));
  if (ai.provider === 'inherit') return t(key('quickRepliesInherit'));
  if (ai.provider === 'auto') return t(key('automatic'));
  return pair(ai.provider, ai.model) || noData();
}

/** @param {Record<string, any>} data */
function advisorValue(data) {
  const broker = data.settings?.approvalBroker;
  if (!broker) return noData();
  if (!broker.advisor?.enabled) return t(key('off'));
  return String(broker.advisor.model || '').trim() || noData();
}

/** @param {Record<string, any>} data */
function dictationRow(data) {
  const device = data.device?.dictation;
  const global = data.settings?.dictationEngine;
  const engine = device || global;
  return {
    id: 'dictation',
    value: engine ? t(key(engine === 'crejtvoice' ? 'dictationCrejt' : 'dictationBrowser')) : noData(),
    scope: device ? scope('local') : global ? scope('global') : null,
    editor: { tab: 'interface-voice', labelKey: 'editVoiceDefault' },
  };
}

/** @param {Record<string, any>} data */
function deviceVoiceRows(data) {
  const device = data.device || {};
  return [
    { id: 'liveVoice', value: pair(device.realtimeProvider, device.realtimeVoice) || noData() },
    { id: 'readAloud', value: pair(device.ttsEngine, device.ttsVoice) || noData() },
  ].map((row) => ({ ...row, scope: scope('local'), editor: null }));
}

/**
 * Rows of the overview. `source` and `note` come from the row id: `source_<id>`
 * says where the value comes from and when a change applies, `note_<id>` stands
 * in for the link when the editor is not a Settings page.
 *
 * @param {Record<string, any>} data responses of the existing read endpoints; null = not available
 * @param {{ now?: number }} [options]
 * @returns {UsageRow[]}
 */
export function buildModelUsageRows(data, { now = Date.now() } = {}) {
  const folder = folderName(data.folder);
  const folderScope = () => scope('folder', folder || noData());
  const rules = { tab: ROLE_RULES_TAB, labelKey: 'editRoleRules' };
  const rows = [
    newChatsRow(data),
    { id: 'runningChat', value: t(key('runningChatValue')), scope: scope('per-item'), editor: null },
    {
      id: 'roleRules',
      value: `${t(key('roleRulesValue'))} ${exceptionCount(activeOverrides(data.globalOverrides, now))}`,
      scope: scope('global'),
      editor: rules,
    },
    {
      id: 'folderExceptions',
      value: exceptionCount(activeOverrides(data.folderOverrides, now)),
      scope: folderScope(),
      editor: { tab: 'watcher-settings', labelKey: 'editWatcherSettings' },
    },
    ...reviewRows(data),
    { id: 'manualTask', value: t(key('manualTaskValue')), scope: scope('per-item'), editor: null },
    { id: 'orchestrator', value: orchestratorValue(data), scope: folderScope(), editor: { tab: 'watcher-settings', labelKey: 'editWatcherSettings' } },
    { id: 'scout', value: scoutValue(data), scope: folderScope(), editor: { tab: 'watcher-scout', labelKey: 'editScout' } },
    { id: 'operator', value: t(key('operatorValue')), scope: folderScope(), editor: rules },
    { id: 'titles', value: titlesValue(data), scope: scope('global'), editor: { tab: 'chat-titles', labelKey: 'editTitles' } },
    { id: 'quickReplies', value: quickRepliesValue(data), scope: scope('global'), editor: { tab: 'chat-quick-replies', labelKey: 'editQuickReplies' } },
    { id: 'approvalAdvisor', value: advisorValue(data), scope: scope('global'), editor: { tab: 'harness-opencode-approvals', labelKey: 'editAdvisor' } },
    ...deviceVoiceRows(data),
    dictationRow(data),
  ];
  const withoutEditor = new Set(['runningChat', 'manualTask', 'liveVoice', 'readAloud']);
  return rows.map((row) => ({
    ...row,
    source: t(key(`source_${row.id}`)),
    note: withoutEditor.has(row.id) ? t(key(`note_${row.id}`)) : '',
  }));
}

/**
 * Active picker exceptions, global and of the current folder. `missing` names
 * the lists that could not be read.
 *
 * @param {Record<string, any>} data
 * @param {{ now?: number }} [options]
 */
export function buildModelExceptions(data, { now = Date.now() } = {}) {
  const items = [];
  const missing = [];
  for (const [list, itemScope] of [
    [data.globalOverrides, scope('global')],
    [data.folderOverrides, scope('folder', folderName(data.folder) || noData())],
  ]) {
    const active = activeOverrides(list, now);
    if (!active) {
      missing.push(itemScope);
      continue;
    }
    for (const row of active) {
      items.push({
        scope: itemScope,
        action: String(row.action || ''),
        target: [row.targetHarness, row.targetModel, row.targetRole].filter(Boolean).join(' · ') || noData(),
        reason: String(row.reason || '') || noData(),
        expiresAt: String(row.expiresAt || ''),
      });
    }
  }
  return { items, missing };
}
