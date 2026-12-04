import { createChatWidgetStore } from '../../chat-widgets/store.js';
import { isServerOnlyChatWidgetType } from '../../chat-widgets/registry.js';
import { resolveCretliToolContext } from './tool-context.js';
import { getBuiltinMcpRuntimeDeps } from './runtime-deps.js';
import { CretliMcpToolError, MCP_BUILTIN_ERROR_CODES } from './errors.js';
import { mcpTextResult } from './result.js';
import { getAppsService } from '../../apps/runtime.js';
import { describeTodoWidgetFallback } from '../../chat-widgets/types/todo.js';
import { describeAppWidgetLine, readAppWidgetProps } from '../../chat-widgets/types/app.js';
import { describeDecisionWidgetLine } from '../../chat-widgets/types/decision.js';
import { buildUsageWidgetModel, describeUsageWidgetFallback, readUsageWidgetProps, usageWidgetSummaryQuery } from '../../chat-widgets/types/usage.js';
import { describeNetworkSettingsLine, describeSettingsWidgetSections, describeWatcherSettingsLine, readSettingsWidgetProps } from '../../chat-widgets/types/settings.js';
import { describeArchiveWidgetLine, readArchiveWidgetProps } from '../../chat-widgets/types/archive.js';
import { getNetEnvReport, getPortExposureService } from '../../port-exposure/runtime.js';

/**
 * Checks a type needs before the instance is stored. Only reads: `widget_show` never starts,
 * stops or resolves anything (an `app` widget only reads the apps status; actions are human clicks).
 *
 * @param {string} type
 * @param {Record<string, any>} props
 * @param {Record<string, any> | undefined} client
 * @param {{ workspaceFolder: string, chatId: string }} ctx
 * @returns {Promise<{ decision?: Record<string, any> | null }>}
 */
async function prepareWidget(type, props, client, ctx) {
  if (type === 'app' && props && typeof props === 'object' && !readAppWidgetProps(props).supported) {
    throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'app widget: only view "status" is available (view "embed" is not implemented yet).');
  }
  if (type === 'settings' && !readSettingsWidgetProps(props).supported) {
    throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, `settings widget: unknown section or tab. Available: ${describeSettingsWidgetSections()}.`);
  }
  const hasWorkspaceRead = typeof client?.decisionReadInWorkspace === 'function';
  if (type === 'decision' && typeof props?.decision_id === 'string' && (hasWorkspaceRead || typeof client?.decisionRequest === 'function')) {
    // Any card of the calling chat's workspace may be shown (e.g. one raised by a Watcher orchestrator
    // chat); cards of another workspace are refused. This only reads: resolution stays a human action.
    // A client without the workspace-scoped read falls back to the chat-scoped `decision_request` read.
    // The in-process client throws `OUT_OF_SCOPE`; the remote client may return it as a body.
    const outOfScope = () => new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.OUT_OF_SCOPE, hasWorkspaceRead
      ? 'decision widget: the decision is not in this workspace.'
      : 'decision widget: the decision is not linked to this chat (use a decision_request card created by this chat).');
    const decisionId = props.decision_id.trim();
    let result;
    try {
      result = hasWorkspaceRead
        ? await client.decisionReadInWorkspace({ decisionId, workspaceFolder: ctx.workspaceFolder })
        : await client.decisionRequest({ decisionId, workspaceFolder: ctx.workspaceFolder, chatId: ctx.chatId, waitMs: 0 });
    } catch (error) {
      if (/** @type {any} */ (error)?.code === 'OUT_OF_SCOPE') throw outOfScope();
      return { decision: null };
    }
    if (result?.ok === false && result?.code === 'OUT_OF_SCOPE') throw outOfScope();
    return { decision: result?.decision || null };
  }
  return {};
}

/**
 * Plain-text fallback for the created widget, so the agent (and text-only clients) see what the
 * card shows. A failed lookup never fails the tool: the widget already exists and renders live.
 *
 * @param {{ type: string, props: Record<string, any> }} item
 * @param {Record<string, any> | undefined} client
 * @param {{ workspaceFolder: string, workspaceFile?: string }} ctx
 * @param {{ decision?: Record<string, any> | null }} prepared
 */
async function describeWidgetFallback(item, client, ctx, prepared) {
  if (item.type === 'todo') {
    if (typeof client?.listTodos !== 'function') return 'Todo details unavailable in this client.';
    try {
      const items = await client.listTodos({ workspaceFolder: ctx.workspaceFolder, workspaceFile: ctx.workspaceFile });
      return describeTodoWidgetFallback(items, item.props);
    } catch {
      return 'Todo details unavailable (todo list could not be read).';
    }
  }
  if (item.type === 'app') {
    const { appId } = readAppWidgetProps(item.props);
    const service = getBuiltinMcpRuntimeDeps().appsService || getAppsService();
    if (!service || typeof service.status !== 'function') return 'App details unavailable (the apps service is not running).';
    try {
      // Status read only; it never starts, stops or restarts the app.
      const report = await service.status({ dir: ctx.workspaceFolder });
      if (report?.ok === false) return 'App details unavailable (the apps status could not be read).';
      return describeAppWidgetLine(report, appId);
    } catch {
      return 'App details unavailable (the apps status could not be read).';
    }
  }
  if (item.type === 'decision') {
    if (!('decision' in prepared)) return 'Decision details unavailable in this client.';
    return describeDecisionWidgetLine(prepared.decision, String(item.props?.decision_id || ''));
  }
  if (item.type === 'usage') {
    if (typeof client?.usageControl !== 'function') return 'Usage details unavailable in this client.';
    const props = readUsageWidgetProps(item.props);
    const [summary, limits] = await Promise.all([
      client.usageControl({ op: 'summary', ...usageWidgetSummaryQuery(props) }).catch(() => null),
      client.usageControl({ op: 'plan_limits' }).catch(() => null),
    ]);
    return describeUsageWidgetFallback(buildUsageWidgetModel(summary, limits));
  }
  if (item.type === 'settings') {
    const { section, tab } = readSettingsWidgetProps(item.props);
    if (section === 'watcher') {
      // The card targets the calling chat's workspace, as does this read.
      const view = typeof client?.workspaceWatcherShow === 'function'
        ? await client.workspaceWatcherShow({ workspaceFolder: ctx.workspaceFolder }).catch(() => null)
        : null;
      return describeWatcherSettingsLine(view);
    }
    if (section !== 'connection-network') return '';
    const deps = getBuiltinMcpRuntimeDeps();
    // Reads only: the cached report (no forced collection) and the open ledger entries.
    const [report, listed] = await Promise.all([
      Promise.resolve().then(() => (deps.netEnvReport || getNetEnvReport)({ stale: true })).catch(() => null),
      Promise.resolve().then(() => (deps.portExposureService || getPortExposureService()).list()).catch(() => null),
    ]);
    return describeNetworkSettingsLine(report, Array.isArray(listed?.exposures) ? listed.exposures : null, tab);
  }
  if (item.type === 'archive') {
    const { chatId } = readArchiveWidgetProps(item.props, ctx.chatId);
    let chat = null;
    if (chatId && typeof client?.listChats === 'function') {
      try {
        const listed = await client.listChats({ workspaceFolder: ctx.workspaceFolder, includeArchived: true });
        const rows = Array.isArray(listed?.chats) ? listed.chats : (Array.isArray(listed) ? listed : []);
        chat = rows.find((row) => String(row?.id || '') === chatId) || null;
      } catch {
        chat = null;
      }
    }
    return describeArchiveWidgetLine(chat, item.props, ctx.chatId);
  }
  return '';
}

export const WIDGET_MCP_TOOLS = Object.freeze([
  {
    name: 'widget_show',
    readOnly: false,
    description: 'Show an interactive built-in Cretli widget in this chat. Emit the returned "cretli-widget id=<id>" line verbatim on its own line (outside code blocks) in your reply so the UI renders the live card; do not add a `cretli-ref todo=` line for a todo the widget already shows (it would render a second card). '
      + 'Create a fresh widget in the current chat; do not copy widget ids from other chats or delegation reports. '
      + 'Use proactively whenever a human-only action is needed (like approving a todo plan, starting a todo or answering a decision card). Types and props: '
      + 'After saving a todo and its plan draft, finish with the todo tree widget. Text approval never opens the plan gate: show the human approval action instead. '
      + 'todo { todo_ids: 1-20 todo ids, mode?: card|list|tree }; '
      + 'app { app_id: id from app_list, view?: status } (live status with Start/Stop/Restart buttons the human clicks; showing it never starts or stops the app); '
      + 'decision { decision_id: a decision card of this workspace, e.g. from decision_request or todo_show pending_decision } (the human resolves it inline); '
      + 'usage { chat_id?: limit totals to one chat } (read-only usage and plan limits). '
      + `settings { section, tab? } (one Settings section embedded in the chat, the human changes it there; showing it never changes a setting). Sections: ${describeSettingsWidgetSections()}. `
      + 'Use settings for a human-only settings step, e.g. section connection-network to reinstall the Windows network helper or change the port exposure policy, '
      + 'or section watcher to let the human switch this workspace\'s Watcher mode or pause it. '
      + 'When work is blocked on a human decision, show its card with type decision instead of only describing it in text. '
      + 'The result carries a plain-text summary of what the widget shows.',
    inputSchema: {
      type: 'object',
      properties: { type: { type: 'string' }, props: { type: 'object' } },
      required: ['type', 'props'],
    },
    async handler(args, { session, client }) {
      const chatId = String(session?.chatId || '').trim();
      if (!chatId) throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'widget_show needs a calling chat session.');
      if (isServerOnlyChatWidgetType(args?.type)) {
        // Consent cards come only from the consent registries while a tool call waits for the human.
        throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, `widget_show: type "${String(args?.type)}" is created by the server only.`);
      }
      const ctx = resolveCretliToolContext(session);
      const deps = getBuiltinMcpRuntimeDeps();
      const store = deps.chatWidgetStore || createChatWidgetStore({ dataDir: deps.dataDir });
      const prepared = await prepareWidget(String(args?.type || ''), args?.props, client, ctx);
      const item = store.create({ chatId: ctx.chatId, type: args?.type, props: args?.props, createdBy: 'tool' });
      const fallback = await describeWidgetFallback(item, client, ctx, prepared);
      return mcpTextResult(`Chat widget ${item.type} (${item.state})${fallback ? `\n${fallback}` : ''}\ncretli-widget id=${item.id}`);
    },
  },
]);
