/**
 * Agent-proposed Google Play actions that wait for a human answer on a chat card
 * (`play_release` consent kind).
 *
 * An agent can only propose: nothing that changes Play runs here before `answer(..., 'approve')`,
 * which is reachable solely from the owner-session route. The card shows the exact values the
 * approved call will use, and the release service re-checks them at execution time.
 * Requests live in process memory; after a restart the card expires and the agent asks again.
 * The agent usually ends its turn before the human answers, so a result nobody is waiting for is
 * posted back to the chat as a new turn. A human approval is posted too, so the chat does not stay
 * silent while the action runs.
 */

import { isDeepStrictEqual } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { getInstallationOwnerIdentity } from '../../auth.js';
import { getConsentWidgetBridge } from '../../chat-widgets/types/consent.js';
import { PlayService, TRACKS, checkPromotion } from './service.js';
import { validateVersion } from './build.js';
import { fail } from './vault.js';
import { applyListing, planListing, readListing } from './listing.js';
import { AutoApprove, AUTO_ACTIONS, describeAutoMode, insidePath as insidePathOf, safeGit } from './auto-approve.js';

export const PLAY_CONSENT_KIND = 'play_release';
export const PLAY_ACTIONS = Object.freeze(['prepare', 'submit', 'publish_draft', 'promote', 'reconcile', 'trust_folder', 'listing']);
const REQUEST_TTL_MS = 30 * 60 * 1000;
const MAX_ENTRIES = 100;
const OPEN = new Set(['pending', 'running']);

/** Prompt of the turn that reports an answered card to the chat that proposed it. */
export function buildPlayResultPrompt({ requestId, action, state, error, stage, result, auto }) {
  if (state === 'running') {
    return [
      '[PLAY APPROVED]',
      `The human approved the Google Play card in Cretli (request ${requestId}).`,
      `Action: ${action}`,
      `The action is running (a build can take several minutes). Call play_wait with request_id ${requestId} and continue according to the result.`,
    ].join('\n');
  }
  return [
    '[PLAY RESULT]',
    auto
      ? `The Google Play request was approved automatically (mode ${auto.mode}${auto.expiresAt ? ` until ${new Date(auto.expiresAt).toISOString()}` : ''}) by the owner's auto-approval setting (request ${requestId}).`
      : `The human answered the Google Play card in Cretli (request ${requestId}).`,
    `Action: ${action}`,
    `State: ${state}${error ? ` (${error})` : ''}`,
    stage ? `Failed step: ${stage}` : '',
    result ? `Result: ${JSON.stringify(result)}` : '',
    state === 'denied' ? 'The human rejected it. Do not propose it again unless asked.' : 'Continue the work according to this result.',
  ].filter(Boolean).join('\n');
}

async function postResultToChat(chatId, value) {
  const { wakeChatWithHumanAnswer } = await import('../../decisions/decision-chat-wake.js');
  const prompt = buildPlayResultPrompt(value);
  const running = value.state === 'running';
  const sent = await wakeChatWithHumanAnswer({
    chatId, requestId: `play:${value.requestId}${running ? ':approved' : ''}`, prompt, queueWhenBusy: !running,
    displayText: `Google Play: ${value.action} — ${value.state}${value.error ? ` (${value.error})` : ''}`,
  });
  if (!sent.ok) console.warn('[cretli] play result not posted to chat', { chatId, delivery: sent.delivery, error: sent.error });
}

const errorCode = (error) => (/^[a-z0-9-]+$/.test(String(error?.code || '')) ? error.code : 'play-operation-failed');

/** Release fields safe to show to the agent and on the card (never paths or secrets). */
export function releaseSummary(release) {
  if (!release) return null;
  const { id, hash, packageName, versionCode, versionName, notes, fingerprint, certificateCompared, target, state, error, errorDetail, createdAt, submittedAt, commits } = release;
  return { id, hash, packageName, versionCode, versionName, notes, fingerprint, certificateCompared, target, state, error, errorDetail, createdAt, submittedAt, commits };
}

/** Every Git inspection runs without a shell, hooks, fsmonitor or inherited `GIT_*` variables. */
function gitOutput(repo, ...args) {
  try { return safeGit(repo, args); }
  catch { throw fail('build-folder-git-failed'); }
}

function gitRepository(folder) {
  try { return safeGit(folder, ['rev-parse', '--show-toplevel']); }
  catch (error) {
    if (error?.code === 'ENOENT') throw fail('build-folder-git-failed');
    for (let candidate = path.resolve(folder); ; candidate = path.dirname(candidate)) {
      if (fs.existsSync(path.join(candidate, '.git'))) throw fail('build-folder-git-failed');
      if (candidate === path.dirname(candidate)) break;
    }
    return null;
  }
}

/** Account for every raw includeBuild token; this bounded scanner refuses ambiguous language syntax. */
function gradleCode(source, kotlin) {
  // Extra delimiter quotes have different meanings in Gradle languages; never guess where their strings end.
  if (/"{4,}|'{4,}/.test(source)) throw fail('build-folder-include-unresolved');
  const code = source.split(''), tokens = source.split('');
  const comments = new Set();
  const mask = (chars, start, end) => { for (let at = start; at < end; at++) if (!/[\r\n]/.test(chars[at])) chars[at] = ' '; };
  const allowComment = (start, end) => {
    for (const token of source.slice(start, end).matchAll(/\bincludeBuild\b/g)) comments.add(start + token.index);
  };
  for (let at = 0; at < source.length;) {
    const start = at;
    if (source[at] === '"' || source[at] === "'") {
      const quote = source.startsWith(source[at].repeat(3), at) ? source[at].repeat(3) : source[at];
      at += quote.length;
      while (at < source.length && !source.startsWith(quote, at)) {
        if (source[at] === '\\' || source.startsWith('$' + '{', at) || (quote.length === 1 && /[\r\n]/.test(source[at]))) throw fail('build-folder-include-unresolved');
        at++;
      }
      if (at >= source.length) throw fail('build-folder-include-unresolved');
      at += quote.length;
      mask(tokens, start, at);
    } else if (source.startsWith('//', at)) {
      while (at < source.length && !/[\r\n]/.test(source[at])) at++;
      const prefix = source.slice(source.lastIndexOf('\n', start - 1) + 1, start);
      if (!prefix.trim()) allowComment(start, at);
      mask(code, start, at); mask(tokens, start, at);
    } else if (source.startsWith('/*', at)) {
      let depth = 1; at += 2;
      while (at < source.length && depth) {
        if (source.startsWith('/*', at)) {
          if (!kotlin) throw fail('build-folder-include-unresolved');
          depth++; at += 2;
        }
        else if (source.startsWith('*/', at)) { depth--; at += 2; }
        else at++;
      }
      if (depth) throw fail('build-folder-include-unresolved');
      const prefix = source.slice(source.lastIndexOf('\n', start - 1) + 1, start);
      const newline = source.indexOf('\n', at);
      const suffix = source.slice(at, newline === -1 ? source.length : newline);
      if (!prefix.trim() && !suffix.trim()) allowComment(start, at);
      mask(code, start, at); mask(tokens, start, at);
    } else {
      if (source[at] === '/' || source[at] === '\\' || source[at] === '$' || source.charCodeAt(at) === 96) throw fail('build-folder-include-unresolved');
      at++;
    }
  }
  for (const token of source.matchAll(/\bincludeBuild\b/g)) {
    if (!comments.has(token.index) && tokens.slice(token.index, token.index + 'includeBuild'.length).join('') !== 'includeBuild') throw fail('build-folder-include-unresolved');
  }
  return { code: code.join(''), tokens: tokens.join(''), ignored: comments.size };
}

/**
 * Resolve every includeBuild before creating either kind of request. A target that cannot be
 * identified as one complete literal is unsafe even for a manually approved card.
 */
function parseIncludeBuilds(buildFolder) {
  const settings = ['settings.gradle', 'settings.gradle.kts'].map((name) => path.join(buildFolder, name)).find((file) => fs.existsSync(file));
  if (!settings) return { dirs: [], uncertain: false };
  const source = fs.readFileSync(settings, 'utf8');
  if (!/\bincludeBuild\b/.test(source)) return { dirs: [], uncertain: false };
  const { code, tokens, ignored } = gradleCode(source, settings.endsWith('.kts'));
  const dirs = [];
  let recognised = 0;
  let uncertain = false;
  for (const token of tokens.matchAll(/\bincludeBuild\b/g)) {
    const rest = code.slice(token.index);
    const match = /^includeBuild\s*(\(?)\s*(?:"""([\s\S]*?)"""|"([^"\r\n]*)"|'([^'\r\n]*)')/.exec(rest);
    if (!match) throw fail('build-folder-include-unresolved');
    const raw = match[2] ?? match[3] ?? match[4];
    // Groovy single quotes preserve dollars literally; double/triple quotes may interpolate them.
    if (!raw.trim() || /[\\\n\r]/.test(raw) || (match[4] === undefined && raw.includes('$'))) throw fail('build-folder-include-unresolved');
    const tail = rest.slice(match[0].length);
    let after;
    if (match[1]) {
      const close = /^[\t \r\n]*\)/.exec(tail);
      if (!close) throw fail('build-folder-include-unresolved');
      after = tail.slice(close[0].length);
      if (!/^[\t ]*(?:\{|\}|;|\/\/|\r?\n|$)/.test(after)) throw fail('build-folder-include-unresolved');
    } else {
      after = tail;
      if (!/^[\t ]*(?:\{|\}|;|\/\/|\r?\n|$)/.test(after)) throw fail('build-folder-include-unresolved');
    }
    const continuation = after.trimStart();
    if (!match[1] && /^[+?.]/.test(continuation)) throw fail('build-folder-include-unresolved');
    // Auto accepts only an isolated call with a simple path. Broader literal syntax still gets repo checks.
    const prefix = source.slice(source.lastIndexOf('\n', token.index - 1) + 1, token.index);
    if (!/^[\t ]*$/.test(prefix) || /^[{+?.]/.test(continuation) || !/^includeBuild[\t ]*\([\t ]*(?:"[A-Za-z0-9_./ -]+"|'[A-Za-z0-9_./ -]+')\)[\t ]*(?:\/\/[^\r\n]*)?(?:\r?\n|$)/.test(source.slice(token.index))) uncertain = true;
    const dir = path.resolve(buildFolder, raw);
    const label = path.relative(buildFolder, dir) || '.';
    if (!fs.existsSync(dir)) throw Object.assign(fail('build-folder-include-missing'), { detail: label });
    dirs.push(dir);
    recognised++;
  }
  if (recognised + ignored !== [...source.matchAll(/\bincludeBuild\b/g)].length) throw fail('build-folder-include-unresolved');
  return { dirs, uncertain };
}

function includeBuildFolders(buildFolder) { return parseIncludeBuilds(buildFolder).dirs; }

/** `local.properties` as a plain key/value map; a missing file is empty. */
function localProperties(buildFolder) {
  let source;
  try { source = fs.readFileSync(path.join(buildFolder, 'local.properties'), 'utf8'); } catch (error) { if (error?.code === 'ENOENT') return new Map(); throw error; }
  return new Map([...source.matchAll(/^[\t ]*([^#!=:\s]+)[\t ]*[=:][\t ]*(.*?)[\t ]*$/gm)].map((match) => [match[1], match[2]]));
}

/**
 * Sources that `settings.gradle` attaches from outside the build folder through `projectDir`, as their repository
 * roots (or the folder itself when it is a Gradle module without Git). The expressions are not evaluated: every
 * string literal is tried as a path, and a `local.properties` value replaces the key and default it overrides.
 * A path assembled from fragments is not seen.
 */
function projectDirSources(buildFolder) {
  const settings = ['settings.gradle', 'settings.gradle.kts'].map((name) => path.join(buildFolder, name)).find((file) => fs.existsSync(file));
  if (!settings) return [];
  let source = fs.readFileSync(settings, 'utf8').replace(/\/\*[\s\S]*?\*\/|^[\t ]*\/\/.*$/gm, '');
  if (!/\bprojectDir\b/.test(source)) return [];
  const local = localProperties(buildFolder);
  source = source.replace(/getProperty\s*\(\s*(["'])([^"'\r\n]+)\1\s*,\s*(["'])[^"'\r\n]*\3\s*\)/g,
    (all, quote, key) => (local.has(key) ? `getProperty(${quote}${key}${quote})` : all));
  const found = new Set();
  for (const match of source.matchAll(/"([^"\r\n]*)"|'([^'\r\n]*)'/g)) {
    const literal = match[1] ?? match[2];
    const value = local.get(literal) ?? literal;
    if (!value.trim()) continue;
    const dir = path.resolve(buildFolder, value);
    let real;
    try { if (!fs.statSync(dir).isDirectory()) continue; real = fs.realpathSync(dir); } catch { continue; }
    if (insidePathOf(buildFolder, real)) continue;
    const repo = gitRepository(real);
    if (repo) found.add(fs.realpathSync(repo));
    else if (['build.gradle', 'build.gradle.kts'].some((name) => fs.existsSync(path.join(real, name)))) found.add(real);
  }
  found.delete(buildFolder);
  return [...found].sort();
}

function checkedRepositories(buildFolder) {
  const root = gitRepository(buildFolder);
  if (!root) throw fail('build-folder-not-git');
  const roots = new Set([root]);
  for (const included of [...includeBuildFolders(buildFolder), ...projectDirSources(buildFolder)]) {
    const repo = gitRepository(included);
    if (repo) roots.add(repo);
  }
  return [...roots].sort().map((repo) => ({ repo, label: repo === root ? '.' : path.relative(buildFolder, repo) || '.', commit: gitOutput(repo, 'rev-parse', 'HEAD') }));
}

function assertRepositoriesUnchanged(commits, errorCode = 'build-folder-changed-since-approval') {
  for (const expected of commits) {
    let actual, dirty;
    try { actual = gitOutput(expected.repo, 'rev-parse', 'HEAD'); dirty = gitOutput(expected.repo, 'status', '--porcelain', '--untracked-files=all'); }
    catch { throw fail(errorCode, 409); }
    if (actual !== expected.commit || dirty) throw fail(errorCode, 409);
  }
}

const sha256File = (file) => {
  try { return createHash('sha256').update(fs.readFileSync(file)).digest('hex'); } catch (error) { if (error?.code === 'ENOENT') return 'missing'; throw error; }
};

const realOf = (target) => fs.realpathSync(target);

/**
 * Canonical identity of the build source, taken in ONE synchronous step (no await inside or between the calls
 * that build it): real build folder, real `gradlew` target, real literal `includeBuild` directories, the
 * directory -> repository mapping with each repository's HEAD, and the hashes of the Gradle wrapper files (a
 * missing file is a marker). Compared again at the start of the run and right before `gradlew` is spawned.
 */
function takeSource(buildFolder) {
  const real = realOf(buildFolder);
  const repositories = checkedRepositories(real);
  const parsed = parseIncludeBuilds(real);
  const repoOf = (dir) => { const root = gitRepository(dir); return root ? realOf(root) : null; };
  const includes = [...new Set([...parsed.dirs.map(realOf), ...projectDirSources(real)])].sort();
  const identity = {
    buildFolder: real,
    gradlew: realOf(path.join(real, 'gradlew')),
    includes,
    uncertain: parsed.uncertain,
    mapping: [[real, repoOf(real)], ...includes.map((dir) => [dir, repoOf(dir)])].sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0)),
    repositories: repositories.map(({ label, repo, commit }) => [label, realOf(repo), commit]),
    files: {
      gradlew: sha256File(path.join(real, 'gradlew')),
      wrapperJar: sha256File(path.join(real, 'gradle', 'wrapper', 'gradle-wrapper.jar')),
      wrapperProperties: sha256File(path.join(real, 'gradle', 'wrapper', 'gradle-wrapper.properties')),
    },
  };
  return { identity, repositories };
}

function requireTrack(track) {
  if (!Object.hasOwn(TRACKS, track)) throw fail('invalid-release-track');
  return track;
}

/** @param {{ tracks?: any[] }} catalog */
function draftOf(catalog, track) {
  return catalog.tracks?.find((entry) => entry.track === track)?.releases?.find((release) => release.status === 'draft') || null;
}

/**
 * @param {{ service?: PlayService, ownerIdentity?: () => string, now?: () => number, ttlMs?: number,
 *   notify?: (chatId: string, value: any) => unknown, autoApprove?: AutoApprove }} [options]
 */
export function createPlayRequests({
  service = new PlayService(), ownerIdentity = getInstallationOwnerIdentity, now = Date.now, ttlMs = REQUEST_TTL_MS, notify = postResultToChat,
  autoApprove = new AutoApprove({ vault: service.vault, now }),
} = {}) {
  /** @type {Map<string, Record<string, any>>} */
  const entries = new Map();
  const observers = new Set();
  const emit = (event) => { for (const fn of observers) { try { fn(event); } catch { /* A card must never break a request. */ } } };

  const scopeOf = (folder) => {
    const owner = ownerIdentity();
    if (!owner) throw fail('owner-not-configured', 503);
    return owner + '\n' + path.resolve(folder);
  };

  const view = (entry) => ({
    requestId: entry.id, action: entry.action, state: entry.state,
    ...(entry.error ? { error: entry.error } : {}),
    ...(entry.stage ? { stage: entry.stage } : {}),
    ...(entry.result ? { result: entry.result } : {}),
    ...(entry.auto ? { auto: { mode: entry.auto.mode, ...(entry.auto.expiresAt ? { expiresAt: entry.auto.expiresAt } : {}) } } : {}),
  });

  /** Hash of the bundle an action touched: from the result, the card or (publish_draft) the catalog read while planning. */
  const hashOf = (entry) => String(entry.result?.hash || entry.card.hash || entry.planHash || '');

  /** After an auto-approved request ends: a separate settled result card and the audit log update. Never wakes the agent. */
  const reportAutoResult = (entry, state) => {
    const hash = hashOf(entry);
    try { autoApprove.updateLog(entry.scope, entry.id, { state, hash }); } catch { /* the audit log is best effort */ }
    const resultId = entry.id + ':result';
    const card = { ...entry.card, id: resultId, resultState: state, hash, hashShort: hash.slice(0, 12) };
    emit({ type: 'create', id: resultId, chatId: entry.chatId });
    emit({ type: 'settle', id: resultId, chatId: entry.chatId, outcome: 'completed', entry: card });
    emit({ type: 'result', id: resultId, chatId: entry.chatId, result: state, error: entry.error, stage: entry.stage });
  };

  const post = (entry) => {
    const value = view(entry);
    entry.posted = Promise.resolve()
      .then(() => notify(entry.chatId, value))
      .catch((error) => console.warn('[cretli] play result not posted to chat', { chatId: entry.chatId, error: error?.message || String(error) }));
  };

  const finish = (entry, state) => {
    entry.state = state;
    clearTimeout(entry.timer);
    if (state === 'done' || state === 'failed') {
      // The audit card of an automatic run is immutable; its outcome goes to a separate result card.
      if (entry.auto) reportAutoResult(entry, state);
      else emit({ type: 'result', id: entry.id, chatId: entry.chatId, result: state, error: entry.error, stage: entry.stage });
    }
    const awaited = entry.waiters.size > 0;
    for (const resolve of entry.waiters) resolve();
    entry.waiters.clear();
    // A pending play_wait delivers the result itself; an expired card had no human answer.
    if (awaited || state === 'expired') return;
    post(entry);
  };

  const expire = (entry) => {
    if (entry.state !== 'pending') return;
    finish(entry, 'expired');
    emit({ type: 'settle', id: entry.id, chatId: entry.chatId, outcome: 'timeout', entry: entry.card });
  };

  function requireReady(scope) {
    const status = service.status(scope);
    if (status.state === 'needs-secret-store-configuration') throw fail('needs-secret-store-configuration', 503);
    if (!status.connected) throw fail(status.reason || 'oauth-not-connected', 409);
    return status;
  }

  /**
   * A trusted build folder proposed by the agent: it is stored only when the human approves the card
   * (`trust_folder` is not in AUTO_ACTIONS). The card shows the resolved path, which must not move until then.
   */
  function planTrust(scope, folder, args) {
    const trustFolder = autoApprove.validateTrustPath(folder, path.resolve(args.buildFolder || folder));
    const worktrees = args.worktrees === true;
    return {
      card: { trustFolder, worktrees },
      run: async (ownerScope, _entry) => {
        if (autoApprove.validateTrustPath(folder, trustFolder) !== trustFolder) throw fail('build-folder-changed-since-approval', 409);
        autoApprove.addTrust(ownerScope, folder, { path: trustFolder, worktrees });
        return { trustFolder, worktrees };
      },
    };
  }

  /** Validates one proposal against the current state and builds the card and the deferred call. */
  async function plan(action, folder, args) {
    const scope = scopeOf(folder);
    if (action === 'trust_folder') return planTrust(scope, folder, args);
    const status = requireReady(scope);
    const release = status.release;
    const unfinished = release && release.state !== 'submitted';

    if (action === 'prepare') {
      if (!status.signingConfigured) throw fail('needs-signing-configuration', 409);
      if (unfinished) throw fail('existing-release-requires-reconciliation', 409);
      const buildFolder = path.resolve(args.buildFolder || folder);
      if (!fs.existsSync(path.join(buildFolder, 'gradlew'))) throw fail('gradle-wrapper-not-found');
      // Everything the later checks compare is frozen here, before the first await of this proposal.
      const { identity: frozen, repositories } = takeSource(buildFolder);
      const dirtyRepos = [];
      for (const repository of repositories) {
        let dirty;
        try { dirty = gitOutput(repository.repo, 'status', '--porcelain', '--untracked-files=all'); }
        catch { throw fail('build-folder-git-failed'); }
        if (dirty) dirtyRepos.push(repository.label);
      }
      if (dirtyRepos.length) throw Object.assign(fail('build-folder-dirty'), { detail: dirtyRepos.join(', ') });
      const commits = repositories.map(({ label: repository, commit }) => ({ repository, commit }));
      const config = {
        packageName: args.packageName, versionCode: args.versionCode, versionName: args.versionName,
        track: requireTrack(args.track || 'internal'), notes: { 'pl-PL': args.notesPl, 'en-US': args.notesEn },
        ...(args.uploadCertificate ? { uploadCertificate: args.uploadCertificate } : {}),
      };
      validateVersion(config);
      for (const text of Object.values(config.notes)) {
        if (typeof text !== 'string' || !text.trim() || text.length > 500) throw fail('release-notes-required');
      }
      // Fail early: the human should not approve a build that Play is bound to reject.
      const catalog = await service.catalog(scope, config.packageName);
      const codes = [
        ...(catalog.tracks || []).flatMap((entry) => (entry.releases || []).flatMap((r) => r.versionCodes || [])),
        ...(catalog.bundles || []).map((bundle) => bundle.versionCode),
      ].map(Number);
      if (config.versionCode <= Math.max(0, ...codes)) throw fail('version-code-not-higher-than-play');
      if (draftOf(catalog, config.track)) throw fail(config.track + '-draft-release-exists', 409);
      /** Unchanged path, mapping, wrapper hashes, `includeBuild` targets, HEAD and a clean tree: at run start and right before `gradlew`. */
      const verifyUnchanged = () => {
        let current;
        try { current = takeSource(buildFolder).identity; } catch { throw fail('build-folder-changed-since-approval', 409); }
        if (JSON.stringify(current) !== JSON.stringify(frozen)) throw fail('build-folder-changed-since-approval', 409);
        assertRepositoriesUnchanged(repositories);
      };
      return {
        card: { packageName: config.packageName, versionCode: config.versionCode, versionName: config.versionName, track: config.track, notes: config.notes, buildFolder, commits },
        source: { ...frozen, repositories: frozen.repositories.map((row) => row[1]) },
        run: async (ownerScope, entry) => {
          verifyUnchanged();
          if (entry.auto) recheckAutoSource(entry);
          const release = await service.prepare(ownerScope, frozen.buildFolder, { ...config, commits }, {
            verifySource: () => assertRepositoriesUnchanged(repositories, 'build-folder-changed-during-build'),
            verifyBeforeSpawn: () => { verifyUnchanged(); if (entry.auto) recheckAutoSource(entry); },
          });
          return releaseSummary(release);
        },
      };
    }

    if (action === 'submit') {
      if (release?.state !== 'ready') throw fail('release-not-ready-or-already-submitted', 409);
      const confirmation = { id: release.id, hash: release.hash, packageName: release.packageName, versionCode: release.versionCode, target: release.target, confirm: TRACKS[release.target] };
      return {
        releaseId: release.id,
        card: {
          packageName: release.packageName, versionCode: release.versionCode, versionName: release.versionName, track: release.target,
          notes: release.notes, hash: release.hash, fingerprint: release.fingerprint, certificateCompared: release.certificateCompared === true, commits: release.commits || [],
        },
        run: async (ownerScope, _entry) => releaseSummary(await service.submit(ownerScope, confirmation)),
      };
    }

    if (action === 'publish_draft') {
      const track = requireTrack(args.track || 'internal');
      const catalog = await service.catalog(scope, args.packageName);
      const draft = draftOf(catalog, track);
      if (!draft) throw fail('no-draft-release', 409);
      const versionCodes = (draft.versionCodes || []).map(String);
      const notes = Object.fromEntries((draft.releaseNotes || []).map((note) => [note.language, note.text]));
      const bundle = (catalog.bundles || []).find((item) => versionCodes.includes(String(item.versionCode)) && typeof item.sha256 === 'string' && item.sha256);
      return {
        planHash: bundle?.sha256 || '',
        card: { packageName: args.packageName, versionCodes, versionName: draft.name || '', track, notes },
        run: (ownerScope, _entry) => service.publishDraft(ownerScope, { packageName: args.packageName, track, versionCodes }),
      };
    }

    // A store listing change is public, so it is never in AUTO_ACTIONS: always a card.
    if (action === 'listing') {
      const planned = await planListing(service, scope, { packageName: args.packageName, language: args.language, texts: args.texts, images: args.images });
      const shortName = (file) => path.relative(fs.realpathSync(folder), file) || path.basename(file);
      return {
        card: {
          packageName: planned.packageName, language: planned.language, newLanguage: planned.newLanguage,
          texts: planned.fields,
          images: planned.files.map(({ type, files }) => ({
            type, replaces: planned.replaces[type],
            files: files.map((file) => ({ name: shortName(file.path), width: file.width, height: file.height, sha256: file.sha256 })),
          })),
        },
        run: (ownerScope, _entry) => applyListing(service, ownerScope, planned),
      };
    }

    // Open testing reaches people outside the team, so it is never in AUTO_ACTIONS: always a card.
    if (action === 'promote') {
      if (unfinished) throw fail('existing-release-requires-reconciliation', 409);
      const track = args.track || 'beta';
      const { packageName, versionCode } = args;
      validateVersion({ packageName, versionCode, versionName: 'promote' });
      const { source, hash, current, targetState } = checkPromotion(await service.catalog(scope, packageName), { track, versionCode });
      // The name of the internal release wins, so the card cannot show a label the testers never saw.
      const versionName = String(source.name || args.versionName || '');
      validateVersion({ packageName, versionCode, versionName });
      const noteOf = (language) => (source.releaseNotes || []).find((note) => note.language === language)?.text;
      const notes = { 'pl-PL': args.notesPl || noteOf('pl-PL'), 'en-US': args.notesEn || noteOf('en-US') };
      for (const text of Object.values(notes)) {
        if (typeof text !== 'string' || !text.trim() || text.length > 500) throw fail('release-notes-required');
      }
      const replaces = current.map((r) => `${r.name} (${r.versionCodes.join(', ')})`.trim()).join(', ');
      return {
        planHash: hash,
        card: { packageName, versionCode, versionName, track, notes, ...(replaces ? { replaces } : {}), ...(hash ? { hash } : {}) },
        run: (ownerScope, _entry) => service.promote(ownerScope, { packageName, versionCode, versionName, track, notes, targetState, hash }),
      };
    }

    if (!unfinished) throw fail('nothing-to-reconcile', 409);
    return {
      releaseId: release.id,
      card: { packageName: release.packageName, versionCode: release.versionCode, versionName: release.versionName, track: release.target, releaseState: release.state },
      run: (ownerScope, _entry) => service.exclusive(ownerScope, () => service.reconcile(ownerScope, release.id, 'RECONCILED IN PLAY CONSOLE')),
    };
  }

  // Share only navigation and release labels across chats, never the consent payload.
  function openRequest(folder) {
    const target = path.resolve(folder);
    const entry = [...entries.values()].find(e => e.folder === target && OPEN.has(e.state));
    if (!entry) return null;
    const { chatId, action, state, card } = entry;
    return { chatId, action, state, versionName: card.versionName, versionCode: card.versionCode,
      versionCodes: card.versionCodes, track: card.track };
  }

  /** Every place a prepare would touch, each needing its own cover. */
  function sourceTargets(source) {
    const targets = [source.buildFolder, ...source.repositories, ...source.includes];
    // A wrapper inside the build folder is covered with it; one that leaves it must be allowed on its own.
    if (!insidePathOf(source.buildFolder, source.gradlew)) targets.push(source.gradlew);
    return targets;
  }

  /** Folders the owner can trust together with the approval of a blocked card; empty when that would not help. */
  function trustOfferFor(scope, folder, source) {
    try { return autoApprove.offerTrust(scope, fs.realpathSync(folder), sourceTargets(source)); } catch { return []; }
  }

  /** Stores the folders shown on the card. Each must still resolve to the same path. */
  function trustOffered(entry, owner) {
    for (const { path: trustFolder } of entry.card.trustOffer) {
      if (autoApprove.validateTrustPath(entry.folder, trustFolder) !== trustFolder) throw fail('build-folder-changed-since-approval', 409);
    }
    for (const offer of entry.card.trustOffer) autoApprove.addTrust(owner + '\n' + entry.folder, entry.folder, offer);
  }

  /**
   * Whether every place a prepare would touch is inside the consent folder or a trusted build folder:
   * the build folder, each checked repository, each literal `includeBuild` target (even without Git)
   * and the real `gradlew` target, each judged on its own. Re-read from the trust slots on every call.
   * @returns {{ ok: boolean, trustedBy?: string, untrusted?: string }} `untrusted`: the folder whose trust would help
   */
  function autoSourceAllowed(scope, folder, source) {
    let consent;
    try { consent = fs.realpathSync(folder); } catch { return { ok: false }; }
    if (source.uncertain) return { ok: false };
    let trustedBy;
    for (const target of sourceTargets(source)) {
      const covered = autoApprove.covers(scope, consent, target);
      // A strict ancestor of the consent folder can never be trusted, so adding it is no remedy.
      if (!covered.ok) return insidePathOf(target, consent) ? { ok: false } : { ok: false, untrusted: target };
      if (covered.trustedBy && (target === source.buildFolder || !trustedBy)) trustedBy = covered.trustedBy;
    }
    return { ok: true, ...(trustedBy ? { trustedBy } : {}) };
  }

  /** Runs at the start of an auto-approved prepare and again right before `gradlew`: a removed trust entry stops it. */
  function recheckAutoSource(entry) {
    if (!entry.source) return;
    if (!autoSourceAllowed(entry.scope, entry.folder, entry.source).ok) throw fail('build-folder-changed-since-approval', 409);
  }

  /**
   * The auto-approval decision for one planned proposal, evaluated synchronously right after `plan()` (so a
   * setting removed or expired while a catalog call was pending is honoured). Any doubt or error means a card.
   * `blocked` names why a card is shown although the owner's setting is on.
   * @returns {{ setting?: { mode: string, expiresAt?: number, trustedBy?: string }, countdown?: string, blocked?: string, blockedFolder?: string, trustOffer?: Array<{ path: string, worktrees: boolean }> }}
   */
  function decideAuto(action, scope, folder, planned, generation = '') {
    try {
      if (!AUTO_ACTIONS.includes(action) || planned.card.track !== 'internal') return {};
      let trustedBy;
      if (action === 'prepare') {
        const allowed = autoSourceAllowed(scope, folder, planned.source);
        if (!allowed.ok) {
          return allowed.untrusted && autoApprove.enabled(scope, planned.card.packageName) ? { blocked: 'untrusted-build-folder', blockedFolder: allowed.untrusted, trustOffer: trustOfferFor(scope, folder, planned.source) } : {};
        }
        trustedBy = allowed.trustedBy;
      }
      if (!generation && action === 'prepare') {
        const grant = autoApprove.evaluate(scope, planned.card.packageName);
        if (grant.active && grant.mode === 'prepare5s') return { countdown: grant.generation };
      }
      const setting = autoApprove.decide(scope, planned.card.packageName, generation);
      return setting ? { setting: { ...setting, ...(trustedBy ? { trustedBy } : {}) } } : {};
    } catch { return {}; }
  }

  /** Starts the approved action; shared by the human `answer('approve')` and the internal `autoApprove`. */
  function execute(entry, owner) {
    entry.state = 'running';
    if (!entry.auto) emit({ type: 'result', id: entry.id, chatId: entry.chatId, result: 'running' });
    Promise.resolve()
      .then(() => entry.run(owner + '\n' + entry.folder, entry))
      .then((result) => { entry.result = result && typeof result === 'object' && !result.hash && entry.planHash ? { ...result, hash: entry.planHash } : result; finish(entry, 'done'); })
      .catch((error) => { entry.error = errorCode(error); if (error?.stage) entry.stage = error.stage; if (entry.planHash) entry.result = { ...(entry.result || {}), hash: entry.planHash }; finish(entry, 'failed'); });
  }

  /**
   * Approves an entry on behalf of the owner's auto-approval setting. Reachable only from `propose()`: it is
   * neither returned by this registry nor exposed by a route or MCP tool.
   */
  function approveAutomatically(entry, setting) {
    const label = describeAutoMode(setting);
    entry.auto = { mode: setting.mode, ...(setting.expiresAt ? { expiresAt: setting.expiresAt } : {}), ...(setting.trustedBy ? { trustedBy: setting.trustedBy } : {}), label };
    const hash = hashOf(entry);
    entry.card = { ...entry.card, auto: entry.auto, ...(hash ? { hash } : {}) };
    try {
      autoApprove.appendLog(entry.scope, {
        requestId: entry.id, at: now(), action: entry.action, packageName: entry.card.packageName,
        version: entry.card.versionCodes?.join(', ') || String(entry.card.versionCode ?? ''),
        folder: entry.folder, buildFolder: entry.card.buildFolder || undefined, trustedBy: entry.auto.trustedBy,
        mode: entry.auto.mode, expiresAt: entry.auto.expiresAt, state: 'approved', hash,
      });
    } catch { /* best effort */ }
    clearTimeout(entry.timer);
    if (!entry.card.autoAt) emit({ type: 'create', id: entry.id, chatId: entry.chatId });
    emit({ type: 'settle', id: entry.id, chatId: entry.chatId, outcome: 'auto', entry: entry.card });
    execute(entry, ownerIdentity());
  }

  /** Folders with a proposal being validated, so two parallel calls cannot open two cards. */
  const planning = new Set();

  /**
   * @param {{ chatId: string, folder: string, action: string, args?: Record<string, any> }} input
   * @param {Record<string, any> | null} [previous]
   */
  async function propose({ chatId, folder, action, args = {} }, previous = null) {
    if (!chatId) throw fail('chat-required');
    if (!PLAY_ACTIONS.includes(action)) throw fail('invalid-play-action');
    const target = path.resolve(folder);
    const current = openRequest(target);
    if (planning.has(target) || current) {
      throw Object.assign(fail('play-request-already-open', 409), { openRequest: current });
    }
    planning.add(target);
    let planned;
    try { planned = await plan(action, target, args); } finally { planning.delete(target); }
    // Compare the freshly validated proposal before emitting another approval card.
    const identity = { card: planned.card, releaseId: planned.releaseId };
    if (previous && !isDeepStrictEqual(identity, previous.identity)) throw fail('play-request-changed', 409);
    const id = randomUUID();
    const scope = scopeOf(target);
    // From here on nothing awaits: the auto decision, the limit reservation and the start share one tick.
    const { setting, countdown, blocked, blockedFolder, trustOffer } = decideAuto(action, scope, target, planned);
    const expiresAt = now() + ttlMs;
    const entry = {
      id, chatId, folder: target, scope, action, args: { ...args }, identity, state: 'pending', run: planned.run, waiters: new Set(),
      source: planned.source, planHash: planned.planHash,
      card: { id, chatId, action, folder: target, expiresAt, ...planned.card, ...(blocked ? { autoBlocked: blocked, autoBlockedFolder: blockedFolder } : {}), ...(trustOffer?.length ? { trustOffer } : {}) },
    };
    entries.set(id, entry);
    for (const [key, old] of entries) {
      if (entries.size <= MAX_ENTRIES) break;
      if (!OPEN.has(old.state)) entries.delete(key);
    }
    if (setting) { approveAutomatically(entry, setting); return view(entry); }
    if (countdown && ttlMs > 5000) {
      entry.card.autoAt = now() + 5000;
      entry.autoTimer = setTimeout(() => {
        if (entry.state !== 'pending') return;
        delete entry.autoTimer;
        try {
          if (scopeOf(target) !== scope || now() >= expiresAt) return;
          const checked = decideAuto(action, scope, target, planned, countdown);
          if (checked.setting) approveAutomatically(entry, checked.setting);
        } catch { /* Leave the card for manual approval. */ }
      }, 5000);
      entry.autoTimer.unref?.();
    }
    entry.timer = setTimeout(() => expire(entry), ttlMs);
    entry.timer.unref?.();
    emit({ type: 'create', id, chatId });
    return view(entry);
  }

  function renewalStatus(id, chatId) {
    const previous = entries.get(id);
    if (!previous || previous.chatId !== chatId) return 'missing';
    if (previous.state !== 'expired') return 'inactive';
    // A newer proposal supersedes even a timed-out one, including after a denial.
    const latest = [...entries.values()].reverse().find(e => e.folder === previous.folder);
    return latest === previous ? 'available' : 'superseded';
  }

  return {
    service,
    renewalStatus,
    openRequest,
    /** Lets the card drop a stored "running" that no run backs any more (server restart). */
    isRunning: (id) => entries.get(id)?.state === 'running',

    observe(fn) { observers.add(fn); return () => observers.delete(fn); },

    /** Card lookup of the consent widget bridge: pending requests only. */
    get(id) {
      const entry = entries.get(id);
      return entry?.state === 'pending' ? { ...entry.card } : null;
    },

    /** Read-only view of one folder for the agent. */
    async status(folder, packageName) {
      const scope = scopeOf(folder);
      const { release, ...status } = service.status(scope);
      /** @type {Record<string, any>} */
      const value = { ...status, release: releaseSummary(release) };
      if (packageName && status.connected) {
        try { value.catalog = await service.catalog(scope, packageName); } catch (error) { value.catalogError = errorCode(error); }
      }
      value.openRequest = openRequest(folder);
      // Mode, expiry and a log digest without paths; the agent can read this but never change it.
      if (packageName) { try { value.autoApprove = autoApprove.status(scope, String(packageName)); } catch { /* an invalid package name has no setting */ } }
      return value;
    },

    /** Store listing of the app behind one folder, for the agent. */
    async listing(folder, packageName, language) {
      const scope = scopeOf(folder);
      requireReady(scope);
      return readListing(service, scope, { packageName, language });
    },

    /** Stops the auto-approval heartbeat (tests, shutdown). */
    close() {
      for (const entry of entries.values()) clearTimeout(entry.autoTimer);
      autoApprove.close();
    },

    propose: (input) => propose(input),

    async renew(id, chatId) {
      const status = renewalStatus(id, chatId);
      if (status === 'missing') throw fail('play-request-not-found', 404);
      if (status === 'inactive') throw fail('play-request-not-expired', 409);
      if (status !== 'available') throw fail('play-request-superseded', 409);
      const previous = entries.get(id);
      const { folder, action, args } = previous;
      return propose({ chatId, folder, action, args }, previous);
    },

    /**
     * The human answer. Approval starts the action without blocking the HTTP request.
     * `approve_trust` also stores the folders offered on the card; if that fails the card stays pending.
     * @param {string} id
     * @param {{ chatId: string, decision: string, owner: string }} answer
     */
    answer(id, { chatId, decision: answered, owner }) {
      const entry = entries.get(id);
      if (!entry || entry.chatId !== chatId || entry.state !== 'pending') throw fail('play-request-not-pending', 409);
      const withTrust = answered === 'approve_trust' && entry.card.trustOffer?.length > 0;
      const decision = withTrust ? 'approve' : answered;
      if (decision !== 'approve' && decision !== 'deny') throw fail('invalid-decision');
      if (!owner) throw fail('owner-session-required', 403);
      if (withTrust) trustOffered(entry, owner);
      if (decision === 'deny') finish(entry, 'denied');
      else entry.state = 'running';
      clearTimeout(entry.autoTimer);
      clearTimeout(entry.timer);
      emit({ type: 'settle', id, chatId, outcome: decision, entry: entry.card });
      if (decision === 'approve') {
        // A pending play_wait follows the run itself; otherwise the chat hears about the approval now.
        // Trusting a folder ends at once, so only its result is worth a message.
        if (!entry.waiters.size && entry.action !== 'trust_folder') post(entry);
        execute(entry, owner);
      }
      return view(entry);
    },

    /** Resolves when the request leaves `pending`/`running`, or after `ms` with its current state. */
    async wait(id, chatId, ms) {
      const entry = entries.get(id);
      if (!entry || entry.chatId !== chatId) throw fail('play-request-not-found', 404);
      if (OPEN.has(entry.state) && ms > 0) {
        let timer;
        let done;
        await new Promise((resolve) => {
          done = resolve;
          entry.waiters.add(done);
          timer = setTimeout(resolve, ms);
        });
        clearTimeout(timer);
        entry.waiters.delete(done);
      }
      if (notify === postResultToChat && !OPEN.has(entry.state) && entry.state !== 'expired') {
        await entry.posted;
        const { consumeQueuedHumanAnswer } = await import('../../decisions/decision-chat-wake.js');
        await consumeQueuedHumanAnswer({ requestId: `play:${entry.id}`, chatId }).catch(() => false);
      }
      return view(entry);
    },
  };
}

/** @type {ReturnType<typeof createPlayRequests> | null} */
let shared = null;

/** Process-wide registry, observed by the chat consent widget bridge. */
export function getPlayRequests() {
  if (!shared) {
    shared = createPlayRequests();
    getConsentWidgetBridge().attach(PLAY_CONSENT_KIND, shared);
  }
  return shared;
}

/** Test hook. */
export function setPlayRequests(registry) { shared = registry; }
