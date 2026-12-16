/**
 * Pure helpers that convert between the REST project record and the editable
 * draft used by the Projects dialog. Multi-value fields are edited as one
 * entry per line and split back before saving.
 *
 * `workspaceFolders` is not editable here: in the unified project model it is
 * derived from the registry row (folders with the `repo` role, edited in the
 * Folders tab), and a legacy install keeps its stored list until the migration.
 * A new project carries `folder` instead: the default folder of its new row.
 */

export const ENVIRONMENT_KINDS = Object.freeze(['local', 'staging', 'production', 'other']);
export const ACCESS_VIA = Object.freeze(['key', 'password-manager', 'other']);

let draftSeq = 0;
/** Client-side id so new hosts can be picked as a bastion before the first save. */
export function newDraftId(prefix) {
  draftSeq += 1;
  return `${prefix}-${Date.now().toString(36)}-${draftSeq}`;
}

/** @param {unknown} value */
const lines = (value) => String(value || '').split('\n').map((line) => line.trim()).filter(Boolean);
/** @param {unknown} list */
const joinLines = (list) => (Array.isArray(list) ? list.join('\n') : '');

/** Separator between a screen pattern and its hint in the one-per-line editor. */
const SCREEN_NOTE_SEPARATOR = ' => ';

/**
 * Screen triggers as `pattern => note` lines.
 * @param {unknown} screens
 */
export function screensToLines(screens) {
  if (!Array.isArray(screens)) return '';
  return screens.map((entry) => (entry?.note ? `${entry.pattern}${SCREEN_NOTE_SEPARATOR}${entry.note}` : String(entry?.pattern || ''))).join('\n');
}

/**
 * Parse `pattern => note` lines; a line without the separator is a pattern with no note.
 * Patterns cannot contain `=>` (the server refuses it), so the first separator splits.
 * @param {unknown} value
 */
export function linesToScreens(value) {
  return lines(value).map((line) => {
    const at = line.indexOf('=>');
    if (at < 0) return { pattern: line, note: '' };
    return { pattern: line.slice(0, at).trim(), note: line.slice(at + 2).trim() };
  }).filter((entry) => entry.pattern);
}

export function emptyHost() {
  return { id: newDraftId('host'), alias: '', hostname: '', port: '22', user: '', jumpHostId: '', egressAddress: '', keyRefs: '', hostKeyFingerprints: '', notes: '' };
}

export function emptyAccess() {
  return { person: '', via: 'key', keyRef: '', since: '', revokedAt: '', note: '' };
}

export function emptyEnvironment() {
  return { id: newDraftId('env'), kind: 'production', label: '', agentRead: 'off', agentOps: 'off', appWorkspaceFolder: '', appId: '', hosts: [], access: [] };
}

/** @param {any} [project] */
export function toDraft(project) {
  const p = project || {};
  return {
    id: p.id || '',
    name: p.name || '',
    slug: p.slug || '',
    notes: p.notes || '',
    folder: '',
    relatedProjectIds: Array.isArray(p.relatedProjectIds) ? [...p.relatedProjectIds] : [],
    triggerPackages: joinLines(p.triggers?.packages),
    triggerUrls: joinLines(p.triggers?.urls),
    triggerScreens: screensToLines(p.triggers?.screens),
    environments: (p.environments || []).map((env) => ({
      id: env.id,
      kind: env.kind,
      label: env.label || '',
      agentRead: env.agentRead || 'off', agentOps: env.agentOps || 'off',
      appWorkspaceFolder: env.app?.workspaceFolder || '',
      appId: env.app?.appId || '',
      hosts: (env.hosts || []).map((host) => ({
        id: host.id,
        alias: host.alias || '',
        hostname: host.hostname || '',
        port: String(host.port ?? 22),
        user: host.user || '',
        jumpHostId: host.jumpHostId || '',
        egressAddress: host.egressAddress || '',
        keyRefs: joinLines(host.keyRefs),
        hostKeyFingerprints: joinLines(host.hostKeyFingerprints),
        notes: host.notes || '',
        // Written by the key test (server); kept so a save does not drop it.
        keyMatches: Array.isArray(host.keyMatches) ? host.keyMatches.map((m) => ({ fingerprint: m.fingerprint, at: m.at })) : [],
      })),
      access: (env.access || []).map((entry) => ({
        person: entry.person || '',
        via: entry.via || 'key',
        keyRef: entry.keyRef || '',
        since: entry.since || '',
        revokedAt: entry.revokedAt || '',
        note: entry.note || '',
      })),
    })),
  };
}

/** @param {any} draft */
export function fromDraft(draft) {
  const folder = String(draft.folder || '').trim();
  return {
    name: draft.name.trim(),
    slug: draft.slug.trim(),
    notes: draft.notes,
    ...(!draft.id && folder ? { folder } : {}),
    relatedProjectIds: Array.isArray(draft.relatedProjectIds) ? draft.relatedProjectIds.filter((id) => id && id !== draft.id) : [],
    triggers: {
      packages: lines(draft.triggerPackages),
      urls: lines(draft.triggerUrls),
      screens: linesToScreens(draft.triggerScreens),
    },
    environments: draft.environments.map((env) => ({
      id: env.id,
      kind: env.kind,
      label: env.label.trim(),
      agentOps: env.agentOps === 'propose' ? 'propose' : 'off',
      agentRead: ['off', 'audit', 'audit+logs'].includes(env.agentRead) ? env.agentRead : 'off',
      ...(env.appWorkspaceFolder.trim() || env.appId.trim()
        ? { app: { workspaceFolder: env.appWorkspaceFolder.trim(), appId: env.appId.trim() } }
        : {}),
      hosts: env.hosts.map((host) => ({
        id: host.id,
        alias: host.alias.trim(),
        hostname: host.hostname.trim(),
        port: host.port.trim() || '22',
        user: host.user.trim(),
        ...(host.jumpHostId ? { jumpHostId: host.jumpHostId } : {}),
        ...(String(host.egressAddress || '').trim() ? { egressAddress: String(host.egressAddress).trim() } : {}),
        keyRefs: lines(host.keyRefs),
        hostKeyFingerprints: lines(host.hostKeyFingerprints),
        notes: host.notes,
        ...(host.keyMatches?.length ? { keyMatches: host.keyMatches } : {}),
      })),
      access: env.access.map((entry) => ({
        person: entry.person.trim(),
        via: entry.via,
        ...(entry.keyRef.trim() ? { keyRef: entry.keyRef.trim() } : {}),
        since: entry.since.trim(),
        ...(entry.revokedAt.trim() ? { revokedAt: entry.revokedAt.trim() } : {}),
        note: entry.note,
      })),
    })),
  };
}

/**
 * Hosts that may serve as a bastion for `selfId`: any host of the registry
 * (this draft plus other saved projects) that does not jump itself.
 * @param {any} draft
 * @param {any[]} otherProjects
 * @param {string} selfId
 */
export function bastionCandidates(draft, otherProjects, selfId) {
  const fromDraft = draft.environments.flatMap((env) => env.hosts.map((host) => ({ ...host, project: draft.name })));
  const fromSaved = otherProjects
    .filter((project) => project.id !== draft.id)
    .flatMap((project) => (project.environments || []).flatMap((env) => (env.hosts || []).map((host) => ({ ...host, project: project.name }))));
  return [...fromDraft, ...fromSaved]
    .filter((host) => host.id !== selfId && !host.jumpHostId && host.alias)
    .map((host) => ({ value: host.id, label: `${host.alias} (${host.project || '—'})` }));
}
