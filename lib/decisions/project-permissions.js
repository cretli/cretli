import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { createDecision, getDecision } from './decision-store.js';
import { projectPermissionPolicy, validProjectChoice } from './project-permission-policy.js';
import { getChatByIdAsync } from '../persist/chats-persist.js';
import { isClosedWorkspaceWatcherCycleChat } from '../persist/workspace-watchers-persist.js';
import { loadSettings } from '../persist/settings.js';
import { listEnabledWorkspaceHomes, todoHomeConflicts } from '../todo-home.js';
import { createChatWidgetStore } from '../chat-widgets/store.js';
import { isChatInWorkspace } from '../mcp/builtin/tool-context.js';
import { CretliMcpToolError } from '../mcp/builtin/errors.js';
import { mcpToolResult } from '../mcp/builtin/result.js';

export function projectDestination(id) {
  const settings = loadSettings();
  const target = listEnabledWorkspaceHomes(settings).find(row => row.workspaceId === id);
  if (!target || todoHomeConflicts(settings.workspaces, settings.workspaceSidebarConfig).has(target.home)) return null;
  return { workspaceId: id, workspaceFolder: target.home, workspaceFile: target.workspaceFile };
}

export async function permissionSource(kind, ctx) {
  const policy = projectPermissionPolicy(kind);
  if (!policy || !ctx.chatId || !ctx.workspaceFolder) return null;
  const chat = await getChatByIdAsync(ctx.chatId);
  if (!chat || chat.archivedAt || isClosedWorkspaceWatcherCycleChat(chat.id)
    || (policy.directOnly && chat.delegationParentChatId)
    || !isChatInWorkspace(chat, ctx.workspaceFolder, ctx.workspaceFile)) return null;
  return chat;
}

// Bind the proposal to the stored chat, including project moves that keep the same folder.
function sourceIdentity(chat) {
  return [chat.workspaceId, chat.workspaceFile, chat.workspaceFolder, chat.delegationParentChatId].map(value => value || '');
}

export async function requestProjectPermission(dataDir, ctx, sender, key, proposal) {
  const { kind, title, summary, why, options, subject } = proposal;
  const policy = projectPermissionPolicy(kind);
  if (!policy || !sender || sender.id !== ctx.chatId || !subject?.target || typeof key !== 'string'
    || !key.trim() || !Array.isArray(options) || options.length !== 2
    || !policy.actions.includes(options[0].id) || options[1].id !== 'cancel') {
    throw new CretliMcpToolError('VALIDATION_ERROR', 'Invalid project permission request.');
  }
  const hash = createHash('sha256').update(key.trim()).digest('hex');
  const sourceScope = sourceIdentity(sender);
  const card = await createDecision(dataDir, {
    kind, workspaceFolder: ctx.workspaceFolder, producer: ctx.chatId,
    subject: { ...subject, chatId: ctx.chatId, sourceFile: ctx.workspaceFile, sourceScope, updatedAt: hash },
    dedupeKey: [kind, ctx.chatId, hash].join(':'),
    title, summary, why, options, allowOther: false, onTimeout: 'nothing',
  });
  // Keep the original target and snapshot on retries, even when the candidate list has changed.
  if (card.kind !== kind || card.workspaceFolder !== ctx.workspaceFolder || card.subject.chatId !== ctx.chatId
    || (card.subject.sourceScope && !isDeepStrictEqual(card.subject.sourceScope, sourceScope))
    || !isDeepStrictEqual(card.subject.target, subject.target)
    || !isDeepStrictEqual(policy.intent(card), policy.intent(proposal))) {
    throw new CretliMcpToolError('CONFLICT', 'This idempotency_key belongs to another permission scope.');
  }
  return card;
}

export function projectPermissionResult(deps, card, details) {
  const { tool } = projectPermissionPolicy(card.kind);
  const result = { ...details, decision_id: card.id, status: details.status || card.response?.delivery || card.status };
  if (card.status !== 'pending') return mcpToolResult(tool + ': ' + result.status, result);
  const store = deps.chatWidgetStore || createChatWidgetStore({ dataDir: deps.dataDir });
  const chatId = card.subject.chatId;
  const widget = store.list?.(chatId)?.find(row => row.type === 'decision' && row.state === 'live' && row.props?.decision_id === card.id)
    || store.create({ chatId, type: 'decision', props: { decision_id: card.id }, createdBy: 'tool' });
  return mcpToolResult('Pending human confirmation. Show this line verbatim and wait:\ncretli-widget id=' + widget.id, result);
}

/** Only an authenticated human holding the route's atomic claim may run an effect. */
export async function resolveProjectPermission(dataDir, card, optionId, request, claim) {
  const { isHumanDecisionRequest } = await import('../routes/decisions-routes.js');
  if (!request || !isHumanDecisionRequest(request) || request.body?.gesture === true) {
    return { ok: false, reason: 'human_required' };
  }
  const stored = await getDecision(dataDir, card.id);
  if (!stored || stored.kind !== card.kind || stored.workspaceFolder !== card.workspaceFolder
    || !validProjectChoice(stored, optionId, request.body)) return { ok: false, reason: 'unknown_option' };
  if (stored.status === 'decided' && stored.optionId === optionId) {
    if (stored.subject.choices && optionId !== 'cancel' && stored.response?.selectedTodoId !== request.body?.selectedTodoId) {
      return { ok: false, reason: 'stale' };
    }
    return { ok: true, response: stored.response };
  }
  if (stored.status !== 'deciding' || stored.revision !== claim?.revision) return { ok: false, reason: 'stale' };
  const policy = projectPermissionPolicy(stored.kind);
  if (optionId === 'cancel') return { ok: true, response: { delivery: policy.denied } };
  const { chatId, sourceFile, sourceScope } = stored.subject;
  const sender = await permissionSource(stored.kind, { chatId, workspaceFolder: stored.workspaceFolder, workspaceFile: sourceFile });
  if (!sender || (sourceScope && !isDeepStrictEqual(sourceScope, sourceIdentity(sender)))) return { ok: false, reason: 'stale' };
  return policy.apply(stored, optionId, request.body);
}
