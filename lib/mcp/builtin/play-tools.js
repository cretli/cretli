/**
 * Google Play MCP tools. The agent reads the release state and proposes actions; each action
 * raises a chat card and runs only after the owner approves it there.
 */

import fs from 'node:fs';
import path from 'node:path';
import { MCP_PLAY_TOOL_NAMES as N } from '../mcp-tool-names.js';
import { getPlayRequests, PLAY_ACTIONS } from '../../android/play/requests.js';
import { LISTING_IMAGE_TYPES, LISTING_TEXT_LIMITS, readListing } from '../../android/play/listing.js';
import { mcpToolResult } from './result.js';

export const PLAY_WAIT_MS = 20_000;
const STATS_DAYS = 30;
const STATS_MAX_DAYS = 90;
const STATS_SETUP_HINT = 'The human sets up statistics once in Settings → Google Play → Install statistics; no MCP tool can do it.';

const SETUP_HINT = 'The human sets this up once in Settings → Devices → Google Play for this folder.';
const HINTS = Object.freeze({
  'needs-secret-store-configuration': 'The Play secret store is not configured on the server (docs/android-google-play.md).',
  'oauth-not-connected': SETUP_HINT,
  'oauth-config-changed': SETUP_HINT,
  'owner-not-configured': 'Set the Cretli owner password first.',
  'reports-not-connected': STATS_SETUP_HINT,
  'reports-bucket-required': STATS_SETUP_HINT,
  'reports-access-denied': 'The connected Google account cannot read the reports bucket. ' + STATS_SETUP_HINT,
  'reports-bucket-not-found': STATS_SETUP_HINT,
  'reports-api-disabled': 'Enable the Cloud Storage JSON API in the Google Cloud project of the OAuth client.',
  'needs-signing-configuration': SETUP_HINT,
  'version-code-not-higher-than-play': 'Read play_status with package_name and pick a higher version_code, or publish the existing draft.',
  'internal-draft-release-exists': 'Publish it with action publish_draft.',
  'production-draft-release-exists': 'Publish it with action publish_draft.',
  'existing-release-requires-reconciliation': 'Check play_status. An unfinished release alone does not mean a chat card is pending.',
  'version-not-released-internally': 'Only a version completed on the internal track can be promoted. Read play_status with package_name.',
  'version-code-not-higher-than-track': 'The target track already has this or a higher version. Read play_status with package_name.',
  'beta-release-needs-console-reconciliation': 'Open testing has a staged, halted or non-empty draft release. The human must finish or discard it in Play Console.',
  'track-changed-since-approval': 'The target track or bundle changed after the card was shown. Read play_status and propose promote again.',
  'play-request-already-open': 'Another proposal is being checked. Read play_status again shortly.',
  'build-folder-not-git': 'Choose a build folder inside a Git repository.',
  'build-folder-dirty': 'Commit or remove local and untracked changes in every listed repository before proposing the release again.',
  'build-folder-changed-since-approval': 'The checked-out commit or working tree changed after approval. Review the build source and propose prepare again.',
  'build-folder-changed-during-build': 'The checked-out commit or working tree changed during the build. Review the build source and propose prepare again.',
  'build-folder-git-failed': 'Git could not inspect the build repositories. Check that Git is installed and the repositories are accessible, then retry.',
  'build-folder-include-missing': 'Create or correct the listed includeBuild directory before proposing the release again.',
  'build-folder-include-unresolved': 'Use complete literal includeBuild calls outside strings and ambiguous syntax. Only unambiguous comments may contain ignored occurrences.',
  'invalid-workspace-folder': 'The folder path is not valid for Google Play settings.',
  'listing-new-language-needs-all-texts': 'A new language needs title, short_description and full_description.',
  'listing-image-count': 'Each listed image type is replaced as a whole; pass the full ordered set.',
  'listing-image-wrong-size': 'featureGraphic is 1024x500, icon 512x512, screenshot sides 320-3840 px.',
  'listing-changed-since-approval': 'The listing on Play changed after the card was shown. Read play_listing and propose listing again.',
  'listing-file-changed-since-approval': 'An image file changed after the card was shown. Propose listing again.',
  'changes-already-in-review': 'Play already has changes in review and Cretli does not cancel them. Propose listing again after the review ends.',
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
  const detail = (['build-folder-dirty', 'build-folder-include-missing'].includes(code) || code.startsWith('listing-')) && typeof /** @type {any} */ (err)?.detail === 'string' ? /** @type {any} */ (err).detail : undefined;
  return mcpToolResult([code, detail, hint].filter(Boolean).join(': '), { ok: false, error: code, ...(openRequest ? { openRequest } : {}), ...(detail ? (code.startsWith('listing-') ? { detail } : { repositories: detail }) : {}), ...(hint ? { hint } : {}) }, true);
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

/** Image paths of a listing change: real files inside the chat workspace, so a symlink cannot leave it. */
function listingImages(session, images) {
  if (!images) return {};
  const workspace = fs.realpathSync(folderOf(session, '.'));
  return Object.fromEntries(Object.entries(images).map(([type, list]) => [type, (Array.isArray(list) ? list : []).map((value) => {
    let real;
    try { real = fs.realpathSync(path.resolve(workspace, String(value))); }
    catch { throw Object.assign(new Error('listing-image-unreadable'), { code: 'listing-image-unreadable', detail: path.basename(String(value)) }); }
    if (!inside(workspace, real)) throw Object.assign(new Error('folder-outside-workspace'), { code: 'folder-outside-workspace' });
    return real;
  })]));
}

/** A folder that is the workspace of an existing chat, i.e. a project the owner already works in. */
async function isKnownProject(folder) {
  const { peekChatsAsync } = await import('../../persist/chats-persist.js');
  return (await peekChatsAsync()).some((chat) => chat.workspaceFolder && path.resolve(chat.workspaceFolder) === folder);
}

/**
 * `trust_folder` may name another project of the owner: trusted build folders belong to a project, and the card
 * the owner must approve prints that project and the folder. Every other action stays inside the chat workspace.
 * @returns {Promise<{ folder: string, buildFolder: string | undefined }>}
 */
async function trustTarget(session, args, known) {
  const workspace = String(session?.workspaceFolder || '').trim();
  const requested = args.folder ? path.resolve(workspace || '/', String(args.folder)) : '';
  if (requested && workspace && !inside(path.resolve(workspace), requested)) {
    if (!(await known(requested))) throw Object.assign(new Error('folder-outside-workspace'), { code: 'folder-outside-workspace' });
    const project = { workspaceFolder: requested };
    return { folder: requested, buildFolder: args.build_folder ? folderOf(project, args.build_folder, { sibling: true }) : undefined };
  }
  return { folder: folderOf(session, args.folder), buildFolder: args.build_folder ? folderOf(session, args.build_folder, { sibling: true }) : undefined };
}

/** The panel's statistics reader for the installation owner. Imported lazily: the routes module pulls in the web stack. */
async function defaultInstallStats() {
  const [{ createPlayStats }, { getInstallationOwnerIdentity }] = await Promise.all([import('../../android/play/routes.js'), import('../../auth.js')]);
  const owner = getInstallationOwnerIdentity();
  if (!owner) throw Object.assign(new Error('owner-not-configured'), { code: 'owner-not-configured' });
  return { stats: createPlayStats({ vault: getPlayRequests().service.vault }), owner };
}

/** Totals over the newest `count` days; a metric with no known value stays `null`, never 0. */
function periodOf(overview, count) {
  if (!overview) return null;
  const days = overview.days.slice(-count);
  const total = (name) => {
    const known = days.map((day) => day[name]).filter((value) => value !== null);
    return known.length ? known.reduce((sum, value) => sum + value, 0) : null;
  };
  return { date: overview.date, activeDevices: overview.active, from: days[0].date, installs: total('installs'), uninstalls: total('uninstalls'), upgrades: total('upgrades'), days };
}

/**
 * @param {{ requests?: ReturnType<typeof getPlayRequests>, waitMs?: number, knownProject?: (folder: string) => Promise<boolean>, installStats?: () => Promise<{ stats: any, owner: string }> }} [options]
 */
export function createPlayMcpTools({ requests = null, waitMs = PLAY_WAIT_MS, knownProject = isKnownProject, installStats = defaultInstallStats } = {}) {
  const svc = () => requests || getPlayRequests();
  const folderProperty = { type: 'string', maxLength: 1024, description: 'Android project folder with the Play credentials, inside the chat\'s project (default: the project folder).' };
  // One reader per tool set, so its cache of report files survives between calls.
  let reader = null;
  return [
    {
      name: N.installStats, readOnly: true,
      description: 'Google Play install statistics of the developer account, from the monthly reports (3 to 7 days late, so always state the data date). Without package_name: every app with its active devices. With package_name: installs, uninstalls, updates per day and the split by version, country, device and Android version. null means unknown, not zero. Read-only; the human connects statistics in Settings → Google Play.',
      inputSchema: {
        type: 'object',
        properties: {
          package_name: { type: 'string', maxLength: 200 },
          days: { type: 'integer', minimum: 1, maximum: STATS_MAX_DAYS, description: `With package_name: days counted back from the newest report day (default ${STATS_DAYS}).` },
        },
        additionalProperties: false,
      },
      async handler(args = {}) {
        try {
          reader ||= await installStats();
          const { stats, owner } = reader;
          let value;
          if (args.package_name) {
            const { overview, ...rest } = await stats.app(owner, args.package_name);
            const count = Math.min(STATS_MAX_DAYS, Math.max(1, Math.trunc(Number(args.days)) || STATS_DAYS));
            value = { ...rest, overview: periodOf(overview, count) };
          } else value = await stats.apps(owner);
          return mcpToolResult(JSON.stringify(value), { ok: true, ...value });
        } catch (err) {
          // A failed setup lookup is retried on the next call.
          if (err?.code === 'owner-not-configured') reader = null;
          return failure(err);
        }
      },
    },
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
      name: N.listing, readOnly: true,
      description: 'Read the Google Play store listing of an app: title, short and full description of every language; with language also the hashes of its current graphics per type. Changes nothing. To change texts or upload screenshots, the icon or the feature graphic, use play_request with action listing (no browser needed).',
      inputSchema: {
        type: 'object',
        properties: { folder: folderProperty, package_name: { type: 'string', maxLength: 200 }, language: { type: 'string', maxLength: 20, description: 'e.g. en-US, pl-PL' } },
        required: ['package_name'],
        additionalProperties: false,
      },
      async handler(args = {}, /** @type {{ session?: Record<string, any> }} */ { session } = {}) {
        try {
          const value = await svc().listing(folderOf(session, args.folder), args.package_name, args.language);
          return mcpToolResult(JSON.stringify(value), { ok: true, ...value });
        } catch (err) { return failure(err); }
      },
    },
    {
      name: N.request, readOnly: false,
      description: 'Propose one Google Play action; a chat card asks the human to approve or reject it and it runs only on approval. prepare = build, sign, upload and validate a new version (nothing is published); submit = publish the prepared release; publish_draft = publish the draft release already on a track; promote = release a version already completed on the internal track to open testing (track beta) without a new build, always with a card; reconcile = archive an unfinished release after the human checked Play Console; listing = change the store listing of one language (package_name, language, any of title/short_description/full_description and images) and send it for Google review, always with a card; each image type given is replaced as a whole in the given order, and it fails instead of cancelling changes already in review; trust_folder = ask the owner to add build_folder to the trusted build folders of the folder (always a card; folder may name another project of the owner, and the card prints it). On the internal track the owner may have turned on auto-approval for a package (read it in play_status with package_name): then prepare, submit and publish_draft run without a card and the state is already running. promote, reconcile and production releases always wait for the human, and a prepare whose build_folder lies outside the folder runs automatically only when the owner added that folder to the trusted build folders. You cannot turn auto-approval on or extend it. Do one action at a time, then play_wait; a result you are not waiting for arrives as a new chat message. If rejected, do not propose it again unless asked.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: [...PLAY_ACTIONS] },
          folder: folderProperty,
          build_folder: { type: 'string', maxLength: 1024, description: 'prepare: folder to build, e.g. a release worktree next to the workspace (default: folder). trust_folder: folder to trust.' },
          worktrees: { type: 'boolean', description: 'trust_folder: also trust the linked worktrees of its repository.' },
          package_name: { type: 'string', maxLength: 200, description: 'prepare, publish_draft, promote, listing.' },
          version_code: { type: 'integer', minimum: 1 },
          version_name: { type: 'string', maxLength: 100 },
          track: { type: 'string', enum: ['internal', 'production', 'beta'], description: 'prepare, publish_draft: internal (default) or production. promote: beta (open testing, default).' },
          notes_pl: { type: 'string', maxLength: 500, description: 'prepare; promote (default: notes of the internal release).' },
          notes_en: { type: 'string', maxLength: 500, description: 'prepare; promote (default: notes of the internal release).' },
          upload_certificate: { type: 'string', maxLength: 100, description: 'prepare: expected upload certificate SHA-256, if known.' },
          language: { type: 'string', maxLength: 20, description: 'listing: e.g. en-US, pl-PL.' },
          title: { type: 'string', maxLength: LISTING_TEXT_LIMITS.title, description: 'listing' },
          short_description: { type: 'string', maxLength: LISTING_TEXT_LIMITS.shortDescription, description: 'listing' },
          full_description: { type: 'string', maxLength: LISTING_TEXT_LIMITS.fullDescription, description: 'listing' },
          images: {
            type: 'object',
            description: 'listing: PNG or JPEG paths inside the chat\'s project, per type, in display order.',
            properties: Object.fromEntries(Object.entries(LISTING_IMAGE_TYPES).map(([type, limits]) => [type, { type: 'array', items: { type: 'string', maxLength: 1024 }, minItems: limits.min, maxItems: limits.max }])),
            additionalProperties: false,
          },
        },
        required: ['action'],
        additionalProperties: false,
      },
      async handler(args = {}, /** @type {{ session?: Record<string, any> }} */ { session } = {}) {
        try {
          const chatId = chatOf(session);
          const target = args.action === 'trust_folder'
            ? await trustTarget(session, args, knownProject)
            : { folder: folderOf(session, args.folder), buildFolder: args.build_folder ? folderOf(session, args.build_folder, { sibling: true }) : undefined };
          const created = await svc().propose({
            chatId,
            folder: target.folder,
            action: args.action,
            args: {
              buildFolder: target.buildFolder,
              packageName: args.package_name, versionCode: args.version_code, versionName: args.version_name,
              track: args.track, worktrees: args.worktrees, notesPl: args.notes_pl, notesEn: args.notes_en, uploadCertificate: args.upload_certificate,
              ...(args.action === 'listing' ? {
                language: args.language,
                texts: { title: args.title, shortDescription: args.short_description, fullDescription: args.full_description },
                images: listingImages(session, args.images),
              } : {}),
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
