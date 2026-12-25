import { validProjectId } from './project-id.js';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { writeJsonAtomic } from '../persist/atomic-write.js';
import { resolveDataPath } from '../runtime-paths.js';
import { loadSettings } from '../persist/settings.js';
import { resolveChatWorkspaceScope, resolveWorkspaceScope } from '../workspace-scope.js';

export function firebaseScope(chat, settings) {
  if (chat?.workspaceId) return 'id:' + chat.workspaceId;
  if (!chat?.workspaceFolder && !chat?.workspaceFile) return '';
  const registry = settings ?? loadSettings();
  if (chat.workspaceFile) {
    const stored = resolveChatWorkspaceScope(chat, registry);
    return stored.workspaceId ? 'id:' + stored.workspaceId : 'file:' + path.resolve(chat.workspaceFile);
  }
  const scope = resolveWorkspaceScope(chat, registry);
  if (!scope.ok || scope.ambiguous) return '';
  if (scope.workspaceId) return 'id:' + scope.workspaceId;
  return scope.folder ? 'folder:' + path.resolve(scope.folder) : '';
}

export { validProjectId };

// Keep bindings outside repositories. An unlinked project never inherits a host-wide check.
function bindingPath(scope) {
  if (!scope) throw new Error('Missing Firebase project scope');
  const key = createHash('sha256').update(scope).digest('hex');
  return resolveDataPath(`firebase-binding-${key}.json`);
}

export function readBinding(scope) {
  if (!scope) return '';
  try {
    const { project } = JSON.parse(readFileSync(bindingPath(scope), 'utf8'));
    return validProjectId(project) ? project : '';
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

export function writeBinding(scope, project) {
  if (project !== '' && !validProjectId(project)) throw new Error('Invalid Firebase project');
  writeJsonAtomic(bindingPath(scope), { project });
}
