/**
 * Host side of the builtin MCP tools `deleg_settings` (read) and
 * `deleg_settings_set` (narrow workspace patch).
 *
 * Every identity used here comes from the in-process client context the host
 * built for the run (chat id, workspace, harness), never from tool arguments.
 * The catalog gate already refuses the write outside Agent mode and in Scout /
 * operator / feedback-triage chats; this module adds the chat checks: an
 * existing chat of this workspace that is not a delegation child (review or
 * otherwise), not a widget chat and not an automated Watcher cycle.
 */

import {
  buildAgentDelegationSettingsPatch,
  readDelegationSettingsState,
  summarizeAgentDelegationSettings,
  writeDelegationSettings,
} from '../delegation-settings-service.js';
import { describeCretliOwnUi } from '../browser/self-ui-info.js';
import { isFeedbackTriageReadOnlyChat, isScoutReadOnlyChat } from '../workspace-scout-chat.js';
import { WORKSPACE_WATCHER_ORCHESTRATOR_PICK_PURPOSE } from '../workspace-watcher-tree-owner.js';
import { CretliMcpToolError, MCP_BUILTIN_ERROR_CODES } from './builtin/errors.js';

/** Writable scope of the patch tool; every other scope is read-only. */
export const DELEGATION_SETTINGS_PATCH_SCOPE = 'workspace';

/**
 * @param {string} message
 * @returns {CretliMcpToolError}
 */
function outOfScope(message) {
  return new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.OUT_OF_SCOPE, message);
}

/**
 * Refuse callers that may not change settings. Returns the chat row.
 *
 * @param {Record<string, any>} context
 * @param {{ findChatById: (id: string) => Promise<Record<string, any> | null>, assertChatInWorkspace: (chat: any, folder: string, file?: string) => any }} deps
 * @returns {Promise<Record<string, any>>}
 */
export async function assertDelegationSettingsWriter(context, deps) {
  const chatId = String(context?.chatId || '').trim();
  const chat = chatId ? await deps.findChatById(chatId) : null;
  if (!chat) throw outOfScope('deleg_settings_set needs a Cretli chat session; this caller has none (external clients use the Settings UI).');
  deps.assertChatInWorkspace(chat, String(context?.workspaceFolder || ''), String(context?.workspaceFile || ''));
  if (String(chat.widgetInstallationId || '').trim()) {
    throw outOfScope('deleg_settings_set is not available to widget chats.');
  }
  if (String(chat.delegationParentChatId || '').trim() || String(chat.delegationId || '').trim()
    || String(chat.delegationAssignment || '').trim() || String(context?.delegationId || '').trim()) {
    throw outOfScope('deleg_settings_set is not available to delegation children (review, implement or fix runs). Ask the parent chat, or the user in Settings → Delegations.');
  }
  if (isScoutReadOnlyChat(chat) || isFeedbackTriageReadOnlyChat(chat)) {
    throw outOfScope('deleg_settings_set is not available to read-only Scout or triage chats.');
  }
  if (String(chat.pickPurpose || '').trim() === WORKSPACE_WATCHER_ORCHESTRATOR_PICK_PURPOSE) {
    throw outOfScope('deleg_settings_set is not available to Workspace Watcher cycle chats; settings change only on an explicit user instruction.');
  }
  return chat;
}

/**
 * @param {Record<string, any>} context in-process client context (host-trusted)
 * @param {string} op get | patch
 * @param {Record<string, any>} args
 * @param {{
 *   dataDir?: string,
 *   findChatById: (id: string) => Promise<Record<string, any> | null>,
 *   assertChatInWorkspace: (chat: any, folder: string, file?: string) => any,
 *   mode?: string,
 * }} deps
 * @returns {Promise<Record<string, any>>}
 */
export async function runDelegationSettingsControl(context, op, args, deps) {
  const workspaceFolder = String(context?.workspaceFolder || '').trim();
  if (!workspaceFolder) {
    throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.WORKSPACE_REQUIRED, 'Delegation settings need the chat workspace folder.');
  }
  const dataDir = deps.dataDir || undefined;
  if (op === 'get') {
    const state = readDelegationSettingsState({ workspaceFolder, dataDir });
    return {
      ok: true,
      workspaceFolder,
      writableScope: DELEGATION_SETTINGS_PATCH_SCOPE,
      ...state,
      agentWritable: summarizeAgentDelegationSettings(state),
      ui: describeCretliOwnUi({ workspaceFolder, workspaceFile: String(context?.workspaceFile || '') }),
    };
  }
  if (op !== 'patch') throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'Unknown delegation settings operation.');
  const chat = await assertDelegationSettingsWriter(context, deps);
  const scope = args?.scope === undefined ? DELEGATION_SETTINGS_PATCH_SCOPE : String(args.scope).trim().toLowerCase();
  if (scope !== DELEGATION_SETTINGS_PATCH_SCOPE) {
    throw new CretliMcpToolError(
      MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR,
      `scope=${scope || '(empty)'} is read-only: env and server-wide delegation settings cannot be changed from chat. Only scope=workspace is writable.`,
    );
  }
  const expectedRevision = typeof args?.expected_revision === 'string' ? args.expected_revision.trim() : '';
  if (!expectedRevision) {
    throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'expected_revision is required: read it with deleg_settings first.');
  }
  const { scope: _scope, expected_revision: _revision, ...requested } = args || {};
  const before = summarizeAgentDelegationSettings(readDelegationSettingsState({ workspaceFolder, dataDir }));
  let patch;
  try {
    patch = buildAgentDelegationSettingsPatch({ workspaceFolder, dataDir, patch: requested });
  } catch (err) {
    throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, String(/** @type {any} */ (err)?.message || err));
  }
  let state;
  try {
    state = writeDelegationSettings({
      workspaceFolder,
      dataDir,
      patch,
      expectedRevision,
      actor: {
        kind: 'mcp',
        chatId: String(chat.id || ''),
        harness: String(context?.harness || ''),
        mode: String(deps.mode || ''),
      },
      source: 'mcp:deleg_settings_set',
    });
  } catch (err) {
    const code = String(/** @type {any} */ (err)?.code || '');
    if (code === 'CONFLICT') {
      throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.CONFLICT, String(/** @type {any} */ (err).message), {
        reason: `current_revision=${String(/** @type {any} */ (err).currentRevision || '')}`,
      });
    }
    if (code === 'VALIDATION') throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, String(/** @type {any} */ (err).message));
    throw err;
  }
  return {
    ok: true,
    workspaceFolder,
    scope: DELEGATION_SETTINGS_PATCH_SCOPE,
    revision: state.revision,
    previousRevision: state.previousRevision,
    changed: Object.keys(state.changes),
    before,
    after: summarizeAgentDelegationSettings(state),
    reviewerPolicy: state.reviewerPolicy,
    effective: { review_fanout: state.effective.review_fanout },
    source: { review_fanout: state.source.review_fanout, reviewer_policy: state.source.reviewer_policy },
  };
}
