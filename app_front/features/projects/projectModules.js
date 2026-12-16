/**
 * Pure draft helpers and REST wrappers for project modules and discovery.
 */

import { cretliApiFetch } from '../../lib/cretliApiRequest.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

export const MODULE_CAPABILITIES = Object.freeze([
  'android',
  'web',
  'firmware',
  'backend',
  'dotnet',
  'linux',
  'library',
  'other',
]);

export const RUN_PROFILE_KINDS = Object.freeze([
  'dev',
  'build',
  'test',
  'lint',
  'e2e',
  'run',
  'logs',
  'flash',
  'other',
]);

const KNOWN_MODULE_ERRORS = new Set([
  'modulePathOutsideRepo',
  'modulePathMissing',
  'moduleIdTaken',
  'moduleNotFound',
  'projectInvalid',
  'projectSecretRejected',
  'projectNotFound',
  'projectStorageUnavailable',
]);

/**
 * Map a server error response to an i18n key under `projects.errors.*`.
 * @param {any} body
 * @returns {string}
 */
export function moduleErrorKey(body) {
  const code = String(body?.error || '');
  if (KNOWN_MODULE_ERRORS.has(code)) return `projects.errors.${code}`;
  return 'projects.errors.projectStorageUnavailable';
}

/**
 * @param {string} [defaultRepoFolder]
 */
export function emptyModuleDraft(defaultRepoFolder = '') {
  return {
    mode: 'add',
    originalId: '',
    id: '',
    name: '',
    repoFolder: defaultRepoFolder || '',
    relativePath: '.',
    capabilities: ['web'],
    runProfiles: [],
    web: null,
    evidence: [],
    notes: '',
  };
}

/** @param {any} candidate */
export function candidateToModuleDraft(candidate) {
  return {
    mode: 'candidate',
    originalId: '',
    id: String(candidate?.suggestedId || ''),
    name: String(candidate?.suggestedName || ''),
    repoFolder: String(candidate?.repoFolder || ''),
    relativePath: String(candidate?.relativePath || '.'),
    capabilities: Array.isArray(candidate?.capabilities) && candidate.capabilities.length
      ? [...candidate.capabilities]
      : [String(candidate?.capability || 'other')],
    runProfiles: Array.isArray(candidate?.runProfiles)
      ? candidate.runProfiles.map((p) => ({
        id: String(p.id || ''),
        label: String(p.label || ''),
        kind: String(p.kind || 'run'),
        command: String(p.command || ''),
        target: String(p.target || ''),
        ...profileExecutionFields(p),
      }))
      : [],
    web: null,
    evidence: Array.isArray(candidate?.evidence) ? [...candidate.evidence] : [],
    notes: '',
  };
}

/** @param {any} mod */
export function moduleToDraft(mod) {
  return {
    mode: 'edit',
    originalId: String(mod?.id || ''),
    id: String(mod?.id || ''),
    name: String(mod?.name || ''),
    repoFolder: String(mod?.repoFolder || ''),
    relativePath: String(mod?.relativePath || '.'),
    capabilities: Array.isArray(mod?.capabilities) && mod.capabilities.length ? [...mod.capabilities] : ['other'],
    runProfiles: Array.isArray(mod?.runProfiles)
      ? mod.runProfiles.map((p) => ({
        id: String(p.id || ''),
        label: String(p.label || ''),
        kind: String(p.kind || 'run'),
        command: String(p.command || ''),
        target: String(p.target || ''),
        ...profileExecutionFields(p),
      }))
      : [],
    ...Object.fromEntries(['languages', 'platforms'].filter(key => mod?.[key] !== undefined).map(key => [key, [...mod[key]]])),
    web: mod?.web ? { ...mod.web, serviceAppIds: [...(mod.web.serviceAppIds || [])], tasks: { ...(mod.web.tasks || {}) } } : null,
    evidence: Array.isArray(mod?.evidence) ? [...mod.evidence] : [],
    notes: String(mod?.notes || ''),
  };
}

export function emptyRunProfileDraft() {
  return { id: '', label: '', kind: 'run', command: '', target: '' };
}

/**
 * Convert an editable module draft into a clean REST payload.
 * @param {any} draft
 */
export function draftToModulePayload(draft) {
  const runProfiles = (Array.isArray(draft?.runProfiles) ? draft.runProfiles : [])
    .filter((p) => String(p?.id || '').trim() || String(p?.label || '').trim())
    .map((p) => ({
      id: String(p.id || '').trim(),
      label: String(p.label || '').trim(),
      kind: RUN_PROFILE_KINDS.includes(p.kind) ? p.kind : 'run',
      ...profileExecutionFields(p),
      ...(String(p.command || '').trim() ? { command: String(p.command).trim() } : {}),
      ...(String(p.target || '').trim() ? { target: String(p.target).trim() } : {}),
    }));
  const evidence = (Array.isArray(draft?.evidence) ? draft.evidence : [])
    .map((item) => String(item || '').trim())
    .filter(Boolean);
  const notes = String(draft?.notes || '').trim();
  return {
    id: String(draft?.id || '').trim(),
    name: String(draft?.name || '').trim(),
    repoFolder: String(draft?.repoFolder || '').trim(),
    relativePath: String(draft?.relativePath || '.').trim() || '.',
    capabilities: Array.isArray(draft?.capabilities) ? draft.capabilities.filter(Boolean) : [],
    runProfiles,
    ...Object.fromEntries(['languages', 'platforms'].filter(key => draft?.[key] !== undefined).map(key => [key, [...draft[key]]])),
    ...(draft?.web && draft?.capabilities?.includes('web') ? { web: {
      frontendAppId: String(draft.web.frontendAppId || '').trim(),
      ...(String(draft.web.apiAppId || '').trim() ? { apiAppId: String(draft.web.apiAppId).trim() } : {}),
      serviceAppIds: (draft.web.serviceAppIds || []).map((id) => String(id).trim()).filter(Boolean),
      route: String(draft.web.route || '/').trim(),
      tasks: Object.fromEntries(Object.entries(draft.web.tasks || {}).filter(([, label]) => String(label).trim()).map(([kind, label]) => [kind, String(label).trim()])),
    } } : {}),
    ...(evidence.length ? { evidence } : {}),
    ...(notes ? { notes } : {}),
  };
}

/**
 * @param {string} url
 * @param {RequestInit} [init]
 */
async function requestJson(url, init) {
  const res = await cretliApiFetch(url, init);
  const body = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, body };
}

/** @param {string} projectId */
export function fetchProjectModules(projectId) {
  return requestJson(`/api/projects/${encodeURIComponent(projectId)}/modules`);
}

/**
 * @param {string} projectId
 * @param {any} manifest
 */
export function saveProjectModules(projectId, manifest) {
  return requestJson(`/api/projects/${encodeURIComponent(projectId)}/modules`, {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify({ manifest }),
  });
}

/** @param {string} projectId */
export function discoverProjectModulesApi(projectId) {
  return requestJson(`/api/projects/${encodeURIComponent(projectId)}/modules/discover`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: '{}',
  });
}

/**
 * @param {string} projectId
 * @param {any} modulePayload
 * @param {boolean} [setAsDefault]
 */
export function acceptProjectModuleCandidate(projectId, modulePayload, setAsDefault = false) {
  return requestJson(`/api/projects/${encodeURIComponent(projectId)}/modules/candidates/accept`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ module: modulePayload, setAsDefault }),
  });
}

/**
 * @param {string} projectId
 * @param {any} candidate
 */
export function dismissProjectModuleCandidate(projectId, candidate) {
  return requestJson(`/api/projects/${encodeURIComponent(projectId)}/modules/candidates/dismiss`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({
      key: candidate.key,
      repoFolder: candidate.repoFolder,
      relativePath: candidate.relativePath,
      capability: candidate.capability,
    }),
  });
}

/**
 * @param {string} projectId
 * @param {string} key
 */
export function restoreProjectModuleCandidate(projectId, key) {
  return requestJson(`/api/projects/${encodeURIComponent(projectId)}/modules/candidates/restore`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ key }),
  });
}

/** Preserve typed execution bindings when the generic editor changes labels or paths. */
function profileExecutionFields(profile) {
  return Object.fromEntries(['executionTarget', 'operation', 'appId', 'taskLabel', 'firmwareProject']
    .filter(key => profile[key] !== undefined).map(key => [key, profile[key]]));
}
