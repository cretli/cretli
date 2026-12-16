/**
 * Google Play MCP tools. The agent reads the release state and proposes actions; each action
 * raises a chat card and runs only after the owner approves it there.
 */

import path from 'node:path';
import { MCP_PLAY_TOOL_NAMES as N } from '../mcp-tool-names.js';
import { getPlayRequests, PLAY_ACTIONS } from '../../android/play/requests.js';
import { mcpToolResult } from './result.js';

export const PLAY_WAIT_MS = 20_000;

const SETUP_HINT = 'The human sets this up once in Devices → Android → Google Play for this folder.';
const HINTS = Object.freeze({
  'needs-secret-store-configuration': 'The Play secret store is not configured on the server (docs/android-google-play.md).',
  'oauth-not-connected': SETUP_HINT,
  'oauth-config-changed': SETUP_HINT,
  'needs-signing-configuration': SETUP_HINT,
  'version-code-not-higher-than-play': 'Read play_status with package_name and pick a higher version_code, or publish the existing draft.',
  'internal-draft-release-exists': 'Publish it with action publish_draft.',
  'production-draft-release-exists': 'Publish it with action publish_draft.',
  'existing-release-requires-reconciliation': 'Check play_status. An unfinished release alone does not mean a chat card is pending.',
  'play-request-already-open': 'Another proposal is being checked. Read play_status again shortly.',
  'build-folder-not-git': 'Choose a build folder inside a Git repository.',
  'build-folder-dirty': 'Commit or remove local and untracked changes in every listed repository before proposing the release again.',
  'build-folder-changed-since-approval': 'The checked-out commit or working tree changed after approval. Review the build source and propose prepare again.',
  'build-folder-changed-during-build': 'The checked-out commit or working tree changed during the build. Review the build source and propose prepare again.',
  'build-folder-git-failed': 'Git could not inspect the build repositories. Check that Git is installed and the repositories are accessible, then retry.',
  'build-folder-include-missing': 'Create or correct the listed includeBuild directory before proposing the release again.',
  'build-folder-include-unresolved': 'Use complete literal includeBuild calls outside strings and ambiguous syntax. Only unambiguous comments may contain ignored occurrences.',
  'invalid-workspace-folder': 'The folder path is not valid for Google Play settings.',
});

function navigationHint(request, chatId) {
  if (!request) return '';
  const pending = request.state === 'pending';
  if (request.chatId === chatId) return pending ? 'The approval card is in this chat.' : 'Already approved and running in this chat.';
  const link = '?chat=' + encodeURIComponent(request.chatId);
  return (pending ? 'Approval is pending in another chat.' : 'Already approved and running in another chat.')
    + ` Include [Open chat](${link}) in your reply, translating the label. Do not call play_wait from here.`;
}

const failure = (err, chatId = '') => {
  const code = /** @type {any} */ (err)?.code || 'play-operation-failed';
  const openRequest = code === 'play-request-already-open' && err?.openRequest;
  const hint = navigationHint(openRequest, chatId) || HINTS[/** @type {keyof typeof HINTS} */ (code)];
  const detail = ['build-folder-dirty', 'build-folder-include-missing'].includes(code) && typeof /** @type {any} */ (err)?.detail === 'string' ? /** @type {any} */ (err).detail : undefined;
  return mcpToolResult([code, detail, hint].filter(Boolean).join(': '), { ok: false, error: code, ...(openRequest ? { openRequest } : {}), ...(detail ? { repositories: detail } : {}), ...(hint ? { hint } : {}) }, true);
};

const chatOf = (session) => String(session?.chatId || '').trim();

const inside = (parent, child) => {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
};

/**
 * A folder argument stays inside the chat workspace; the build folder may also be a sibling of it
 * (a release worktree), and is always printed on the card.
 */
function folderOf(session, value, { sibling = false } = {}) {
  const workspace = String(session?.workspaceFolder || '').trim();
  if (!workspace) throw Object.assign(new Error('workspace-required'), { code: 'workspace-required' });
  const folder = path.resolve(workspace, String(value || '.'));
  const root = sibling ? path.dirname(path.resolve(workspace)) : path.resolve(workspace);
  if (!inside(root, folder)) throw Object.assign(new Error('folder-outside-workspace'), { code: 'folder-outside-workspace' });
  return folder;
}

function requestResult(value) {
  const pending = value.state === 'pending';
  const text = pending ? 'Waiting for the human to answer the chat card. Call play_wait, or end the turn: the answer and result are posted to this chat as a new message, so do not ask the human to write back.'
    : value.state === 'running' ? (value.auto
      ? `Approved automatically by the owner's auto-approval setting (mode ${value.auto.mode}); no card was shown and the action is running (a build can take several minutes). Call play_wait.`
      : 'Approved; the action is running (a build can take several minutes). Call play_wait.')
      : `Play request ${value.state}${value.error ? `: ${value.error}` : ''}.`;
  const ok = !['failed', 'denied', 'expired'].includes(value.state);
  return mcpToolResult(`${text}\n${JSON.stringify(value)}`, { ok, ...value }, !ok);
}

/**
 * @param {{ requests?: ReturnType<typeof getPlayRequests>, waitMs?: number }} [options]
 */
export function createPlayMcpTools({ requests = null, waitMs = PLAY_WAIT_MS } = {}) {
  const svc = () => requests || getPlayRequests();
  const folderProperty = { type: 'string', maxLength: 1024, description: 'Android project folder with the Play credentials, inside the chat\'s project (default: the project folder).' };
  return [
    {
      name: N.status, readOnly: true,
      description: 'Google Play state of an Android folder: configured/connected/signing flags and the last prepared release plus any open request and its chat; with package_name also the Play tracks and uploaded version codes. Changes nothing.',
      inputSchema: { type: 'object', properties: { folder: folderProperty, package_name: { type: 'string', maxLength: 200 } }, additionalProperties: false },
      async handler(args, /** @type {{ session?: Record<string, any> }} */ { session } = {}) {
        try {
          const value = await svc().status(folderOf(session, args?.folder), args?.package_name);
          const hint = navigationHint(value.openRequest, chatOf(session)) || (value.release?.state === 'ready'
            ? 'Prepared release, no pending approval card. If publication of this version is intended, propose submit in this chat.' : '');
          const result = hint ? { ...value, hint } : value;
          return mcpToolResult(JSON.stringify(result), { ok: true, ...result });
        } catch (err) { return failure(err); }
      },
    },
    {
      name: N.request, readOnly: false,
      description: 'Propose one Google Play action; a chat card asks the human to approve or reject it and it runs only on approval. prepare = build, sign, upload and validate a new version (nothing is published); submit = publish the prepared release; publish_draft = publish the draft release already on a track; reconcile = archive an unfinished release after the human checked Play Console; trust_folder = ask the owner to add build_folder to the trusted build folders of this folder (always a card). On the internal track the owner may have turned on auto-approval for a package (read it in play_status with package_name): then prepare, submit and publish_draft run without a card and the state is already running. reconcile and production releases always wait for the human, and a prepare whose build_folder lies outside the folder runs automatically only when the owner added that folder to the trusted build folders. You cannot turn auto-approval on or extend it. Do one action at a time, then play_wait; a result you are not waiting for arrives as a new chat message. If rejected, do not propose it again unless asked.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: [...PLAY_ACTIONS] },
          folder: folderProperty,
          build_folder: { type: 'string', maxLength: 1024, description: 'prepare: folder to build, e.g. a release worktree next to the workspace (default: folder). trust_folder: folder to trust.' },
          worktrees: { type: 'boolean', description: 'trust_folder: also trust the linked worktrees of its repository.' },
          package_name: { type: 'string', maxLength: 200, description: 'prepare, publish_draft.' },
          version_code: { type: 'integer', minimum: 1 },
          version_name: { type: 'string', maxLength: 100 },
          track: { type: 'string', enum: ['internal', 'production'], description: 'prepare, publish_draft (default internal).' },
          notes_pl: { type: 'string', maxLength: 500 },
          notes_en: { type: 'string', maxLength: 500 },
          upload_certificate: { type: 'string', maxLength: 100, description: 'prepare: expected upload certificate SHA-256, if known.' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      async handler(args = {}, /** @type {{ session?: Record<string, any> }} */ { session } = {}) {
        try {
          const chatId = chatOf(session);
          const created = await svc().propose({
            chatId,
            folder: folderOf(session, args.folder),
            action: args.action,
            args: {
              buildFolder: args.build_folder ? folderOf(session, args.build_folder, { sibling: true }) : undefined,
              packageName: args.package_name, versionCode: args.version_code, versionName: args.version_name,
              track: args.track, worktrees: args.worktrees, notesPl: args.notes_pl, notesEn: args.notes_en, uploadCertificate: args.upload_certificate,
            },
          });
          return requestResult(await svc().wait(created.requestId, chatId, waitMs));
        } catch (err) { return failure(err, chatOf(session)); }
      },
    },
    {
      name: N.wait, readOnly: true,
      description: 'Wait up to 20 s for a play_request of this chat: pending (card not answered), running, done, failed, denied or expired. Call again while pending or running.',
      inputSchema: { type: 'object', properties: { request_id: { type: 'string', maxLength: 64 } }, required: ['request_id'], additionalProperties: false },
      async handler(args, /** @type {{ session?: Record<string, any> }} */ { session } = {}) {
        try { return requestResult(await svc().wait(String(args?.request_id || ''), chatOf(session), waitMs)); }
        catch (err) { return failure(err); }
      },
    },
  ];
}

export const PLAY_MCP_TOOLS = Object.freeze(createPlayMcpTools());
