/** Shared limits and helpers for quick replies (global, per-workspace, and AI suggestions). */
export const QUICK_REPLIES_MAX_COUNT = 20;
export const QUICK_REPLY_MAX_LENGTH = 500;
export const QUICK_REPLIES_MAX_WORKSPACES = 100;
export const QUICK_REPLY_WORKSPACE_KEY_MAX_LENGTH = 500;
/** Upper bound of the configurable AI suggestion count (`aiSuggestions.count`). */
export const QUICK_REPLY_AI_MAX_COUNT = 6;
export const QUICK_REPLY_AI_MIN_COUNT = 2;
export const QUICK_REPLY_AI_DEFAULT_COUNT = 4;
export const QUICK_REPLY_AI_MAX_LENGTH = 80;
/** Max length of the inserted `text` of an AI suggestion in the `prompt` form (a full message). */
export const QUICK_REPLY_AI_PROMPT_TEXT_MAX_LENGTH = 500;
/** Max length of the user's custom instructions for AI suggestions. */
export const QUICK_REPLY_AI_INSTRUCTIONS_MAX_LENGTH = 500;
/** Max length of the chip label of an AI suggestion (the inserted `text` may be longer). */
export const QUICK_REPLY_AI_LABEL_MAX_LENGTH = 40;
/** Max length of the short "why this suggestion" basis of an AI suggestion. */
export const QUICK_REPLY_AI_BASIS_MAX_LENGTH = 80;
/** Suggestion modes; `answer` is the fallback for legacy and unknown modes. */
export const QUICK_REPLY_AI_MODES = Object.freeze(['answer', 'next', 'verify', 'idea', 'question']);
export const QUICK_REPLY_SUMMARY_MODES = Object.freeze(['off', 'on_title_change', 'every_turn']);
/** `rows`: AI row above the static row; `single`: one row, static first, AI last; `staticOnly`: no AI row. */
export const QUICK_REPLY_AI_LAYOUTS = Object.freeze(['rows', 'single', 'staticOnly']);
/** `chip`: short reply; `prompt`: short label plus a full message as `text`. */
export const QUICK_REPLY_AI_FORMS = Object.freeze(['chip', 'prompt']);
/** `mine` uses the user's frequent replies as style examples. */
export const QUICK_REPLY_AI_TONES = Object.freeze(['neutral', 'concise', 'mine']);
/** `last`: last assistant output only; `tail`: history tail; `tailSummary`: tail plus stored chat summaries. */
export const QUICK_REPLY_AI_CONTEXTS = Object.freeze(['last', 'tail', 'tailSummary']);
/**
 * Suggestion mode of action proposals built on workspace capabilities (skills, docs, todos).
 * It is not one of `QUICK_REPLY_AI_MODES`: actions are switched on by `aiSuggestions.actions`.
 */
export const QUICK_REPLY_AI_ACTION_MODE = 'action';
/** Action types; a click inserts text, registers a skill, opens a file or opens completion check. */
export const QUICK_REPLY_AI_ACTION_TYPES = Object.freeze(['run_skill', 'open_skill', 'update_docs', 'update_skill', 'create_todo', 'archive_chat', 'restart_server', 'integrate_todo']);

function validComparison(rows) {
  return Array.isArray(rows) && rows.length > 0 && rows.length <= 16
    && new Set(rows.map(row => row?.provider)).size === rows.length
    && rows.every(row => typeof row?.provider === 'string' && PROVIDER_ID_RE.test(row.provider)
      && !['auto', 'inherit', 'compare'].includes(row.provider)
      && typeof row.model === 'string' && row.model.length <= 200 && !/[\r\n]/.test(row.model));
}

const PROVIDER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Normalize a workspace identifier used as a key in `workspaceReplies`.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeQuickReplyWorkspaceKey(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > QUICK_REPLY_WORKSPACE_KEY_MAX_LENGTH || /[\r\n]/.test(trimmed)) return '';
  return trimmed;
}

/**
 * @param {unknown} raw
 * @returns {string[] | null}
 */
function sanitizeRepliesArray(raw) {
  if (!Array.isArray(raw)) return null;
  return raw
    .filter((reply) => typeof reply === 'string' && reply.trim())
    .map((reply) => reply.trim())
    .slice(0, QUICK_REPLIES_MAX_COUNT);
}

/**
 * @typedef {'auto' | Array<'answer' | 'next' | 'verify' | 'idea' | 'question'>} QuickReplyAiModesSetting
 * @typedef {{ modes?: QuickReplyAiModesSetting, customInstructions?: string }} QuickReplyAiWorkspaceOverride
 * @typedef {'run_skill' | 'open_skill' | 'update_docs' | 'update_skill' | 'create_todo' | 'archive_chat' | 'restart_server' | 'integrate_todo'} QuickReplyAiActionType
 * @typedef {{ enabled: boolean, types: QuickReplyAiActionType[], includeSkillCatalog: boolean }} QuickReplyAiActionsSettings
 * @typedef {{
 *   enabled: boolean,
 *   provider: string,
 *   economy?: boolean, adaptive?: boolean, autoStrategy?: boolean, smartPair?: boolean,
 *   comparison?: Array<{ provider: string, model: string }>,
 *   model: string,
 *   learnFromHistory: boolean,
 *   summaryMode: 'off' | 'on_title_change' | 'every_turn',
 *   layout: 'rows' | 'single' | 'staticOnly',
 *   modes: QuickReplyAiModesSetting,
 *   count: number,
 *   form: 'chip' | 'prompt',
 *   tone: 'neutral' | 'concise' | 'mine',
 *   fixTypos: boolean,
 *   context: 'last' | 'tail' | 'tailSummary',
 *   customInstructions: string,
 *   actions: QuickReplyAiActionsSettings,
 *   workspaceAi: Record<string, QuickReplyAiWorkspaceOverride>,
 * }} QuickReplyAiSettings
 */

/**
 * Normalize `aiSuggestions.actions`: off by default, all types, skill catalog included.
 * An empty or invalid type list falls back to all types.
 *
 * @param {unknown} raw
 * @returns {QuickReplyAiActionsSettings}
 */
export function normalizeAiActionsSettings(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? /** @type {Record<string, unknown>} */ (raw) : {};
  /** @type {QuickReplyAiActionType[]} */
  const types = [];
  if (Array.isArray(src.types)) {
    for (const type of QUICK_REPLY_AI_ACTION_TYPES) {
      if (src.types.includes(type)) types.push(/** @type {QuickReplyAiActionType} */ (type));
    }
  }
  return {
    enabled: src.enabled === true,
    types: types.length ? types : /** @type {QuickReplyAiActionType[]} */ ([...QUICK_REPLY_AI_ACTION_TYPES]),
    includeSkillCatalog: src.includeSkillCatalog !== false,
  };
}

/**
 * Normalize a modes setting: `'auto'` or a deduplicated list of known modes; anything else is `'auto'`.
 *
 * @param {unknown} raw
 * @returns {QuickReplyAiModesSetting}
 */
function normalizeAiModesSetting(raw) {
  if (!Array.isArray(raw)) return 'auto';
  const out = [];
  for (const mode of raw) {
    if (typeof mode === 'string' && QUICK_REPLY_AI_MODES.includes(mode) && !out.includes(mode)) out.push(mode);
  }
  return out.length ? /** @type {any} */ (out) : 'auto';
}

/**
 * @param {unknown} raw
 * @returns {string}
 */
function normalizeAiInstructions(raw) {
  return typeof raw === 'string' ? raw.trim().slice(0, QUICK_REPLY_AI_INSTRUCTIONS_MAX_LENGTH) : '';
}

/**
 * @param {unknown} raw
 * @returns {QuickReplyAiWorkspaceOverride | null} null when the entry overrides nothing
 */
function normalizeAiWorkspaceOverride(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const src = /** @type {Record<string, unknown>} */ (raw);
  /** @type {QuickReplyAiWorkspaceOverride} */
  const out = {};
  if (Object.hasOwn(src, 'modes') && (src.modes === 'auto' || Array.isArray(src.modes))) {
    out.modes = normalizeAiModesSetting(src.modes);
  }
  if (Object.hasOwn(src, 'customInstructions') && typeof src.customInstructions === 'string') {
    out.customInstructions = normalizeAiInstructions(src.customInstructions);
  }
  return Object.keys(out).length ? out : null;
}

/**
 * @param {unknown} raw
 * @returns {Record<string, QuickReplyAiWorkspaceOverride>}
 */
function sanitizeWorkspaceAi(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  /** @type {Record<string, QuickReplyAiWorkspaceOverride>} */
  const out = {};
  let count = 0;
  for (const [rawKey, value] of Object.entries(raw)) {
    if (count >= QUICK_REPLIES_MAX_WORKSPACES) break;
    const key = normalizeQuickReplyWorkspaceKey(rawKey);
    const entry = key ? normalizeAiWorkspaceOverride(value) : null;
    if (!entry) continue;
    out[key] = entry;
    count += 1;
  }
  return out;
}

/**
 * Normalize `chatQuickReplies.aiSuggestions`. Fields missing in older settings get the defaults
 * that reproduce the previous behaviour (two rows, auto modes, 4 chips, history tail).
 *
 * @param {unknown} raw
 * @returns {QuickReplyAiSettings}
 */
export function getChatQuickRepliesAiSettings(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? /** @type {Record<string, any>} */ (raw) : {};
  const provider = typeof src.provider === 'string' && PROVIDER_ID_RE.test(src.provider.trim())
    ? src.provider.trim()
    : 'inherit';
  const model = typeof src.model === 'string' ? src.model.trim().slice(0, 200) : '';
  const summaryMode = typeof src.summaryMode === 'string' && QUICK_REPLY_SUMMARY_MODES.includes(src.summaryMode)
    ? /** @type {'off' | 'on_title_change' | 'every_turn'} */ (src.summaryMode)
    : 'on_title_change';
  const learnFromHistory = src.learnFromHistory !== false;
  const pick = (value, allowed, fallback) => (typeof value === 'string' && allowed.includes(value) ? value : fallback);
  const count = Number.isInteger(src.count)
    ? Math.min(QUICK_REPLY_AI_MAX_COUNT, Math.max(QUICK_REPLY_AI_MIN_COUNT, src.count))
    : QUICK_REPLY_AI_DEFAULT_COUNT;
  return {
    enabled: src.enabled === true,
    provider,
    ...(src.autoStrategy === true ? { autoStrategy: true, smartPair: true } : {}),
    ...(src.autoStrategy !== true && src.adaptive === true && src.economy !== true ? { adaptive: true, smartPair: true } : {}),
    ...(src.smartPair === true ? { smartPair: true } : {}),
    ...(src.autoStrategy !== true && src.economy === true ? { economy: true } : {}),
    ...(validComparison(src.comparison) ? { comparison: src.comparison.map(({ provider, model }) => ({ provider, model })) } : {}),
    model,
    learnFromHistory,
    summaryMode,
    layout: pick(src.layout, QUICK_REPLY_AI_LAYOUTS, 'rows'),
    modes: src.modes === 'auto' ? 'auto' : normalizeAiModesSetting(src.modes),
    count,
    form: pick(src.form, QUICK_REPLY_AI_FORMS, 'chip'),
    // Older settings only had `learnFromHistory`; it decides the default tone.
    tone: pick(src.tone, QUICK_REPLY_AI_TONES, learnFromHistory ? 'mine' : 'neutral'),
    // On by default: dictation and typing slips in the user's history must not be echoed back.
    fixTypos: src.fixTypos !== false,
    context: pick(src.context, QUICK_REPLY_AI_CONTEXTS, 'tail'),
    customInstructions: normalizeAiInstructions(src.customInstructions),
    actions: normalizeAiActionsSettings(src.actions),
    workspaceAi: sanitizeWorkspaceAi(src.workspaceAi),
  };
}

/**
 * Workspace keys tried for a chat or scope, most specific first.
 *
 * @param {string | { workspaceId?: string, workspaceFile?: string, workspaceFolder?: string } | null | undefined} scope
 * @returns {string[]}
 */
function workspaceScopeCandidates(scope) {
  const candidates = [];
  if (typeof scope === 'string') {
    candidates.push(scope);
  } else if (scope && typeof scope === 'object') {
    if (scope.workspaceId) candidates.push(scope.workspaceId);
    if (scope.workspaceFile) candidates.push(scope.workspaceFile);
    if (scope.workspaceFolder) candidates.push(scope.workspaceFolder);
  }
  return candidates.map((key) => normalizeQuickReplyWorkspaceKey(key)).filter(Boolean);
}

/**
 * Effective AI settings for a chat: the global settings with the workspace override applied.
 * A workspace override replaces only `modes` and `customInstructions`.
 *
 * @param {QuickReplyAiSettings} ai normalized settings
 * @param {string | { workspaceId?: string, workspaceFile?: string, workspaceFolder?: string } | null | undefined} scope
 * @returns {Omit<QuickReplyAiSettings, 'workspaceAi'> & { workspaceKey: string }}
 */
export function resolveEffectiveAiQuickReplySettings(ai, scope) {
  const { workspaceAi = {}, ...base } = ai || getChatQuickRepliesAiSettings({});
  for (const key of workspaceScopeCandidates(scope)) {
    const override = workspaceAi[key];
    if (!override) continue;
    return {
      ...base,
      ...(override.modes !== undefined ? { modes: override.modes } : {}),
      ...(override.customInstructions !== undefined ? { customInstructions: override.customInstructions } : {}),
      workspaceKey: key,
    };
  }
  return { ...base, workspaceKey: '' };
}

/**
 * @param {unknown} raw
 * @returns {Record<string, string[]>}
 */
function sanitizeWorkspaceReplies(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  /** @type {Record<string, string[]>} */
  const out = {};
  let count = 0;
  for (const [rawKey, value] of Object.entries(raw)) {
    if (count >= QUICK_REPLIES_MAX_WORKSPACES) break;
    const key = normalizeQuickReplyWorkspaceKey(rawKey);
    if (!key || !Array.isArray(value)) continue;
    const list = sanitizeRepliesArray(value);
    if (!list) continue;
    out[key] = list;
    count += 1;
  }
  return out;
}

/** Null keeps localized defaults; an empty array deliberately hides all replies. */
export function getChatQuickRepliesSettings(settings = {}) {
  const raw = settings?.chatQuickReplies;
  return {
    enabled: raw?.enabled !== false,
    sendImmediately: raw?.sendImmediately === true,
    replies: sanitizeRepliesArray(raw?.replies),
    workspaceReplies: sanitizeWorkspaceReplies(raw?.workspaceReplies),
    aiSuggestions: getChatQuickRepliesAiSettings(raw?.aiSuggestions),
  };
}

/** Validate before saving so oversized lists are never silently truncated. */
export function isValidQuickRepliesList(replies) {
  return replies === null || (Array.isArray(replies)
    && replies.length <= QUICK_REPLIES_MAX_COUNT
    && replies.every((reply) => typeof reply === 'string'
      && reply.trim().length > 0 && reply.length <= QUICK_REPLY_MAX_LENGTH && !/[\r\n]/.test(reply)));
}

/**
 * Validate per-workspace reply overrides. A value of `null` removes the override on patch.
 *
 * @param {unknown} map
 * @returns {boolean}
 */
export function isValidWorkspaceQuickRepliesMap(map) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return false;
  const entries = Object.entries(map);
  if (entries.length > QUICK_REPLIES_MAX_WORKSPACES) return false;
  for (const [rawKey, value] of entries) {
    if (!normalizeQuickReplyWorkspaceKey(rawKey)) return false;
    if (!isValidQuickRepliesList(value)) return false;
  }
  return true;
}

/**
 * Validate the `aiSuggestions` sub-object on settings patch.
 *
 * @param {unknown} raw
 * @returns {boolean}
 */
export function isValidAiQuickRepliesSettings(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const obj = /** @type {Record<string, any>} */ (raw);
  if (Object.hasOwn(obj, 'enabled') && typeof obj.enabled !== 'boolean') return false;
  if (Object.hasOwn(obj, 'learnFromHistory') && typeof obj.learnFromHistory !== 'boolean') return false;
  if (Object.hasOwn(obj, 'fixTypos') && typeof obj.fixTypos !== 'boolean') return false;
  if (Object.hasOwn(obj, 'smartPair') && typeof obj.smartPair !== 'boolean') return false;
  if (Object.hasOwn(obj, 'autoStrategy') && typeof obj.autoStrategy !== 'boolean') return false;
  if (Object.hasOwn(obj, 'adaptive') && typeof obj.adaptive !== 'boolean') return false;
  if (Object.hasOwn(obj, 'economy') && typeof obj.economy !== 'boolean') return false;
  if (Object.hasOwn(obj, 'comparison') && obj.comparison !== null && !validComparison(obj.comparison)) return false;
  if (Object.hasOwn(obj, 'provider')) {
    if (typeof obj.provider !== 'string' || !PROVIDER_ID_RE.test(obj.provider.trim())) return false;
  }
  if (Object.hasOwn(obj, 'model')) {
    if (typeof obj.model !== 'string' || obj.model.length > 200 || /[\r\n]/.test(obj.model)) return false;
  }
  if (Object.hasOwn(obj, 'summaryMode')) {
    if (typeof obj.summaryMode !== 'string' || !QUICK_REPLY_SUMMARY_MODES.includes(obj.summaryMode)) return false;
  }
  const oneOf = (key, allowed) => !Object.hasOwn(obj, key) || (typeof obj[key] === 'string' && allowed.includes(obj[key]));
  if (!oneOf('layout', QUICK_REPLY_AI_LAYOUTS) || !oneOf('form', QUICK_REPLY_AI_FORMS)
    || !oneOf('tone', QUICK_REPLY_AI_TONES) || !oneOf('context', QUICK_REPLY_AI_CONTEXTS)) return false;
  if (Object.hasOwn(obj, 'count')) {
    if (!Number.isInteger(obj.count) || obj.count < QUICK_REPLY_AI_MIN_COUNT || obj.count > QUICK_REPLY_AI_MAX_COUNT) return false;
  }
  if (Object.hasOwn(obj, 'modes') && !isValidAiModesSetting(obj.modes)) return false;
  if (Object.hasOwn(obj, 'customInstructions') && !isValidAiInstructions(obj.customInstructions)) return false;
  if (Object.hasOwn(obj, 'workspaceAi') && !isValidWorkspaceAiMap(obj.workspaceAi)) return false;
  if (Object.hasOwn(obj, 'actions') && !isValidAiActionsSettings(obj.actions)) return false;
  return true;
}

/**
 * Validate an `actions` patch: booleans for `enabled` / `includeSkillCatalog` and a non-empty
 * list of known, distinct action types. Unknown keys are refused.
 *
 * @param {unknown} raw
 * @returns {boolean}
 */
export function isValidAiActionsSettings(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const obj = /** @type {Record<string, unknown>} */ (raw);
  for (const key of Object.keys(obj)) {
    if (key !== 'enabled' && key !== 'types' && key !== 'includeSkillCatalog') return false;
  }
  if (Object.hasOwn(obj, 'enabled') && typeof obj.enabled !== 'boolean') return false;
  if (Object.hasOwn(obj, 'includeSkillCatalog') && typeof obj.includeSkillCatalog !== 'boolean') return false;
  if (Object.hasOwn(obj, 'types')) {
    const types = obj.types;
    if (!Array.isArray(types) || !types.length || types.length > QUICK_REPLY_AI_ACTION_TYPES.length
      || new Set(types).size !== types.length
      || !types.every((type) => typeof type === 'string' && QUICK_REPLY_AI_ACTION_TYPES.includes(type))) return false;
  }
  return true;
}

/**
 * `'auto'` or a non-empty list of known, distinct modes.
 *
 * @param {unknown} modes
 * @returns {boolean}
 */
function isValidAiModesSetting(modes) {
  if (modes === 'auto') return true;
  return Array.isArray(modes)
    && modes.length > 0
    && modes.length <= QUICK_REPLY_AI_MODES.length
    && new Set(modes).size === modes.length
    && modes.every((mode) => typeof mode === 'string' && QUICK_REPLY_AI_MODES.includes(mode));
}

/**
 * @param {unknown} text
 * @returns {boolean}
 */
function isValidAiInstructions(text) {
  return typeof text === 'string' && text.length <= QUICK_REPLY_AI_INSTRUCTIONS_MAX_LENGTH;
}

/**
 * Validate per-workspace AI overrides. A value of `null` removes the override on patch; an
 * object may set only `modes` and `customInstructions`.
 *
 * @param {unknown} map
 * @returns {boolean}
 */
export function isValidWorkspaceAiMap(map) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return false;
  const entries = Object.entries(map);
  if (entries.length > QUICK_REPLIES_MAX_WORKSPACES) return false;
  for (const [rawKey, value] of entries) {
    if (!normalizeQuickReplyWorkspaceKey(rawKey)) return false;
    if (value === null) continue;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    for (const key of Object.keys(value)) {
      if (key !== 'modes' && key !== 'customInstructions') return false;
    }
    if (Object.hasOwn(value, 'modes') && !isValidAiModesSetting(value.modes)) return false;
    if (Object.hasOwn(value, 'customInstructions') && !isValidAiInstructions(value.customInstructions)) return false;
  }
  return true;
}

/**
 * Validate a `chatQuickReplies` patch payload.
 *
 * @param {unknown} incoming
 * @returns {boolean}
 */
export function isValidChatQuickRepliesPatch(incoming) {
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) return false;
  const obj = /** @type {Record<string, any>} */ (incoming);
  if (Object.hasOwn(obj, 'enabled') && typeof obj.enabled !== 'boolean') return false;
  if (Object.hasOwn(obj, 'sendImmediately') && typeof obj.sendImmediately !== 'boolean') return false;
  if (Object.hasOwn(obj, 'replies') && !isValidQuickRepliesList(obj.replies)) return false;
  if (Object.hasOwn(obj, 'workspaceReplies') && !isValidWorkspaceQuickRepliesMap(obj.workspaceReplies)) return false;
  if (Object.hasOwn(obj, 'aiSuggestions') && !isValidAiQuickRepliesSettings(obj.aiSuggestions)) return false;
  return true;
}

/**
 * Merge a validated patch onto the current normalized settings.
 * Entries in `incoming.workspaceReplies` set to `null` remove that workspace's override.
 *
 * @param {ReturnType<typeof getChatQuickRepliesSettings>} current
 * @param {Record<string, any>} incoming
 */
export function mergeChatQuickRepliesSettings(current, incoming) {
  const nextWorkspaceReplies = { ...(current.workspaceReplies || {}) };
  if (incoming && Object.hasOwn(incoming, 'workspaceReplies') && incoming.workspaceReplies) {
    for (const [rawKey, value] of Object.entries(incoming.workspaceReplies)) {
      const key = normalizeQuickReplyWorkspaceKey(rawKey);
      if (!key) continue;
      if (value === null) delete nextWorkspaceReplies[key];
      else if (Array.isArray(value)) nextWorkspaceReplies[key] = sanitizeRepliesArray(value) || [];
    }
  }
  const nextAi = incoming && Object.hasOwn(incoming, 'aiSuggestions')
    ? mergeAiQuickRepliesSettings(current.aiSuggestions, incoming.aiSuggestions)
    : current.aiSuggestions;
  return getChatQuickRepliesSettings({
    chatQuickReplies: {
      ...current,
      ...incoming,
      workspaceReplies: nextWorkspaceReplies,
      aiSuggestions: nextAi,
    },
  });
}

/**
 * Merge an `aiSuggestions` patch. `workspaceAi` entries are merged per workspace key: `null`
 * removes that workspace's override, an object replaces it.
 *
 * @param {QuickReplyAiSettings | undefined} current
 * @param {Record<string, any>} incoming
 * @returns {Record<string, any>}
 */
function mergeAiQuickRepliesSettings(current, incoming) {
  const base = current || getChatQuickRepliesAiSettings({});
  const nextWorkspaceAi = { ...(base.workspaceAi || {}) };
  if (incoming && Object.hasOwn(incoming, 'workspaceAi') && incoming.workspaceAi) {
    for (const [rawKey, value] of Object.entries(incoming.workspaceAi)) {
      const key = normalizeQuickReplyWorkspaceKey(rawKey);
      if (!key) continue;
      const entry = value === null ? null : normalizeAiWorkspaceOverride(value);
      if (entry) nextWorkspaceAi[key] = entry;
      else delete nextWorkspaceAi[key];
    }
  }
  // `actions` is merged per field, so a patch of one flag keeps the other ones.
  const nextActions = incoming && Object.hasOwn(incoming, 'actions') && incoming.actions
    ? normalizeAiActionsSettings({ ...(base.actions || normalizeAiActionsSettings({})), ...incoming.actions })
    : (base.actions || normalizeAiActionsSettings({}));
  return { ...base, ...incoming, actions: nextActions, workspaceAi: nextWorkspaceAi };
}

/**
 * Resolve static quick replies for a chat (or workspace scope), falling back to global replies.
 *
 * @param {ReturnType<typeof getChatQuickRepliesSettings>} config
 * @param {string | { workspaceId?: string, workspaceFile?: string, workspaceFolder?: string } | null | undefined} scope
 * @param {string[]} defaultReplies
 * @returns {string[]}
 */
export function resolveStaticQuickReplies(config, scope, defaultReplies = []) {
  if (!config?.enabled) return [];
  const overrides = config.workspaceReplies || {};
  for (const key of workspaceScopeCandidates(scope)) {
    if (Array.isArray(overrides[key])) {
      return [...overrides[key]];
    }
  }
  return [...(config.replies ?? defaultReplies)];
}

/**
 * Combine contextual AI suggestions (first) with static replies, deduplicating case-insensitively.
 *
 * @param {string[]} aiSuggestions
 * @param {string[]} staticReplies
 * @returns {Array<{ text: string, source: 'ai' | 'static' }>}
 */
export function mergeQuickRepliesWithAi(aiSuggestions = [], staticReplies = []) {
  /** @type {Array<{ text: string, source: 'ai' | 'static' }>} */
  const out = [];
  const seen = new Set();
  const push = (raw, source) => {
    const text = typeof raw === 'string' ? raw.trim() : '';
    if (!text) return;
    const norm = text.toLowerCase();
    if (seen.has(norm)) return;
    seen.add(norm);
    out.push({ text, source });
  };
  for (const item of (Array.isArray(aiSuggestions) ? aiSuggestions : []).slice(0, QUICK_REPLY_AI_DEFAULT_COUNT)) {
    push(item, 'ai');
  }
  for (const item of Array.isArray(staticReplies) ? staticReplies : []) {
    push(item, 'static');
  }
  return out;
}
