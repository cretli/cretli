/**
 * Builtin Cretli MCP Browser tools.
 *
 * Exposes the `browser_*` namespace of `lib/browser/agent-tools.js` to every
 * harness that receives the builtin Cretli MCP catalog, so an agent previews a
 * page in the Cretli Browser panel instead of launching its own Chromium.
 *
 * The security contract stays in the Browser module: each call rebuilds the
 * tools for the calling chat, so owner / workspace / chat scoping, the
 * plan/ask/review read-only split and the URL policy are enforced there. This
 * file only resolves the caller, names the tools and shapes the result:
 * - the owner is selected from the live chat/fork UI at the first Browser call
 *   and retained in that run's server snapshot across UI reconnects; a new run
 *   with no open UI gets the dedicated system owner and no user cookies;
 * - each call checks that a user owner's login remains valid and eligible;
 * - screenshots are written to a private temp file and returned as a path,
 *   because most harnesses only receive the text part of an MCP result.
 */

import {
  BROWSER_AGENT_READ_TOOLS,
  BROWSER_SYSTEM_OWNER_ID,
  buildBrowserAgentTools,
  getBrowserAgentRuntime,
  resolveBrowserChatOwner,
} from '../../browser/agent-tools.js';
import { BrowserError } from '../../browser/session-manager.js';
import { saveBrowserScreenshot } from '../../browser/screenshot-file.js';
import { redactText } from '../../browser/redaction.js';
import { loadChatsAsync } from '../../persist/chats-persist.js';
import { resolveCretliToolContext } from './tool-context.js';
import { mcpToolResult } from './result.js';
import { CretliMcpToolError, MCP_BUILTIN_ERROR_CODES } from './errors.js';
import { lookupMcpExecutionContext } from '../mcp-execution-registry.js';

/** Default DOM snapshot size over MCP; the caller may raise it up to the module cap. */
const MCP_DOM_DEFAULT_BYTES = 48 * 1024;

/** How far up the fork chain a delegated child may look for its owner. */
const MAX_OWNER_PARENT_DEPTH = 4;

/** Synthetic chat id the operator's browser session is bound to (no real chat exists). */
const OPERATOR_BROWSER_CHAT_ID = 'cretli-operator-browser';

/** Lead-ins that tell an agent this is the Browser panel of the Cretli UI. */
const MCP_DESCRIPTION_PREFIX = Object.freeze({
  browser_open:
    'Preview a web page in the Cretli built-in Browser (the Browser panel of the Cretli UI, visible to the user). '
    + 'Use this instead of launching your own Playwright/Chromium or looking for credentials: '
    + 'the session keeps what the user did in the panel, including a sign-in. '
    + 'A run whose first Browser call has no open chat UI gets a private system session, hidden from the user panel and without user cookies. Browser ownership remains stable for that run across UI disconnects and reconnects. '
    + 'Returns browserSessionId + browserTabId for the other browser_* tools. ',
  browser_sessions:
    'Cretli built-in Browser: sessions this chat may use (own, fork-parent, or unbound/adoptable). '
    + 'An empty list means none yet; call browser_open with a URL to adopt or create one. ',
  browser_screenshot:
    'Cretli built-in Browser: the image is saved to a temp file and its path is returned; open that file to see the page. ',
  browser_elements:
    'Cretli built-in Browser: visible interactive elements (including inside Lit shadow roots) so the page can be driven by role/name/text instead of screenshot pixel guessing. ',
});

/** Extra guidance appended to Browser errors an agent can act on. */
const BROWSER_ERROR_HINTS = Object.freeze({
  'session-limit':
    'The per-user Browser session cap is reached. Call browser_close on a session this chat may access, or ask the user to close one in the Browser panel.',
  'external-session-busy':
    'The external Chrome profile allows one Cretli Browser session and another chat, device or workspace holds it. Do not retry in a loop; ask the user to release it in the Browser panel ("Release external profile").',
  'forbidden-chat':
    'That Browser session belongs to another chat outside this fork tree. Call browser_open in this chat instead.',
  'forbidden-owner':
    'The current run is not authorized for that Browser owner. This does not mean another chat took the Browser. Call browser_open once to get a session for this run; retain its returned ids.',
  'owner-session-ended':
    'The login authorizing this run expired, signed out or became a Browser preview. Stop Browser actions and ask the user to sign in and start a new run. Repeated browser_open calls cannot restore this authorization.',
});

/**
 * Tool descriptions and schemas come from the Browser module itself, so the MCP
 * surface cannot drift from the SDK one. The placeholder context is never used:
 * only `description` and `inputSchema` are read.
 */
const TOOL_TEMPLATES = buildBrowserAgentTools({
  manager: /** @type {any} */ ({}),
  mode: 'agent',
  ownerSessionId: 'template',
  chatId: 'template',
  scope: { cwd: 'template' },
});

/**
 * Selects the initial owner for a run's browser_* calls. A signed-in user
 * attached now to the chat/fork parent wins; without a live UI the dedicated
 * system owner gets its own Chromium context and no user's cookies.
 *
 * A widget-only chat keeps the old fail-closed behaviour: the system owner is
 * an internal-run fallback, not a way to widen an external integration that
 * never had a Cretli login session.
 * @param {string} chatId
 * @param {Record<string, any>[]} chats
 * @param {import('../../browser/session-manager.js').BrowserSessionManager} manager
 * @returns {string}
 */
function resolveOwnerForChat(chatId, chats, manager) {
  let id = chatId;
  for (let depth = 0; id && depth <= MAX_OWNER_PARENT_DEPTH; depth += 1) {
    const owner = resolveBrowserChatOwner(id, manager);
    if (owner) return owner;
    const current = id;
    id = String(chats.find((chat) => chat?.id === current)?.forkParentChatId || '').trim();
  }
  const callingChat = chats.find((chat) => chat?.id === chatId);
  if (callingChat?.widgetInstallationId) return '';
  return BROWSER_SYSTEM_OWNER_ID;
}

/**
 * @param {any} err
 * @returns {CretliMcpToolError}
 */
function toBrowserToolError(err) {
  const status = Number(err?.status) || 0;
  const browserCode = String(err?.code || 'browser-error');
  const hint = BROWSER_ERROR_HINTS[browserCode];
  const message = `${browserCode}: ${redactText(err?.message || 'Browser error')}${hint ? ` ${hint}` : ''}`;
  const details = err?.reason ? { reason: String(err.reason), browserCode } : {};
  if (status === 404) return new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.NOT_FOUND, message, details);
  if (status === 409) return new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.CONFLICT, message, details);
  if (status === 401 || status === 403) return new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.OUT_OF_SCOPE, message, details);
  return new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, message, details);
}

/**
 * Formats a saved screenshot as a temp-file path. `agent-tools.js` already
 * persists the frame for every harness, so this only falls back to saving when
 * a manager returns inline base64 (defensive; keeps the MCP surface stable).
 * @param {string} chatId
 * @param {{ data?: string, path?: string }} frame
 * @returns {{ path: string, frame: Record<string, any> }}
 */
function screenshotResult(chatId, frame) {
  if (frame.path) return { path: frame.path, frame };
  const saved = saveBrowserScreenshot(chatId, frame);
  return { path: saved.path, frame: saved };
}

/**
 * @param {string} name
 * @param {Record<string, any>} args
 * @param {Record<string, any>} session
 */
export async function executeBrowserTool(name, args, session) {
  const ctx = resolveCretliToolContext(session);
  const manager = getBrowserAgentRuntime()?.manager;
  if (!manager) {
    throw new CretliMcpToolError(
      MCP_BUILTIN_ERROR_CODES.HARNESS_UNAVAILABLE,
      'The Cretli Browser runtime is not available here. It only runs inside the Cretli server (not in standalone stdio).',
    );
  }
  // An operator-mode external client has no chat: it acts through the system
  // owner's session (the same one chat-less Watcher runs use), never a user's.
  const operatorBrowser = !ctx.chatId && session?.operatorBrowser === true;
  if (!ctx.chatId && !operatorBrowser) {
    throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.OUT_OF_SCOPE, 'browser_* tools need the calling chat.');
  }
  const chats = operatorBrowser ? [] : await loadChatsAsync();
  const execution = session?.runId ? lookupMcpExecutionContext(session) : null;
  const currentRun = execution && execution.runId === session.runId
    && execution.chatId === ctx.chatId && execution.workspaceFolder === ctx.workspaceFolder
    && execution.workspaceFile === ctx.workspaceFile && execution.harness === ctx.harness
    ? execution : null;
  // The bridge context is reconstructed per request. Keep the first Browser
  // authorization in the server's run snapshot so UI reconnects cannot change
  // its identity. UI-less *new* runs still select the isolated system owner.
  const ownerSessionId = operatorBrowser ? BROWSER_SYSTEM_OWNER_ID
    : currentRun?.browserOwnerSessionId || resolveOwnerForChat(ctx.chatId, chats, manager);
  if (!ownerSessionId) {
    throw new CretliMcpToolError(
      MCP_BUILTIN_ERROR_CODES.OUT_OF_SCOPE,
      'No signed-in Cretli user is attached to this chat, so there is no Browser to act for. '
      + 'Ask the user to open this chat in the Cretli UI, then retry.',
    );
  }
  const liveMode = typeof session?.getMode === 'function' ? session.getMode() : ctx.mode;
  const tools = buildBrowserAgentTools({
    manager,
    // An unknown mode must never fall through to the agent default.
    mode: String(liveMode || '').trim() || 'plan',
    assignment: /** @type {any} */ (chats.find((chat) => chat?.id === ctx.chatId))?.delegationAssignment,
    ownerSessionId,
    validateOwnerSession: true,
    chatId: ctx.chatId || OPERATOR_BROWSER_CHAT_ID,
    scope: { workspaceFile: ctx.workspaceFile, workspaceFolder: ctx.workspaceFolder, cwd: ctx.workspaceFolder },
  });
  const tool = tools[name];
  if (!tool) {
    throw new CretliMcpToolError(
      MCP_BUILTIN_ERROR_CODES.PLAN_MODE_DENIED,
      `${name} changes browser state and is not available in a plan, ask or review run.`,
    );
  }

  if (currentRun && !currentRun.browserOwnerSessionId) currentRun.browserOwnerSessionId = ownerSessionId;

  const callArgs = name === 'browser_dom' && args.maxBytes == null
    ? { ...args, maxBytes: MCP_DOM_DEFAULT_BYTES }
    : args;
  let result;
  try {
    result = await tool.execute(callArgs);
  } catch (err) {
    if (err instanceof BrowserError || /^(trace-|invalid-duration|invalid-top-functions)/.test(String(err?.code || ''))) throw toBrowserToolError(err);
    throw err;
  }
  return result;
}

export const OPERATOR_PRIVATE_SESSION_NOTE = 'This is a private system-owner Browser session: the Cretli owner cannot see it in the Browser panel. '
  + 'Use browser_screenshot to show them what it displays.';

/** Format the shared executor's result for the text-only harness bridges. */
async function runBrowserTool(name, args, session) {
  const result = await executeBrowserTool(name, args, session);
  const chatId = String(session?.chatId || '').trim() || OPERATOR_BROWSER_CHAT_ID;

  if (name === 'browser_screenshot' && result?.frame) {
    const { path: file, frame } = screenshotResult(chatId, result.frame);
    const structured = { ok: true, frame: { ...frame, path: file } };
    return mcpToolResult(
      `Screenshot saved to ${file} (${frame.width}x${frame.height}, ${frame.bytes} bytes, ${frame.mimeType}). Open the file to view it.`
        + (frame.mediaUrl ? `\nPreview: ${frame.mediaUrl}` : ''),
      structured,
    );
  }
  // An operator session drives the private system-owner Browser, which no signed-in user sees.
  const operatorBrowser = !String(session?.chatId || '').trim() && session?.operatorBrowser === true;
  const payload = name === 'browser_open' && operatorBrowser && result && typeof result === 'object'
    ? { ...result, privateSession: true, note: OPERATOR_PRIVATE_SESSION_NOTE }
    : result;
  // Harness bridges forward the text part only, so it carries the whole payload.
  return mcpToolResult(JSON.stringify(payload), payload);
}

/**
 * Renamed tools must open with the "Canonical name: ... (formerly ...)." sentence
 * (checked by mcp-tool-names.test.js), so the Browser prefix goes after it.
 *
 * @param {string} name
 * @param {string} description
 * @returns {string}
 */
function describeBrowserTool(name, description) {
  const prefix = MCP_DESCRIPTION_PREFIX[name] || 'Cretli built-in Browser: ';
  const alias = /^(Canonical name: \S+ \(formerly \S+\)\. )([\s\S]*)$/.exec(description);
  return alias ? `${alias[1]}${prefix}${alias[2]}` : `${prefix}${description}`;
}

export const BROWSER_MCP_TOOLS = Object.freeze(
  Object.entries(TOOL_TEMPLATES).map(([name, template]) => ({
    name,
    readOnly: BROWSER_AGENT_READ_TOOLS.includes(name),
    description: describeBrowserTool(name, template.description),
    inputSchema: template.inputSchema,
    async handler(args, { session }) {
      return runBrowserTool(name, args && typeof args === 'object' ? /** @type {any} */ (args) : {}, session);
    },
  })),
);
