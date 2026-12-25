import { permissionSource, projectDestination, requestProjectPermission, projectPermissionResult } from './project-permissions.js';
import { getTodoRepository } from '../persist/todo-repository.js';
import { buildWorkspacesListWithRouteKeys } from '../workspace-registry-service.js';
import { loadSettings } from '../persist/settings.js';
import { msgLang } from '../messages.js';
import { resolveCommunicationLanguage } from '../communication-language.js';
import { getBuiltinMcpRuntimeDeps } from '../mcp/builtin/runtime-deps.js';
import { CretliMcpToolError } from '../mcp/builtin/errors.js';
import { resolveTodoIdOrPrefix, TODO_MCP_TOOLS } from '../mcp/builtin/todo-tools.js';

function foldTitle(value) {
  return value.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replaceAll('ł', 'l').trim().replace(/\s+/g, ' ');
}

// Snapshot only light rows. A decision must never resolve a title again after the user picks a row.
async function titleChoices(dataDir, folder, query) {
  const repo = getTodoRepository(dataDir);
  const words = query.split(' ').filter(Boolean);
  const choices = [];
  let cursor;
  do {
    const page = await repo.listPage(folder, { cursor, limit: 100, sort: 'updated' });
    if (page.stale) throw new CretliMcpToolError('CONFLICT', 'Task list changed during search. Retry the request.');
    for (const row of page.rows) {
      if (row.status === 'done') continue;
      const title = foldTitle(row.title);
      if (!words.every(word => title.includes(word))) continue;
      choices.push({ id: row.id, title: row.title, status: row.status, revision: row.updatedAt });
      if (choices.length > 100) break;
    }
    cursor = page.nextCursor;
  } while (cursor && choices.length <= 100);
  if (!choices.length) throw new CretliMcpToolError('NOT_FOUND', 'No open task matches. Try fewer words or omit todo_title.');
  return choices;
}

export async function proposeProjectTodoStart(ctx, args, client) {
  const deps = getBuiltinMcpRuntimeDeps();
  const sender = deps.dataDir && client.__inProcess && await permissionSource('project_todo_start', ctx);
  if (!sender) {
    throw new CretliMcpToolError('OUT_OF_SCOPE', 'A direct Cretli chat is required.');
  }
  const target = projectDestination(args.workspace_id);
  if (!target) throw new CretliMcpToolError('NOT_FOUND', 'Choose an enabled project with a unique TODO home from wsreg_list.');
  const byId = args.todo_id !== undefined;
  const fields = ['harness', 'model', 'idempotency_key'];
  if (byId) fields.push('todo_id');
  if (args.todo_title !== undefined) fields.push('todo_title');
  // eslint-disable-next-line no-control-regex -- rejects control characters on purpose
  if (fields.some(k => typeof args[k] !== 'string' || !args[k].trim() || args[k].length > 256 || /[\x00-\x1f]/.test(args[k]))
    || (byId && (args.todo_id.trim().length < 8 || args.todo_title !== undefined)) || args.pick_id || args.release_worktree
    || !['worktree', 'project', undefined].includes(args.execution_mode)) {
    throw new CretliMcpToolError('VALIDATION_ERROR', 'Supply harness, model, idempotency_key and at most one of todo_id (8+ characters) or todo_title. Cross-project starts cannot reuse a pick or release a worktree.');
  }
  let todo;
  const query = foldTitle(args.todo_title || '');
  if (args.todo_title !== undefined && !query) throw new CretliMcpToolError('VALIDATION_ERROR', 'Supply title words or omit todo_title.');
  if (byId) {
    const resolved = await resolveTodoIdOrPrefix(client, target, args.todo_id);
    if (resolved.ok === false) throw new CretliMcpToolError(resolved.code, 'Provide a unique TODO ID or use todo_title instead.');
    todo = resolved.item;
  }
  const matches = todo ? [] : await titleChoices(deps.dataDir, target.workspaceFolder, query);
  const start = { ...(todo ? { todo_id: todo.id } : { todo_title: query }), harness: args.harness.trim(), model: args.model.trim(),
    execution_mode: args.execution_mode || '', force_new: args.force_new === true };
  const project = buildWorkspacesListWithRouteKeys(structuredClone(loadSettings())).list.find(row => row.id === target.workspaceId);
  const lang = resolveCommunicationLanguage();
  const t = (name, vars = {}) => msgLang(lang, 'decisions.projectTodo.' + name, vars);
  const detail = t('summary', { executor: start.harness + ' / ' + start.model,
    mode: t(start.execution_mode || 'default'), chat: t(start.force_new ? 'fresh' : 'reuse') });
  const card = await requestProjectPermission(deps.dataDir, ctx, sender, args.idempotency_key, {
    kind: 'project_todo_start',
    subject: { target, start,
      ...(todo ? { revision: todo.updatedAt } : { choices: matches.slice(0, 100) }) },
    title: t('title', { project: project?.name || target.workspaceFolder.split(/[\\/]/).pop() }),
    summary: [target.workspaceFolder, todo ? todo.title + ' (' + todo.id + ')' : '',
      matches.length > 100 ? t('limited') : '', detail].filter(Boolean).join('\n'),
    options: [
      { id: 'start', label: t('start'), effect: t('effect') },
      { id: 'cancel', label: t('cancel'), effect: t('cancelEffect') },
    ],
  });
  return projectPermissionResult(deps, card, { chat_id: card.response?.chatId });
}

export async function resolveProjectTodoStart(card, optionId, selectedTodoId = undefined) {
  if (optionId !== 'start') return { ok: false, reason: 'unknown_option' };
  const { target, choices, start } = card.subject;
  const selected = choices?.find(row => row.id === selectedTodoId);
  if (choices && !selected) return { ok: false, reason: 'invalid_task_selection' };
  const todoId = selected?.id || start.todo_id;
  const revision = selected?.revision || card.subject.revision;
  const current = projectDestination(target.workspaceId);
  if (!current || current.workspaceFolder !== target.workspaceFolder || current.workspaceFile !== target.workspaceFile) {
    return { ok: false, reason: 'stale' };
  }
  const { createInProcessMcpClient } = await import('../mcp/mcp-inprocess-client.js');
  const session = { ...current, mode: 'agent', harness: start.harness };
  const client = createInProcessMcpClient(session);
  const resolved = await resolveTodoIdOrPrefix(client, current, todoId);
  if (!resolved.ok || !revision || resolved.item.updatedAt !== revision || resolved.item.id !== todoId) {
    return { ok: false, reason: 'stale' };
  }
  const tool = TODO_MCP_TOOLS.find(tool => tool.name === 'todo_start');
  // Keep the approved revision bound to the start even while waiting for the start reservation.
  const scopedClient = {
    ...client,
    startTodoAgent: input => client.startTodoAgent({
      ...input, body: { ...input.body, workspaceId: current.workspaceId, expectedUpdatedAt: revision },
    }),
  };
  const { todo_title, ...params } = start;
  const result = await tool.handler({ ...params, todo_id: todoId, idempotency_key: 'project_todo_start:' + card.id }, { client: scopedClient, session });
  const output = result.structuredContent;
  return { ok: true, response: { delivery: Object.hasOwn(output, 'initial_prompt') ? 'prepared' : 'started', chatId: output.chat_id, selectedTodoId: todoId } };
}
