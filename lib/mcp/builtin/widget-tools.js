import { firebaseScope, readBinding, validProjectId } from '../../firebase/bindings.js';
import { firebaseLogin } from '../../firebase/login.js';
import { describeDesktopWidgetFallback } from '../../chat-widgets/types/desktop.js';
import { createChatWidgetStore } from '../../chat-widgets/store.js';
import { isServerOnlyChatWidgetType } from '../../chat-widgets/registry.js';
import { resolveCretliToolContext } from './tool-context.js';
import { getBuiltinMcpRuntimeDeps } from './runtime-deps.js';
import { CretliMcpToolError, MCP_BUILTIN_ERROR_CODES } from './errors.js';
import { mcpTextResult, mcpToolResult } from './result.js';
import { getAppsService } from '../../apps/runtime.js';
import { describeTodoWidgetFallback } from '../../chat-widgets/types/todo.js';
import { describeAppWidgetLine, readAppWidgetProps } from '../../chat-widgets/types/app.js';
import { describeDecisionWidgetLine } from '../../chat-widgets/types/decision.js';
import { getSecretRequestBridge, isValidSecretName, normalizeSecretLabel, SECRET_DEFAULT_VALIDATE, SECRET_VALIDATE_KINDS } from '../../chat-widgets/types/secret-request.js';
import { buildUsageWidgetModel, describeUsageWidgetFallback, readUsageWidgetProps, usageWidgetSummaryQuery } from '../../chat-widgets/types/usage.js';
import { describeNetworkSettingsLine, describePlayAutoSettingsLine, describePlayImportSettingsLine, describeSettingsWidgetSections, describeWatcherSettingsLine, readPlayAutoProposal, readSettingsWidgetProps } from '../../chat-widgets/types/settings.js';
import { PlayImport } from '../../android/play/import.js';
import { buildHarnessUnlockWidgetModel, describeHarnessUnlockWidgetLine, readHarnessUnlockWidgetProps } from '../../chat-widgets/types/harness-unlock.js';
import { describeArchiveWidgetLine, readArchiveWidgetProps } from '../../chat-widgets/types/archive.js';
import { getNetEnvReport, getPortExposureService } from '../../port-exposure/runtime.js';
import { listChatWidgetTypes } from '../../chat-widgets/registry.js';
import { getCustomWidgetService } from '../../chat-widgets/custom/index.js';
import { CUSTOM_WIDGET_ID_RE, CUSTOM_WIDGET_LIMITS, customWidgetIdOf, describeWidgetPackage } from '../../chat-widgets/custom/package.js';

/** @returns {NonNullable<ReturnType<typeof getCustomWidgetService>>} */
function requireCustomWidgets() {
  const service = getCustomWidgetService();
  if (!service) throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'Custom widgets are unavailable in this client.');
  return service;
}

/**
 * Apps status of the calling chat's workspace, or null. A read: nothing is started or stopped.
 * @param {{ workspaceFolder: string }} ctx
 */
async function readAppsStatus(ctx) {
  const service = getBuiltinMcpRuntimeDeps().appsService || getAppsService();
  if (!service || typeof service.status !== 'function') return null;
  try {
    const report = await service.status({ dir: ctx.workspaceFolder });
    return report?.ok === false ? null : report;
  } catch {
    return null;
  }
}

/**
 * Checks a type needs before the instance is stored. Only reads: `widget_show` never starts,
 * stops or resolves anything (an `app` widget only reads the apps status; actions are human clicks).
 *
 * @param {string} type
 * @param {Record<string, any>} props
 * @param {Record<string, any> | undefined} client
 * @param {{ workspaceFolder: string, chatId: string }} ctx
 * @returns {Promise<{ decision?: Record<string, any> | null, customPackage?: Record<string, any> }>}
 */
async function prepareWidget(type, props, client, ctx) {
  if (customWidgetIdOf(type) || type.startsWith('custom:')) {
    // Validates the package and the props against its propsSchema; the human consents on render.
    const checked = requireCustomWidgets().checkShow(type, props, ctx.workspaceFolder);
    if (checked.ok === false) throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, `widget_show: ${checked.message}`);
    return { customPackage: describeWidgetPackage(checked.pkg) };
  }
  if (type === 'app' && props && typeof props === 'object') {
    const { appId, view, supported } = readAppWidgetProps(props);
    if (!supported) throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'app widget: view must be "status" or "embed".');
    if (view === 'embed') {
      // Status read only (never a start): an app without a declared `widget` cannot be embedded.
      const report = await readAppsStatus(ctx);
      const row = Array.isArray(report?.apps) ? report.apps.find((app) => app?.id === appId) : null;
      if (row && !row.widget) {
        throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, `app widget: app "${appId}" declares no "widget" in .cretli/apps.json; add widget { port, path } (an http port of the app) or use view "status".`);
      }
    }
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
 * @param {{ workspaceFolder: string, workspaceFile?: string, chatId: string }} ctx
 * @param {{ decision?: Record<string, any> | null, customPackage?: Record<string, any> }} prepared
 */
async function describeWidgetFallback(item, client, ctx, prepared) {
  if (prepared.customPackage) {
    const pkg = prepared.customPackage;
    return `Custom widget "${pkg.title}" (${pkg.scope} package ${pkg.id}, version hash ${String(pkg.hash).slice(0, 12)}). `
      + 'It renders only after the human approves this exact version in the trust card shown in the chat; any later file change asks again.';
  }
  if (item.type === 'browser_handoff') return 'Wait for the human. End this turn now.';
  if (item.type === 'desktop') return describeDesktopWidgetFallback(item.props);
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
    const { appId, view } = readAppWidgetProps(item.props);
    const service = getBuiltinMcpRuntimeDeps().appsService || getAppsService();
    if (!service || typeof service.status !== 'function') return 'App details unavailable (the apps service is not running).';
    // Status read only; it never starts, stops or restarts the app.
    const report = await readAppsStatus(ctx);
    if (!report) return 'App details unavailable (the apps status could not be read).';
    return describeAppWidgetLine(report, appId, view);
  }
  if (item.type === 'decision') {
    if (!('decision' in prepared)) return 'Decision details unavailable in this client.';
    return describeDecisionWidgetLine(prepared.decision, String(item.props?.decision_id || ''));
  }
  if (item.type === 'android') return `Android ${item.props.serial}: screenshot and read-only Live; explicit human control waits for the current owner to release.`;
  if (item.type === 'usage') {
    if (typeof client?.usageControl !== 'function') return 'Usage details unavailable in this client.';
    const props = readUsageWidgetProps(item.props);
    const [summary, limits] = await Promise.all([
      client.usageControl({ op: 'summary', ...usageWidgetSummaryQuery(props) }).catch(() => null),
      client.usageControl({ op: 'plan_limits' }).catch(() => null),
    ]);
    return describeUsageWidgetFallback(buildUsageWidgetModel(summary, limits));
  }
  if (item.type === 'harness_unlock') {
    const { harness } = readHarnessUnlockWidgetProps(item.props);
    const limits = typeof client?.usageControl === 'function'
      ? await client.usageControl({ op: 'plan_limits' }).catch(() => null)
      : null;
    return describeHarnessUnlockWidgetLine(buildHarnessUnlockWidgetModel(limits, harness));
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
    if (section === 'android-play' && tab === 'auto') return describePlayAutoSettingsLine(readPlayAutoProposal(item.props));
    if (section === 'android-play') {
      // Only the app folder names of the import directory; no file is opened and nothing is previewed.
      const sources = await Promise.resolve().then(() => (getBuiltinMcpRuntimeDeps().playImport || new PlayImport()).sources()).catch(() => null);
      return describePlayImportSettingsLine(sources);
    }
    if (section === 'connection-devices') return 'Settings > Android: install the device helper over USB (chat open in the Crejt Cretli app on the phone holding the cable) or pair over Wi-Fi; nothing is installed or paired until the human clicks';
    if (section === 'connection-companion') return 'Settings > Companion: button that shows the one-time QR code to sign a new phone in to the Crejt Cretli app; the code appears only after the human clicks and never reaches the agent';
    if (section === 'harness-claude-keys') return 'Settings > Claude API key and connection test';
    if (section === 'interface-voice-engines') return 'Settings > OpenAI API key and connection test';
    if (section !== 'connection-network') return '';
    const deps = getBuiltinMcpRuntimeDeps();
    // Reads only: the cached report (no forced collection) and the open ledger entries.
    const [report, listed] = await Promise.all([
      Promise.resolve().then(() => (deps.netEnvReport || getNetEnvReport)({ stale: true })).catch(() => null),
      Promise.resolve().then(() => (deps.portExposureService || getPortExposureService()).list()).catch(() => null),
    ]);
    return describeNetworkSettingsLine(report, Array.isArray(listed?.exposures) ? listed.exposures : null, tab);
  }
  if (item.type === 'chat') return `Chat: ${item.props.chat_id}`;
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

/** Default and maximum wait of one `secret_request` call; the agent calls again while it is pending. */
export const SECRET_REQUEST_WAIT_DEFAULT_MS = 25_000;
export const SECRET_REQUEST_WAIT_MAX_MS = 55_000;

/** Arguments that would let the agent pick a target; the target is always data/secrets/<name>. */
const SECRET_TARGET_KEYS = Object.freeze(['target', 'path', 'file', 'dir', 'directory']);

/**
 * @param {Record<string, any>} args
 * @returns {{ name: string, label: string, validate: string, waitMs: number }}
 */
function readSecretRequestArgs(args) {
  const invalid = (message) => new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, `secret_request: ${message}`);
  if (SECRET_TARGET_KEYS.some((key) => args?.[key] !== undefined)) {
    throw invalid('the target cannot be chosen; the secret is always written to data/secrets/<name>.');
  }
  const name = typeof args?.name === 'string' ? args.name : '';
  if (!isValidSecretName(name)) throw invalid('name must match ^[a-z0-9][a-z0-9._-]{0,63}$ (a file name under data/secrets/, no "/" or "..").');
  const label = normalizeSecretLabel(args?.label);
  if (!label) throw invalid('label is required (1-200 characters).');
  const validate = args?.validate === undefined ? SECRET_DEFAULT_VALIDATE : args.validate;
  if (!SECRET_VALIDATE_KINDS.includes(validate)) throw invalid(`validate must be one of ${SECRET_VALIDATE_KINDS.join(', ')}.`);
  const rawWait = args?.wait_ms === undefined ? SECRET_REQUEST_WAIT_DEFAULT_MS : Number(args.wait_ms);
  if (!Number.isFinite(rawWait) || rawWait < 0) throw invalid('wait_ms must be a non-negative number.');
  return { name, label, validate, waitMs: Math.min(SECRET_REQUEST_WAIT_MAX_MS, Math.floor(rawWait)) };
}

export const WIDGET_MCP_TOOLS = Object.freeze([
  {
    name: 'widget_show',
    readOnly: false,
    description: 'Show an interactive built-in Cretli widget in this chat. The card appears automatically. Only if the result includes a fallback marker, emit the returned "cretli-widget id=<id>" line verbatim on its own line (outside code blocks) in your reply so the UI renders the live card; do not add a `cretli-ref todo=` line for a todo the widget already shows (it would render a second card). '
      + 'Create a fresh widget in the current chat; do not copy widget ids from other chats or delegation reports. '
      + 'Use proactively whenever a human-only action is needed (like approving a todo plan, starting a todo or answering a decision card). Types and props: '
      + 'After saving a todo and its plan draft, finish with the todo tree widget. Text approval never opens the plan gate: show the human approval action instead. '
      + 'chat { chat_id: full chat ID from chat_find or chat_show } (use instead of a Markdown link to open a conversation in Cretli on click); '
      + 'archive { chat_id?: defaults to this chat, reason?: one sentence why the chat is no longer needed, max 300 characters } (a proposal to archive a chat; showing it archives nothing, the human clicks). '
      + 'Show it when the user asks whether a chat can be archived and it can, or when the work of this chat is finished or taken over by another chat. '
      + 'Do not show it while the chat has open work, a pending decision or plan approval, or running subchats, and do not repeat it after the human postponed or ignored it; '
      + 'harness_unlock { harness: harness id from harness_list } (the active usage-limit lockouts of one harness with an Unlock button the human clicks; showing it unlocks nothing; '
      + 'show it instead of telling the user to open harness diagnostics when a lockout blocks requested work although quota is, or may be, available); '
      + 'todo { todo_ids: 1-20 todo ids, mode?: card|list|tree }; '
      + 'app { app_id: id from app_list, view?: status|embed } (status: live status with Start/Stop/Restart buttons the human clicks; '
      + 'embed: the app\'s declared widget view from .cretli/apps.json in a sandboxed frame through the Cretli proxy, a stopped app shows Start for the human; showing it never starts or stops the app); '
      + 'decision { decision_id: a decision card of this workspace, e.g. from decision_request or todo_show pending_decision } (the human resolves it inline); '
      + 'browser_handoff { browserSessionId, browserTabId } for built-in HTTPS Browser login, CAPTCHA or 2FA, or { tabId } for an agent Chrome tab after chrome_ext_focus. End the turn after showing it. Never request credentials. The chat resumes on human confirmation. '
      + 'desktop { title: co kliknąć i po co (1–200 znaków), region?: { x, y, w, h } wycinek monitora głównego w ułamkach klatki (0 <= x,y < 1, 0.02 <= w,h <= 1, x+w <= 1, y+h <= 1) }; użyj, gdy agent nie może sam kliknąć elementu. Region jest propozycją, którą człowiek może zmienić; tylko człowiek łączy się i włącza sterowanie. '
      + 'android { serial } (a chat-scoped Android screenshot/Live card; observe takes no lease; human control is explicit and waits for the current owner to release). '
      + 'usage { chat_id?: limit totals to one chat } (read-only usage and plan limits). For API key spending, budgets and title or suggestion costs use usage with empty props. '
      + 'custom:<id> { props matching the package propsSchema } (a custom widget package from .cretli/widgets/<id>/ of this workspace or the user\'s global data/widgets/<id>/; '
      + 'list them with widget_list, check one with widget_validate; it renders after the human approves that exact version). '
      + `settings { section, tab? } (one Settings section embedded in the chat, the human changes it there; showing it never changes a setting). Sections: ${describeSettingsWidgetSections()}. `
      + 'Use settings for a human-only settings step, e.g. section connection-network to reinstall the Windows network helper or change the port exposure policy, '
      + 'or section watcher to let the human switch this workspace\'s Watcher mode or pause it, '
      + 'section harness-claude-keys for Anthropic API or interface-voice-engines for OpenAI API (human opens key settings and can test a sample request), '
      + 'section connection-companion to let the human show the QR code that signs a new phone in to the Crejt Cretli app (not connection-devices, whose QR is for Android Wireless debugging), '
      + 'section connection-devices to let the human connect an Android phone or tablet (helper over USB from the Crejt Cretli phone app, or Wi-Fi pairing) and add it to the test pool, '
      + 'or section android-play to let the human import the Google Play upload keys of every app in the import folder with one approval, or section android-play tab auto, with optional packageName, mode (prepare5s|30m|1h|4h|eod|permanent) and buildFolder (absolute path) as your proposal that the human applies, to show the auto-approval and trusted build folder card with your proposal (packageName, mode, buildFolder) instead of sending the human to Settings. '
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
      const summary = `Chat widget ${item.type} (${item.state})${fallback ? `\n${fallback}` : ''}`;
      // The history writer handles uncertain commits. Never retry with a second instance.
      if (deps.appendChatWidgetHistoryRecord) {
        try {
          const saved = await deps.appendChatWidgetHistoryRecord(ctx.chatId, item.id);
          if (saved.ok) return mcpTextResult(`${summary}\nCard already shown in chat. Do not emit a widget marker.`);
        } catch {
          // A legacy client can still display the stored instance from its marker.
        }
      }
      return mcpTextResult(`${summary}\ncretli-widget id=${item.id}`);
    },
  },
  {
    name: 'firebase_project',
    readOnly: true,
    description: 'Read the Firebase project ID assigned to this Cretli project. Use before Firebase work. Never implies deployment approval.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async handler(_args, { session }) {
      const id = readBinding(firebaseScope(resolveCretliToolContext(session)));
      return mcpToolResult(id ? `Firebase project: ${id}` : 'No Firebase project assigned.', { project_id: id || null });
    },
  },
  {
    name: 'firebase_login',
    readOnly: false,
    description: 'Check Firebase CLI access. Omit project_id to use the Firebase project assigned to this Cretli project. If needed, open a private Google sign-in card in this chat. Repeat with the same project_id while pending. Never ask for a code in chat. Ready means project read access only, never deployment consent.',
    inputSchema: { type: 'object', properties: { project_id: { type: 'string' } }, additionalProperties: false },
    async handler(args, { session }) {
      const ctx = resolveCretliToolContext(session);
      const project = args?.project_id ?? readBinding(firebaseScope(ctx));
      if (!validProjectId(project)) {
        return mcpToolResult('Assign a project in Firebase settings or provide a valid project_id.', { state: 'invalid_request' });
      }
      const state = await firebaseLogin(ctx.chatId, project);
      const hint = state === 'pending' ? ' Call firebase_login again with the same project_id to continue waiting.'
        : state === 'cli_unavailable' ? ' See docs/firebase.md for the pinned CLI installation.' : '';
      return mcpToolResult(`Firebase ${project}: ${state}.${hint}`, { state, project_id: project });
    },
  },
  {
    name: 'secret_request',
    readOnly: false,
    description: 'Ask the human for a secret (API token, password, return URL) in a masked card in this chat. '
      + 'The value goes from the card straight to the file data/secrets/<name> (mode 600, atomic write) and never comes back to you: '
      + 'the result is only { stored, name, length, fingerprint } (SHA-256, 8 hex chars). '
      + 'Args: name (file name, ^[a-z0-9][a-z0-9._-]{0,63}$, no path), label (what to enter), validate? single_line (default) | any | url, wait_ms? (default 25000, max 55000). '
      + 'An existing file is replaced only if the human ticks Replace. The card expires after 10 minutes. '
      + 'While the human has not answered the result says pending: call secret_request again with the same name to keep waiting (no second card). '
      + 'Never ask the human to paste a secret into the chat; use this tool.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        label: { type: 'string' },
        validate: { type: 'string', enum: [...SECRET_VALIDATE_KINDS] },
        wait_ms: { type: 'number' },
      },
      required: ['name', 'label'],
    },
    async handler(args, { session }) {
      const chatId = String(session?.chatId || '').trim();
      if (!chatId) throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'secret_request needs a calling chat session (the card is shown in that chat).');
      const input = readSecretRequestArgs(args);
      const ctx = resolveCretliToolContext(session);
      const bridge = getSecretRequestBridge();
      let request;
      try {
        request = bridge.request({ chatId: ctx.chatId, name: input.name, label: input.label, validate: input.validate });
      } catch (error) {
        throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, `secret_request: ${String(/** @type {any} */ (error)?.code || 'request_failed')}`);
      }
      const outcome = await bridge.wait(request.widgetId, input.waitMs);
      if (!outcome) {
        const pending = { stored: false, name: input.name, state: 'pending', expiresAt: request.expiresAt };
        return mcpToolResult(`Secret request "${input.name}" is waiting for the human (card in this chat, expires ${request.expiresAt}). `
          + 'Call secret_request again with the same name to keep waiting.', pending);
      }
      if (outcome.stored) {
        const summary = { stored: true, name: outcome.name, length: outcome.length, fingerprint: outcome.fingerprint };
        return mcpToolResult(`Secret stored: ${JSON.stringify(summary)} in data/secrets/${outcome.name}${outcome.replaced ? ' (replaced the previous file)' : ''}.`, summary);
      }
      const expired = { stored: false, name: outcome.name, state: 'expired', reason: /** @type {any} */ (outcome).reason };
      return mcpToolResult(`Secret not stored: ${JSON.stringify(expired)}. Nothing was written.`, expired);
    },
  },
  {
    name: 'widget_list',
    readOnly: true,
    description: 'List the chat widget types widget_show accepts in this project: built-in types, custom widget packages '
      + '(.cretli/widgets/<id>/ of this workspace and the user\'s global data/widgets/<id>/, shown as type custom:<id> with validity, enabled flag, tools and hash) '
      + 'and registry apps that declare a widget (type app, view embed). Read-only.',
    inputSchema: { type: 'object', properties: {} },
    async handler(_args, { session }) {
      const ctx = resolveCretliToolContext(session);
      const builtin = listChatWidgetTypes().filter((type) => !isServerOnlyChatWidgetType(type));
      const service = getCustomWidgetService();
      const packages = service
        ? service.list({ workspaceDir: ctx.workspaceFolder }).map((row) => ({
          type: row.type, id: row.id, scope: row.scope, title: row.title, valid: row.valid, enabled: row.enabled,
          tools: row.tools, hash: row.hash, errors: row.errors.map((/** @type {any} */ entry) => entry.code),
        }))
        : [];
      const report = await readAppsStatus(ctx);
      const apps = Array.isArray(report?.apps)
        ? report.apps.filter((/** @type {any} */ app) => app?.widget).map((/** @type {any} */ app) => ({
          type: 'app', props: { app_id: app.id, view: 'embed' }, title: String(app.widget.title || app.name || app.id),
          tools: Array.isArray(app.widget.permissions?.tools) ? app.widget.permissions.tools : [],
        }))
        : [];
      const lines = [
        `Built-in: ${builtin.join(', ')}`,
        packages.length
          ? `Custom packages:\n${packages.map((row) => `- ${row.type} "${row.title || row.id}" (${row.scope}${row.valid ? '' : `, invalid: ${row.errors.join(', ')}`}${row.enabled ? '' : ', disabled'})${row.tools.length ? ` tools: ${row.tools.join(', ')}` : ''}`).join('\n')}`
          : 'Custom packages: none (create .cretli/widgets/<id>/widget.json + index.html; see docs/chat-widgets.md).',
        apps.length ? `App widgets:\n${apps.map((row) => `- app ${row.props.app_id} "${row.title}"${row.tools.length ? ` tools: ${row.tools.join(', ')}` : ''}`).join('\n')}` : 'App widgets: none.',
      ];
      return mcpToolResult(lines.join('\n'), { builtin, packages, apps });
    },
  },
  {
    name: 'widget_validate',
    readOnly: true,
    description: 'Validate one custom widget package by id (workspace .cretli/widgets/<id>/ first, else the global one): manifest errors, a missing entry, '
      + 'tools outside the builtin catalog, invalid CSP domains, symlinks or files outside the package, size limits. Returns the hash a consent would bind to. Read-only.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    async handler(args, { session }) {
      const ctx = resolveCretliToolContext(session);
      const raw = typeof args?.id === 'string' ? args.id.trim() : '';
      const id = raw.startsWith('custom:') ? raw.slice('custom:'.length) : raw;
      if (!CUSTOM_WIDGET_ID_RE.test(id)) {
        throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'widget_validate: id must use lowercase letters, digits and "-" (1-63 characters).');
      }
      const pkg = describeWidgetPackage(requireCustomWidgets().resolvePackage(id, ctx.workspaceFolder));
      const summary = pkg.valid
        ? `Widget package ${pkg.type} is valid (${pkg.scope}, ${pkg.files.length} files, ${pkg.totalBytes} bytes, hash ${pkg.hash}). Tools: ${pkg.tools.join(', ') || 'none'}.`
        : `Widget package ${pkg.type} is not valid:\n${pkg.errors.map((entry) => `- ${entry.code}${entry.path ? ` (${entry.path})` : ''}: ${entry.message}`).join('\n')}`;
      return mcpToolResult(`${summary}\nLimits: ${CUSTOM_WIDGET_LIMITS.maxFiles} files, ${CUSTOM_WIDGET_LIMITS.maxFileBytes} bytes per file, ${CUSTOM_WIDGET_LIMITS.maxTotalBytes} bytes in total.`, pkg);
    },
  },
]);
