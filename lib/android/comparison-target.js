import { snapshotModuleOperationTarget } from '../projects/module-operation-target.js';
import { isChatInWorkspace } from '../mcp/builtin/tool-context.js';
import { samePath } from '../same-path.js';

/**
 * Derive comparison identity from the authoritative chat/module/workspace scope,
 * never from caller-supplied request properties.
 *
 * @param {Record<string, any> | null | undefined} context
 * @param {Record<string, any> | null | undefined} chat
 * @param {string | undefined} workspace
 * @param {{ workspaceId?: string | null, workspaceFile?: string | null, allowUnboundChat?: boolean }} [scope]
 */
export function androidComparisonTarget(context, chat, workspace, scope = {}) {
  if (context?.module) {
    const target = snapshotModuleOperationTarget(context);
    if (target.ok === false) throw Object.assign(new Error(target.error), { code: target.error, status: 409 });
    return { workspaceId: target.workspaceId, moduleId: target.moduleId, path: target.path };
  }
  const folder = String(workspace || '').trim();
  if (context?.source !== 'none' || !chat || !folder) {
    throw Object.assign(new Error('comparison-scope-unavailable'), { code: 'comparison-scope-unavailable', status: 409 });
  }
  const chatWorkspaceId = String(chat.workspaceId || '').trim();
  const scopeWorkspaceId = String(scope?.workspaceId || '').trim();
  const scopeWorkspaceFile = String(scope?.workspaceFile || '').trim();
  if (scopeWorkspaceId && chatWorkspaceId && scopeWorkspaceId !== chatWorkspaceId) {
    throw Object.assign(new Error('comparison-scope-unavailable'), { code: 'comparison-scope-unavailable', status: 409 });
  }
  const sameWorkspaceId = Boolean(scopeWorkspaceId && chatWorkspaceId && scopeWorkspaceId === chatWorkspaceId);
  const inWorkspace = sameWorkspaceId
    || isChatInWorkspace(chat, folder, scopeWorkspaceFile)
    || samePath(chat.workspaceFolder, folder);
  const unboundChat = Boolean(
    scope?.allowUnboundChat
    && !chatWorkspaceId
    && !String(chat.workspaceFolder || '').trim()
    && !String(chat.workspaceFile || '').trim(),
  );
  if (!inWorkspace && !unboundChat) {
    throw Object.assign(new Error('comparison-scope-unavailable'), { code: 'comparison-scope-unavailable', status: 409 });
  }
  return { workspaceId: chatWorkspaceId || `folder:${folder}`, moduleId: '', path: folder };
}
