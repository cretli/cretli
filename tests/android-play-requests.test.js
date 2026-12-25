import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import express from 'express';
import * as auth from '../lib/auth.js';
import { PlayVault, digest } from '../lib/android/play/vault.js';
import { AutoApprove, trusted, configScope, trustScope, stateScope } from '../lib/android/play/auto-approve.js';
import { buildRelease } from '../lib/android/play/build.js';
import { createChatWidgetStore } from '../lib/chat-widgets/store.js';
import { BROWSER_AGENT_PAGE_HEADER, getBrowserAgentPageToken } from '../lib/local-login.js';
import { installationScope } from '../lib/android/play/oauth.js';
import { PlayService } from '../lib/android/play/service.js';
import { buildPlayResultPrompt, createPlayRequests, PLAY_CONSENT_KIND } from '../lib/android/play/requests.js';
import { registerPlayRoutes } from '../lib/android/play/routes.js';
import { createPlayMcpTools } from '../lib/mcp/builtin/play-tools.js';
import { consentWidgetPresentation, createConsentWidgetBridge } from '../lib/chat-widgets/types/consent.js';
import { validateChatWidget } from '../lib/chat-widgets/registry.js';
import { consentAnswerRequest, consentWidgetView } from '../app_front/features/chat/widgets/consent/consentWidgetModel.js';
import { PlayState } from '../app_front/features/devices/playState.js';

const PACKAGE = 'com.example.myapp';
const proposal = { packageName: PACKAGE, versionCode: 12, versionName: '1.2', notesPl: 'Poprawki', notesEn: 'Fixes' };
const ok = (value) => new Response(JSON.stringify(value), { status: 200 });
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
function initRepo(folder) {
  fs.mkdirSync(folder, { recursive: true });
  git(folder, 'init', '-q'); git(folder, 'config', 'user.email', 'test@example.com'); git(folder, 'config', 'user.name', 'Test');
  fs.writeFileSync(path.join(folder, 'tracked.txt'), 'clean\n'); git(folder, 'add', '.'); git(folder, 'commit', '-qm', 'initial');
}

/** A Play account with one completed release (11) and an optional internal draft. */
function fixture(t, { draft = null, internal = null, beta = null, duringBuild = null, clock = null, gate = null, builder = null, bundles = [{ versionCode: 11 }], vaultFs = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'play-requests-')); fs.chmodSync(root, 0o700);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, 'vault'), keyFile = path.join(root, 'master'), folder = path.join(root, 'work', 'my-app');
  fs.mkdirSync(directory, { mode: 0o700 }); fs.writeFileSync(keyFile, randomBytes(32), { mode: 0o600 });
  initRepo(folder); fs.writeFileSync(path.join(folder, 'gradlew'), ''); git(folder, 'add', 'gradlew'); git(folder, 'commit', '-qm', 'wrapper');
  const vault = new PlayVault({ directory, keyFile, ...(vaultFs ? { fsImpl: vaultFs(directory) } : {}) });
  const calls = [], built = [], bytes = Buffer.from('signed-test-bundle');
  const tracks = [{ track: 'production', releases: [{ status: 'completed', versionCodes: ['11'] }] }, { track: 'internal', releases: internal || (draft ? [draft] : []) }, ...(beta ? [{ track: 'beta', releases: beta }] : [])];
  const service = new PlayService({
    vault,
    oauth: { token: async () => 'secret-token' },
    builder: builder ? (...args) => builder({ built, bytes }, ...args) : async (workspace) => { built.push(workspace); duringBuild?.(workspace); return { bytes, fingerprint: 'CERT' }; },
    fetcher: async (url, options) => {
      calls.push([url, options]);
      if (gate && url.endsWith('/edits') && options?.method === 'POST') await gate;
      if (url.endsWith('/edits')) return ok({ id: 'our-edit' });
      if (url.endsWith('/tracks')) return ok({ tracks });
      if (url.endsWith('/bundles')) return ok({ bundles });
      if (url.includes('uploadType=media')) return ok({ versionCode: 12, sha256: digest(bytes) });
      return ok({});
    },
  });
  const posted = [];
  const autoApprove = new AutoApprove({ vault, ...(clock ? { now: clock } : {}) });
  t.after(() => autoApprove.close());
  const requests = createPlayRequests({ service, ownerIdentity: () => 'owner', notify: (chatId, value) => posted.push({ chatId, ...value }), autoApprove, ...(clock ? { now: clock } : {}) });
  vault.write('owner\n' + folder, {
    oauth: { clientId: 'test.apps.googleusercontent.com', clientSecret: 'private-client-secret', redirectUri: 'https://cretli.example/api/devices/android/play/callback' },
    signing: { keystore: 'dGVzdA==' },
    tokens: { refresh_token: 'refresh' },
  });
  const commits = () => calls.filter(([url]) => url.includes(':commit')).length;
  const uploads = () => calls.filter(([url]) => url.includes('uploadType')).length;
  return { tracks, bundles, requests, service, vault, folder, built, calls, commits, uploads, posted, autoApprove, root, scope: 'owner\n' + folder };
}

const approve = (requests, id, chatId = 'chat-1') => requests.answer(id, { chatId, decision: 'approve', owner: 'owner' });

test('nothing is built, uploaded or published until the human approves each card', async (t) => {
  const f = fixture(t);
  const events = [];
  f.requests.observe((event) => events.push(event));

  const prepare = await f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal });
  assert.equal(prepare.state, 'pending');
  assert.equal(f.built.length, 0);
  assert.equal(f.uploads(), 0);
  assert.deepEqual(f.requests.get(prepare.requestId).notes, { 'pl-PL': 'Poprawki', 'en-US': 'Fixes' });
  assert.equal(f.requests.get(prepare.requestId).commits[0].commit.length, 40);
  assert.equal(f.requests.get(prepare.requestId).commits[0].repository, '.');
  await assert.rejects(f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal }), /play-request-already-open/);
  assert.throws(() => approve(f.requests, prepare.requestId, 'chat-2'), /not-pending/);

  approve(f.requests, prepare.requestId);
  assert.equal(f.requests.openRequest(f.folder).state, 'running');
  const prepared = await f.requests.wait(prepare.requestId, 'chat-1', 5000);
  assert.equal(prepared.state, 'done');
  const statusTool = createPlayMcpTools({ requests: f.requests }).find(tool => tool.name === 'play_status');
  const ready = await statusTool.handler({}, { session: { workspaceFolder: f.folder, chatId: 'chat-2' } });
  assert.equal(ready.structuredContent.openRequest, null);
  assert.match(ready.structuredContent.hint, /no pending approval card/);
  assert.equal(prepared.result.state, 'ready');
  assert.equal(prepared.result.target, 'internal');
  assert.ok(prepared.result.commits[0].commit);
  assert.equal(f.commits(), 0);
  assert.throws(() => approve(f.requests, prepare.requestId), /not-pending/);

  const submit = await f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'submit' });
  assert.equal(f.requests.get(submit.requestId).hash, prepared.result.hash);
  assert.deepEqual(f.requests.get(submit.requestId).commits, prepared.result.commits);
  assert.equal(f.commits(), 0);
  approve(f.requests, submit.requestId);
  assert.equal((await f.requests.wait(submit.requestId, 'chat-1', 5000)).result.state, 'submitted');
  assert.equal(f.commits(), 1);
  assert.deepEqual(events.filter((event) => event.type !== 'result').map((event) => `${event.type}:${event.outcome || ''}`), ['create:', 'settle:approve', 'create:', 'settle:approve']);
  assert.deepEqual(events.filter((event) => event.type === 'result').map((event) => event.result), ['running', 'done', 'running', 'done']);
});

test('prepare requires clean Git repos, snapshots their commits and rechecks after approval', async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.folder, 'untracked.secret'), 'must never be reported');
  await assert.rejects(f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal }), /build-folder-dirty/);
  assert.equal(f.requests.get('anything'), null);
  fs.rmSync(path.join(f.folder, 'untracked.secret'));

  const shared = path.join(path.dirname(f.folder), 'shared-lib');
  initRepo(shared);
  fs.writeFileSync(path.join(f.folder, 'settings.gradle'), `includeBuild("../shared-lib")\n`);
  git(f.folder, 'add', 'settings.gradle'); git(f.folder, 'commit', '-qm', 'include shared lib');
  fs.writeFileSync(path.join(shared, 'dirty.txt'), 'dirty');
  await assert.rejects(f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal }), /build-folder-dirty/);
  fs.rmSync(path.join(shared, 'dirty.txt'));

  const request = await f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal });
  const card = f.requests.get(request.requestId);
  assert.equal(card.commits.length, 2);
  assert.ok(card.commits.some((entry) => entry.repository === '../shared-lib'));
  assert.ok(card.commits.every((entry) => /^[a-f0-9]{40}$/.test(entry.commit)));
  fs.writeFileSync(path.join(shared, 'changed.txt'), 'changed');
  approve(f.requests, request.requestId);
  const result = await f.requests.wait(request.requestId, 'chat-1', 5000);
  assert.equal(result.error, 'build-folder-changed-since-approval');
  assert.equal(f.built.length, 0);
  fs.rmSync(path.join(shared, 'changed.txt'));
});

test('a new commit after the approval card stops before the builder runs', async (t) => {
  const f = fixture(t);
  const request = await f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal });
  fs.writeFileSync(path.join(f.folder, 'tracked.txt'), 'new commit\n');
  git(f.folder, 'add', 'tracked.txt'); git(f.folder, 'commit', '-qm', 'changed after card');
  approve(f.requests, request.requestId);
  const result = await f.requests.wait(request.requestId, 'chat-1', 5000);
  assert.equal(result.error, 'build-folder-changed-since-approval');
  assert.equal(f.built.length, 0);
});

test('a source change during the build is rejected before an edit or upload', async (t) => {
  const f = fixture(t, { duringBuild: (workspace) => fs.writeFileSync(path.join(workspace, 'tracked.txt'), 'changed during build\n') });
  const request = await f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal });
  const editsBeforeApproval = f.calls.filter(([url]) => url.endsWith('/edits')).length;
  approve(f.requests, request.requestId);
  const result = await f.requests.wait(request.requestId, 'chat-1', 5000);
  assert.equal(result.error, 'build-folder-changed-during-build');
  assert.equal(f.built.length, 1);
  assert.equal(f.calls.filter(([url]) => url.endsWith('/edits')).length, editsBeforeApproval);
  assert.equal(f.uploads(), 0);
});

test('prepare refuses a build folder outside Git', async (t) => {
  const f = fixture(t);
  const outside = path.join(path.dirname(f.folder), 'not-a-repo');
  fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'gradlew'), '');
  await assert.rejects(f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: { ...proposal, buildFolder: outside } }), /build-folder-not-git/);
});

test('prepare maps Git inspection failures to a stable code without creating a card', async (t) => {
  const f = fixture(t);
  fs.rmSync(path.join(f.folder, '.git', 'HEAD'));
  await assert.rejects(f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal }), /build-folder-git-failed/);
});

test('prepare rejects a missing literal includeBuild directory with its relative label', async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.folder, 'settings.gradle.kts'), 'includeBuild("../missing-lib")\n');
  git(f.folder, 'add', 'settings.gradle.kts'); git(f.folder, 'commit', '-qm', 'include missing library');
  await assert.rejects(f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal }), (error) => error.code === 'build-folder-include-missing' && error.detail === '../missing-lib');
});

test('settings.gradle.kts includeBuild repositories are checked and labeled relative to the build', async (t) => {
  const f = fixture(t);
  const included = path.join(path.dirname(f.folder), 'kotlin-lib');
  initRepo(included);
  fs.writeFileSync(path.join(f.folder, 'settings.gradle.kts'), 'includeBuild("../kotlin-lib")\n');
  git(f.folder, 'add', 'settings.gradle.kts'); git(f.folder, 'commit', '-qm', 'include kotlin library');
  const request = await f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal });
  assert.ok(f.requests.get(request.requestId).commits.some((entry) => entry.repository === '../kotlin-lib'));
});

test('a result nobody is waiting for is posted to the chat, a waited one is not', async (t) => {
  const f = fixture(t);
  const settled = () => new Promise((resolve) => setImmediate(resolve));
  const first = await f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal });
  // A wait that timed out must not count as someone still listening.
  await f.requests.wait(first.requestId, 'chat-1', 1);
  f.requests.answer(first.requestId, { chatId: 'chat-1', decision: 'deny', owner: 'owner' });
  await settled();
  assert.deepEqual(f.posted, [{ chatId: 'chat-1', requestId: first.requestId, action: 'prepare', state: 'denied' }]);
  assert.match(buildPlayResultPrompt(f.posted[0]), /Do not propose it again/);

  const second = await f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal });
  const waiting = f.requests.wait(second.requestId, 'chat-1', 5000);
  approve(f.requests, second.requestId);
  assert.equal((await waiting).state, 'done');
  await settled();
  assert.equal(f.posted.length, 1);
});

test('a human approval nobody is waiting for is posted right away, then the result', async (t) => {
  const f = fixture(t);
  const request = await f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal });
  approve(f.requests, request.requestId);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.posted[0].state, 'running');
  assert.match(buildPlayResultPrompt(f.posted[0]), new RegExp(`Call play_wait with request_id ${request.requestId}`));
  while (f.posted.length < 2) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(f.posted[1].state, 'done');
});

test('a rejected card runs nothing and the next proposal is accepted', async (t) => {
  const f = fixture(t);
  const first = await f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal });
  assert.equal(f.requests.answer(first.requestId, { chatId: 'chat-1', decision: 'deny', owner: 'owner' }).state, 'denied');
  assert.equal(f.built.length, 0);
  assert.equal(f.requests.get(first.requestId), null);
  assert.equal((await f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal })).state, 'pending');
});

test('a proposal Play would reject never reaches the human', async (t) => {
  const f = fixture(t);
  await assert.rejects(f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: { ...proposal, versionCode: 11 } }), /version-code-not-higher/);
  await assert.rejects(f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'submit' }), /release-not-ready/);
  await assert.rejects(f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'publish_draft', args: { packageName: PACKAGE } }), /no-draft-release/);
  await assert.rejects(f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'reconcile' }), /nothing-to-reconcile/);
});

test('an existing draft is published only after approval, with the version codes shown on the card', async (t) => {
  const f = fixture(t, { draft: { status: 'draft', name: '1.1', versionCodes: ['12'], releaseNotes: [{ language: 'en-US', text: 'Draft' }] } });
  await assert.rejects(f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: { ...proposal, versionCode: 13 } }), /internal-draft-release-exists/);
  const request = await f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'publish_draft', args: { packageName: PACKAGE } });
  assert.deepEqual(f.requests.get(request.requestId).versionCodes, ['12']);
  assert.equal(f.commits(), 0);
  approve(f.requests, request.requestId);
  assert.equal((await f.requests.wait(request.requestId, 'chat-1', 5000)).state, 'done');
  const put = f.calls.find(([url, options]) => url.endsWith('/tracks/internal') && options.method === 'PUT');
  assert.equal(JSON.parse(put[1].body).releases[0].status, 'completed');
  assert.equal(f.commits(), 1);
  await assert.rejects(f.service.publishDraft('owner\n' + f.folder, { packageName: PACKAGE, track: 'internal', versionCodes: ['13'] }), /draft-changed/);
  assert.equal(f.commits(), 1);
});

const promotable = () => ({
  internal: [{ status: 'completed', name: '1.2', versionCodes: ['12'], releaseNotes: [{ language: 'pl-PL', text: 'Wewnętrzne' }, { language: 'en-US', text: 'Internal' }] }],
  beta: [{ status: 'draft' }, { status: 'completed', name: '0.9', versionCodes: ['6'] }],
  bundles: [{ versionCode: 6, sha256: 'a'.repeat(64) }, { versionCode: 12, sha256: 'b'.repeat(64) }],
});
const promotion = { packageName: PACKAGE, versionCode: 12, notesPl: 'Otwarte', notesEn: 'Open' };
const proposePromotion = (f, args = {}) => f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'promote', args: { ...promotion, ...args } });

test('promote releases an internal version to open testing only after approval, without a build or upload', async (t) => {
  const f = fixture(t, promotable());
  const request = await proposePromotion(f);
  assert.equal(request.state, 'pending');
  const card = f.requests.get(request.requestId);
  assert.deepEqual([card.track, card.versionCode, card.versionName, card.replaces, card.hash], ['beta', 12, '1.2', '0.9 (6)', 'b'.repeat(64)]);
  assert.deepEqual(card.notes, { 'pl-PL': 'Otwarte', 'en-US': 'Open' });
  assert.equal(f.commits(), 0);
  assert.equal(f.calls.some(([, options]) => options?.method === 'PUT'), false);
  approve(f.requests, request.requestId);
  const result = await f.requests.wait(request.requestId, 'chat-1', 5000);
  assert.equal(result.state, 'done');
  assert.equal(result.result.track, 'beta');
  const puts = f.calls.filter(([, options]) => options?.method === 'PUT');
  assert.equal(puts.length, 1);
  assert.ok(puts[0][0].endsWith('/tracks/beta'));
  assert.deepEqual(JSON.parse(puts[0][1].body), { track: 'beta', releases: [{ name: '1.2', versionCodes: ['12'], status: 'completed', releaseNotes: [{ language: 'pl-PL', text: 'Otwarte' }, { language: 'en-US', text: 'Open' }] }] });
  assert.ok(f.calls.some(([url]) => url.endsWith(':commit?changesInReviewBehavior=ERROR_IF_IN_REVIEW')));
  assert.deepEqual([f.commits(), f.uploads(), f.built.length], [1, 0, 0]);
});

test('promote is always a card, also with permanent auto-approval, and defaults to the internal notes', async (t) => {
  const f = fixture(t, promotable());
  f.autoApprove.put(f.scope, PACKAGE, 'permanent');
  const request = await proposePromotion(f, { notesPl: undefined, notesEn: undefined });
  assert.equal(request.state, 'pending');
  assert.deepEqual(f.requests.get(request.requestId).notes, { 'pl-PL': 'Wewnętrzne', 'en-US': 'Internal' });
  f.requests.answer(request.requestId, { chatId: 'chat-1', decision: 'deny', owner: 'owner' });
  assert.equal(f.commits(), 0);
});

test('promote refuses what Play or the human could not expect before raising a card', async (t) => {
  const cases = [
    [{}, { track: 'internal' }, /invalid-release-track/],
    [{}, { track: 'production' }, /invalid-release-track/],
    [{}, { versionCode: 13 }, /version-not-released-internally/],
    [{ internal: [{ status: 'draft', name: '1.2', versionCodes: ['12'] }] }, {}, /version-not-released-internally/],
    [{ bundles: [{ versionCode: 6 }] }, {}, /version-not-released-internally/],
    [{ internal: [{ status: 'completed', name: '1.2', versionCodes: ['11', '12'] }] }, {}, /multi-bundle-release-unsupported/],
    [{ beta: [{ status: 'completed', versionCodes: ['12'] }] }, {}, /version-code-not-higher-than-track/],
    [{ beta: [{ status: 'draft', versionCodes: ['7'] }] }, {}, /beta-release-needs-console-reconciliation/],
    [{ beta: [{ status: 'inProgress', versionCodes: ['7'] }] }, {}, /beta-release-needs-console-reconciliation/],
    [{ beta: [{ status: 'halted', versionCodes: ['7'] }] }, {}, /beta-release-needs-console-reconciliation/],
    [{}, { notesPl: 'x'.repeat(501) }, /release-notes-required/],
  ];
  for (const [state, args, error] of cases) {
    const f = fixture(t, { ...promotable(), ...state });
    await assert.rejects(proposePromotion(f, args), error);
    assert.equal(f.calls.some(([, options]) => options?.method === 'PUT'), false);
  }
  // prepare and publish_draft still cannot reach open testing.
  const f = fixture(t, promotable());
  await assert.rejects(f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: { ...proposal, versionCode: 13, track: 'beta' } }), /invalid-release-track/);
  await assert.rejects(f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'publish_draft', args: { packageName: PACKAGE, track: 'beta' } }), /invalid-release-track/);
});

test('promote stops when the track or the bundle changed after the card, and removes only its own edit', async (t) => {
  for (const change of [
    (f) => { f.tracks.find((entry) => entry.track === 'beta').releases[1].versionCodes = ['8']; },
    (f) => { f.bundles[1].sha256 = 'c'.repeat(64); },
  ]) {
    const f = fixture(t, promotable());
    const request = await proposePromotion(f);
    change(f);
    approve(f.requests, request.requestId);
    const result = await f.requests.wait(request.requestId, 'chat-1', 5000);
    assert.deepEqual([result.state, result.error], ['failed', 'track-changed-since-approval']);
    assert.equal(f.calls.some(([, options]) => options?.method === 'PUT'), false);
    assert.equal(f.commits(), 0);
    assert.equal(f.calls.at(-1)[1].method, 'DELETE');
  }
});

test('the consent bridge passes the replaced release of a promotion to the card', async (t) => {
  const f = fixture(t, promotable());
  const request = await proposePromotion(f);
  const data = consentWidgetPresentation(PLAY_CONSENT_KIND, f.requests.get(request.requestId));
  assert.deepEqual([data.action, data.track, data.replaces], ['promote', 'beta', '0.9 (6)']);
});

test('the request raises a consent card of its chat with display data only', async (t) => {
  const f = fixture(t);
  const items = [];
  const store = {
    create: (input) => { const item = { id: `widget-${items.length + 1}`, state: 'live', ...input }; items.push(item); return item; },
    list: () => items,
    updateState: (id, state, resolution) => Object.assign(items.find((item) => item.id === id), { state, resolution }),
  };
  const bridge = createConsentWidgetBridge({ getStore: () => store, appendHistory: async () => {} });
  bridge.attach(PLAY_CONSENT_KIND, f.requests);
  const request = await f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal });
  assert.equal(items.length, 1);
  assert.equal(validateChatWidget('consent', items[0].props).ok, true);
  const card = bridge.enrich(items[0]).consent;
  assert.equal(card.packageName, PACKAGE);
  assert.equal(card.versionCode, '12');
  assert.equal(JSON.stringify(card).includes('refresh'), false);
  f.requests.answer(request.requestId, { chatId: 'chat-1', decision: 'deny', owner: 'owner' });
  assert.equal(items[0].state, 'done');
  assert.equal(items[0].resolution.decision, 'deny');
  assert.equal(consentAnswerRequest(PLAY_CONSENT_KIND, request.requestId, 'chat-1', 'approve').url, `/api/devices/android/play/consents/${request.requestId}`);
});

test('only the owner session with CSRF can answer a card', async (t) => {
  const f = fixture(t);
  assert.equal(auth.setPassword('play-consent-test').ok, true);
  const token = auth.createSession(), agent = auth.createSession({ agentSession: true });
  const headers = { cookie: `cr_session=${token}`, [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(token), 'content-type': 'application/json' };
  const app = express();
  app.use((req, _res, next) => { if (req.get('X-Mcp')) req.mcpIntegration = {}; next(); });
  registerPlayRoutes(app, { service: f.service, requests: f.requests, readSettings: () => ({}) });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const request = await f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal });
  const url = `http://127.0.0.1:${server.address().port}/api/devices/android/play/consents/${request.requestId}`;
  const statusUrl = new URL('status?workspaceFolder=' + encodeURIComponent(f.folder), url.split('consents/')[0]);
  const readStatus = async () => (await fetch(statusUrl, { headers })).json();
  assert.equal((await readStatus()).openRequest?.chatId, 'chat-1');
  const post = (extra) => fetch(url, { method: 'POST', headers: extra, body: JSON.stringify({ chatId: 'chat-1', decision: 'deny' }) });
  assert.equal((await post({ 'content-type': 'application/json' })).status, 401);
  assert.equal((await post({ cookie: headers.cookie, 'content-type': 'application/json' })).status, 403);
  assert.equal((await post({ ...headers, 'X-Mcp': '1' })).status, 403);
  assert.equal((await post({ ...headers, cookie: `cr_session=${agent}` })).status, 403);
  assert.equal((await f.requests.wait(request.requestId, 'chat-1', 0)).state, 'pending');
  const renew = extra => fetch(url + '/renew', { method: 'POST', headers: extra, body: JSON.stringify({ chatId: 'chat-1' }) });
  assert.equal((await renew({ cookie: headers.cookie, 'content-type': 'application/json' })).status, 403);
  assert.equal((await renew({ ...headers, 'X-Mcp': '1' })).status, 403);
  assert.equal((await renew(headers)).status, 409);
  assert.equal((await post(headers)).status, 200);
  assert.equal((await readStatus()).openRequest, null);
  assert.equal((await f.requests.wait(request.requestId, 'chat-1', 0)).state, 'denied');
});

test('MCP tools stay inside the chat workspace and report a pending card', async (t) => {
  const f = fixture(t);
  const tools = Object.fromEntries(createPlayMcpTools({ requests: f.requests, waitMs: 0 }).map((tool) => [tool.name, tool]));
  const context = { session: { chatId: 'chat-1', workspaceFolder: f.folder } };
  const outside = await tools.play_request.handler({ action: 'submit', folder: '..' }, context);
  assert.equal(outside.structuredContent.error, 'folder-outside-workspace');
  const created = await tools.play_request.handler({ action: 'prepare', package_name: PACKAGE, version_code: 12, version_name: '1.2', notes_pl: 'Poprawki', notes_en: 'Fixes' }, context);
  assert.equal(created.structuredContent.state, 'pending');
  const waited = await tools.play_wait.handler({ request_id: created.structuredContent.requestId }, context);
  assert.equal(waited.structuredContent.state, 'pending');
  const status = await tools.play_status.handler({}, context);
  assert.equal(status.structuredContent.connected, true);
  assert.match(status.structuredContent.hint, /in this chat/);
  const other = { session: { ...context.session, chatId: 'chat-2' } };
  const lookup = await tools.play_status.handler({}, other);
  const conflict = await tools.play_request.handler({ action: 'submit' }, other);
  assert.equal(conflict.structuredContent.error, 'play-request-already-open');
  for (const result of [lookup, conflict]) {
    assert.match(result.content[0].text, /\?chat=chat-1/);
    assert.equal(result.structuredContent.openRequest.state, 'pending');
    assert.equal(result.structuredContent.openRequest.versionCode, 12);
    assert.equal(JSON.stringify(result).includes(created.structuredContent.requestId), false);
  }
  assert.equal(f.requests.openRequest(path.join(f.folder, 'other')), null);
  assert.equal(status.structuredContent.oauthSource, 'own');
  assert.equal(status.structuredContent.clientId, 'test.apps.googleusercontent.com');
  assert.equal(JSON.stringify(status).includes('private-client-secret'), false);
  assert.equal(f.built.length, 0);
});

test('play_status exposes inherited OAuth metadata without clientSecret and reports oauth-config-changed', async (t) => {
  const f = fixture(t);
  const tools = Object.fromEntries(createPlayMcpTools({ requests: f.requests, waitMs: 0 }).map((tool) => [tool.name, tool]));
  const inheritedFolder = path.join(f.folder, 'sub-app');
  fs.mkdirSync(inheritedFolder, { recursive: true });
  const context = { session: { chatId: 'chat-1', workspaceFolder: f.folder } };

  f.vault.write(installationScope('owner'), {
    oauth: { clientId: 'shared.apps.googleusercontent.com', clientSecret: 'top-secret-install', redirectUri: 'https://cretli.example/api/devices/android/play/callback', generation: 'gen-1' },
  });

  const inheritedStatus = await tools.play_status.handler({ folder: 'sub-app' }, context);
  assert.equal(inheritedStatus.structuredContent.configured, true);
  assert.equal(inheritedStatus.structuredContent.connected, false);
  assert.equal(inheritedStatus.structuredContent.tokenSource, 'none');
  assert.equal(inheritedStatus.structuredContent.oauthSource, 'inherited');
  assert.equal(inheritedStatus.structuredContent.clientId, 'shared.apps.googleusercontent.com');
  assert.equal(inheritedStatus.structuredContent.redirectUri, 'https://cretli.example/api/devices/android/play/callback');
  assert.equal(JSON.stringify(inheritedStatus).includes('top-secret-install'), false);

  // A global connection makes the folder connected through the installation tokens, without exposing them.
  f.vault.write(installationScope('owner'), { oauth: { clientId: 'shared.apps.googleusercontent.com', clientSecret: 'top-secret-install', redirectUri: 'https://cretli.example/api/devices/android/play/callback', generation: 'gen-1' }, tokens: { access_token: 'acc-secret', refresh_token: 'global-refresh', generation: 'gen-1', expires: 1e15 } });
  const globalStatus = await tools.play_status.handler({ folder: 'sub-app' }, context);
  assert.equal(globalStatus.structuredContent.connected, true);
  assert.equal(globalStatus.structuredContent.tokenSource, 'inherited');
  assert.equal(globalStatus.structuredContent.installationConnected, true);
  for (const secret of ['acc-secret', 'global-refresh', 'top-secret-install']) assert.equal(JSON.stringify(globalStatus).includes(secret), false);
  // Another owner never sees this owner's global connection.
  assert.equal(f.service.status('other-owner\n' + inheritedFolder).connected, false);
  f.vault.write(installationScope('owner'), { oauth: { clientId: 'shared.apps.googleusercontent.com', clientSecret: 'top-secret-install', redirectUri: 'https://cretli.example/api/devices/android/play/callback', generation: 'gen-1' } });

  // Stale generation reports connected:false with reason oauth-config-changed
  f.vault.write('owner\n' + inheritedFolder, { tokens: { refresh_token: 'stale-ref', generation: 'gen-old' } });
  const staleStatus = await tools.play_status.handler({ folder: 'sub-app' }, context);
  assert.equal(staleStatus.structuredContent.connected, false);
  assert.equal(staleStatus.structuredContent.reason, 'oauth-config-changed');
  assert.equal(JSON.stringify(staleStatus).includes('top-secret-install'), false);
  assert.equal(JSON.stringify(staleStatus).includes('stale-ref'), false);
});

test('renewal validates the same release, emits one fresh card and never approves it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const release = { id: 'release-1', state: 'ready', target: 'internal', packageName: PACKAGE, versionCode: 12, hash: 'abc' };
  const requests = createPlayRequests({
    service: /** @type {any} */ ({ status: () => ({ connected: true, release }) }),
    ownerIdentity: () => 'owner', ttlMs: 100, notify: () => {},
  });
  const events = [];
  requests.observe(e => events.push(e.type));
  const chatId = 'chat-1';
  const { requestId } = await requests.propose({ chatId, folder: '.', action: 'submit' });
  await assert.rejects(requests.renew(requestId, chatId), /not-expired/);
  t.mock.timers.tick(100);
  const bridge = createConsentWidgetBridge({ getStore: () => null, warn: () => {} });
  bridge.attach(PLAY_CONSENT_KIND, requests);
  const card = { type: 'consent', chatId, props: { kind: PLAY_CONSENT_KIND, consent_id: requestId }, state: 'expired', resolution: { decision: 'timeout' } };
  assert.equal(bridge.enrich(card).renewalStatus, 'available');
  await assert.rejects(requests.renew(requestId, 'other'), /not-found/);
  release.id = 'release-2';
  await assert.rejects(requests.renew(requestId, chatId), /changed/);
  release.id = 'release-1';
  const [fresh, duplicate] = await Promise.allSettled([requests.renew(requestId, chatId), requests.renew(requestId, chatId)]);
  assert.equal(duplicate.status, 'rejected');
  assert.equal(fresh.status, 'fulfilled');
  assert.notEqual(fresh.value.requestId, requestId);
  assert.equal(fresh.value.state, 'pending');
  assert.equal(bridge.enrich(card).renewalStatus, 'superseded');
  assert.deepEqual(events, ['create', 'settle', 'create']);
  assert.throws(() => approve(requests, requestId), /not-pending/);
  requests.answer(fresh.value.requestId, { chatId, decision: 'deny', owner: 'owner' });
  await assert.rejects(requests.renew(requestId, chatId), /superseded/);
  await assert.rejects(requests.renew(fresh.value.requestId, chatId), /not-expired/);
});

// ===== Auto-approval of internal-track cards ===========================================================

const MINUTE = 60 * 1000, HOUR = 60 * MINUTE;
/** Injectable clock. */
function makeClock(start = Date.UTC(2026, 11, 14, 12, 0, 0)) { const c = () => c.t; c.t = start; return c; }
const waitDone = async (f, requestId, chatId = 'chat-1') => f.requests.wait(requestId, chatId, 5000);
const autoProposal = (extra = {}) => ({ chatId: 'chat-1', folder: undefined, action: 'prepare', args: proposal, ...extra });

/** Vault `fs` whose directory fsync can be made to fail and restored, and that records the call order. */
function faultyFs(directory) {
  const calls = [], state = { failDirectorySync: false, failLink: null, dirFds: new Set() };
  const impl = {
    ...fs,
    openSync: (file, ...rest) => { const fd = fs.openSync(file, ...rest); if (file === directory) state.dirFds.add(fd); return fd; },
    closeSync: (fd) => { state.dirFds.delete(fd); return fs.closeSync(fd); },
    fsyncSync: (fd) => { const dir = state.dirFds.has(fd); calls.push(dir ? 'fsync-dir' : 'fsync-file'); if (dir && state.failDirectorySync) throw Object.assign(new Error('EIO'), { code: 'EIO' }); return fs.fsyncSync(fd); },
    unlinkSync: (file) => { calls.push('unlink'); return fs.unlinkSync(file); },
    renameSync: (a, b) => { calls.push('rename'); return fs.renameSync(a, b); },
    linkSync: (a, b) => { calls.push('link'); if (state.failLink) throw Object.assign(new Error(state.failLink), { code: state.failLink }); return fs.linkSync(a, b); },
  };
  return { impl, state, calls };
}

function vaultFixture(t, { fsFactory = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'play-auto-')); fs.chmodSync(root, 0o700);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, 'vault'), keyFile = path.join(root, 'master');
  fs.mkdirSync(directory, { mode: 0o700 }); fs.writeFileSync(keyFile, randomBytes(32), { mode: 0o600 });
  const faulty = fsFactory ? faultyFs(directory) : null;
  const make = () => new PlayVault({ directory, keyFile, ...(faulty ? { fsImpl: faulty.impl } : {}) });
  return { root, directory, keyFile, vault: make(), make, faulty };
}

test('PlayVault.remove unlinks, then always fsyncs the directory, also after ENOENT', (t) => {
  const v = vaultFixture(t, { fsFactory: true });
  v.vault.write('scope-a', { x: 1 });
  v.faulty.calls.length = 0;
  v.vault.remove('scope-a');
  assert.deepEqual(v.faulty.calls, ['unlink', 'fsync-dir']);
  assert.deepEqual(v.vault.read('scope-a'), {});
  v.faulty.calls.length = 0;
  v.vault.remove('scope-a'); // already gone: ENOENT must still be followed by fsync
  assert.deepEqual(v.faulty.calls, ['unlink', 'fsync-dir']);
  // Only the named file is removed.
  v.vault.write('keep', { y: 2 }); v.vault.remove('other');
  assert.deepEqual(v.vault.read('keep'), { y: 2 });
});

test('a failed fsync after remove leaves the scope unconfirmed until a retried remove is durable', (t) => {
  const v = vaultFixture(t, { fsFactory: true });
  v.vault.write('scope-a', { x: 1 });
  v.faulty.state.failDirectorySync = true;
  assert.throws(() => v.vault.remove('scope-a'), (e) => e.code === 'secret-store-write-unconfirmed' && e.status === 503);
  assert.equal(v.vault.isUnconfirmed('scope-a'), true);
  assert.throws(() => v.vault.remove('scope-a'), /write-unconfirmed/); // file is gone (ENOENT) but fsync still fails
  v.faulty.state.failDirectorySync = false;
  v.faulty.calls.length = 0;
  v.vault.remove('scope-a');
  assert.deepEqual(v.faulty.calls, ['unlink', 'fsync-dir']); // ENOENT, then the fsync that makes it durable
  assert.equal(v.vault.isUnconfirmed('scope-a'), false);
});

test('write and create fsync the directory after rename/link; create is atomic and link errors store nothing', (t) => {
  const v = vaultFixture(t, { fsFactory: true });
  v.faulty.calls.length = 0;
  v.vault.write('w', { a: 1 });
  assert.ok(v.faulty.calls.indexOf('rename') < v.faulty.calls.lastIndexOf('fsync-dir'));
  v.faulty.calls.length = 0;
  assert.equal(v.vault.create('c', { a: 1 }), true);
  assert.ok(v.faulty.calls.indexOf('link') < v.faulty.calls.lastIndexOf('fsync-dir'));
  assert.equal(v.vault.create('c', { a: 2 }), false);
  assert.deepEqual(v.vault.read('c'), { a: 1 });
  assert.deepEqual(fs.readdirSync(v.directory).filter((name) => !name.endsWith('.enc')), [], 'no temp file is left behind');
  v.faulty.state.failLink = 'EPERM';
  assert.throws(() => v.vault.create('d', { a: 1 }), (e) => e.code === 'vault-link-unsupported');
  assert.deepEqual(v.vault.read('d'), {});
  assert.deepEqual(fs.readdirSync(v.directory).filter((name) => !name.endsWith('.enc')), []);
});

test('unconfirmed scopes: inactive for config and trust slots, independent of the clock, restored by a confirmed operation', (t) => {
  const clock = makeClock();
  const v = vaultFixture(t, { fsFactory: true });
  const auto = new AutoApprove({ vault: v.vault, now: clock });
  t.after(() => auto.close());
  const scope = 'owner\n/work/app', pkg = 'com.example.app';
  auto.put(scope, pkg, 'permanent');
  assert.equal(auto.evaluate(scope, pkg).active, true);
  // (a) DELETE with a failing fsync: 503 and inactive although the file is gone and a restored copy is "present".
  const saved = fs.readFileSync(v.vault.file(configScope(scope, pkg)));
  v.faulty.state.failDirectorySync = true;
  assert.throws(() => auto.clear(scope, pkg), (e) => e.status === 503);
  fs.writeFileSync(v.vault.file(configScope(scope, pkg)), saved, { mode: 0o600 }); // the disk brings the old file back
  assert.equal(auto.evaluate(scope, pkg).active, false);
  assert.equal(auto.evaluate(scope, pkg).unconfirmed, true);
  // (d) not clock dependent
  clock.t -= 10 * HOUR; assert.equal(auto.evaluate(scope, pkg).active, false);
  clock.t += 30 * HOUR; assert.equal(auto.evaluate(scope, pkg).active, false);
  // (b) PUT whose fsync fails after the rename: the new file is visible but not active.
  assert.throws(() => auto.put(scope, pkg, '4h'), (e) => e.status === 503);
  assert.equal(auto.evaluate(scope, pkg).active, false);
  assert.equal(auto.status(scope, pkg).mode, 'unconfirmed');
  // (c) a confirmed operation restores the scope at once.
  v.faulty.state.failDirectorySync = false;
  auto.put(scope, pkg, '4h');
  assert.equal(auto.evaluate(scope, pkg).active, true);
  v.faulty.state.failDirectorySync = true;
  assert.throws(() => auto.clear(scope, pkg), /write-unconfirmed/);
  v.faulty.state.failDirectorySync = false;
  auto.clear(scope, pkg);
  assert.equal(auto.evaluate(scope, pkg).mode, 'off');
  // (e) the same for a trust slot.
  const trustDir = path.join(v.root, 'trusted'); fs.mkdirSync(trustDir); fs.writeFileSync(path.join(trustDir, 'gradlew'), ''); fs.writeFileSync(path.join(trustDir, 'settings.gradle'), '');
  const consent = path.join(v.root, 'consent'); fs.mkdirSync(consent);
  auto.addTrust(scope, consent, { path: trustDir });
  assert.equal(auto.trustEntries(scope).length, 1);
  v.faulty.state.failDirectorySync = true;
  assert.throws(() => auto.removeTrust(scope, { path: trustDir }), /write-unconfirmed/);
  assert.equal(auto.trustEntries(scope).length, 0, 'an unconfirmed slot is not trusted');
  v.faulty.state.failDirectorySync = false;
  auto.removeTrust(scope, { path: trustDir });
  assert.equal(auto.listTrust(scope).folders.length, 0);
  auto.addTrust(scope, consent, { path: trustDir });
  assert.equal(auto.trustEntries(scope).length, 1);
});

test('unconfirmed is shared by every instance on the same vault directory and independent across directories; a fresh process forgets it', (t) => {
  const v = vaultFixture(t, { fsFactory: true });
  const other = vaultFixture(t);
  const a = new AutoApprove({ vault: v.vault }), b = new AutoApprove({ vault: v.make() }), c = new AutoApprove({ vault: other.vault });
  t.after(() => { a.close(); b.close(); c.close(); });
  const scope = 'owner\n/work/app', pkg = 'com.example.app';
  a.put(scope, pkg, 'permanent'); c.put(scope, pkg, 'permanent');
  assert.equal(b.evaluate(scope, pkg).active, true);
  const saved = fs.readFileSync(v.vault.file(configScope(scope, pkg)));
  v.faulty.state.failDirectorySync = true;
  assert.throws(() => a.clear(scope, pkg), /write-unconfirmed/);
  fs.writeFileSync(v.vault.file(configScope(scope, pkg)), saved, { mode: 0o600 });
  assert.equal(b.evaluate(scope, pkg).active, false, 'the second instance sees the failure of the first');
  assert.equal(c.evaluate(scope, pkg).active, true, 'another vault directory is independent');
  // GUARANTEE BOUNDARY: a new process (empty module state) after the file came back has no memory of the failure.
  PlayVault.resetUnconfirmed();
  const fresh = new AutoApprove({ vault: v.make() });
  t.after(() => fresh.close());
  assert.equal(fresh.evaluate(scope, pkg).active, true);
});

test('timed mode: expiry boundary, restart does not extend it, permanent ignores the clock, eod is local midnight', (t) => {
  const clock = makeClock();
  const v = vaultFixture(t);
  const auto = new AutoApprove({ vault: v.vault, now: clock });
  t.after(() => auto.close());
  const scope = 'owner\n/work/app', pkg = 'com.example.app';
  assert.equal(auto.evaluate(scope, pkg).active, false, 'default is off');
  const status = auto.put(scope, pkg, '30m');
  assert.equal(status.expiresAt, clock.t + 30 * MINUTE);
  clock.t += 30 * MINUTE - 1; assert.equal(auto.evaluate(scope, pkg).active, true);
  clock.t += 1; assert.equal(auto.evaluate(scope, pkg).active, false);
  const restarted = new AutoApprove({ vault: v.make(), now: clock });
  t.after(() => restarted.close());
  assert.equal(restarted.evaluate(scope, pkg).active, false, 'a restart never extends it');
  assert.equal(auto.put(scope, pkg, '1h').expiresAt, clock.t + HOUR);
  assert.equal(auto.put(scope, pkg, '4h').expiresAt, clock.t + 4 * HOUR);
  const eod = auto.put(scope, pkg, 'eod').expiresAt, end = new Date(clock.t); end.setHours(24, 0, 0, 0);
  assert.equal(eod, end.getTime());
  auto.put(scope, pkg, 'permanent');
  clock.t -= 100 * HOUR; assert.equal(auto.evaluate(scope, pkg).active, true);
  clock.t += 500 * HOUR; assert.equal(auto.evaluate(scope, pkg).active, true);
  assert.throws(() => auto.put(scope, pkg, '2h'), /invalid-auto-approve-mode/);
  assert.throws(() => auto.put(scope, 'not a package', '1h'));
  assert.throws(() => auto.put('owner\n/work\nevil', pkg, '1h'), /invalid-workspace-folder/);
  // Two packages in one folder are independent.
  auto.clear(scope, pkg); auto.put(scope, 'com.example.other', '1h');
  assert.equal(auto.evaluate(scope, pkg).active, false);
  assert.equal(auto.evaluate(scope, 'com.example.other').active, true);
});

test('a clock set back invalidates a timed entry in STATE only, also after a restart, and it does not revive', (t) => {
  const clock = makeClock();
  const v = vaultFixture(t);
  const auto = new AutoApprove({ vault: v.vault, now: clock });
  t.after(() => auto.close());
  const scope = 'owner\n/work/app', pkg = 'com.example.app';
  auto.put(scope, pkg, '4h');
  clock.t += 30 * MINUTE; assert.equal(auto.evaluate(scope, pkg).active, true);
  const configBefore = fs.readFileSync(v.vault.file(configScope(scope, pkg)));
  clock.t -= 10 * MINUTE;
  assert.equal(auto.evaluate(scope, pkg).active, false);
  const { setAt } = v.vault.read(configScope(scope, pkg));
  assert.equal(v.vault.read(stateScope(scope)).invalidated[pkg], setAt);
  assert.deepEqual(fs.readFileSync(v.vault.file(configScope(scope, pkg))), configBefore, 'CONFIG is never written by the server');
  clock.t += 3 * HOUR; assert.equal(auto.evaluate(scope, pkg).active, false, 'the clock catching up does not revive it');
  clock.t += 10 * MINUTE;
  auto.put(scope, pkg, '4h'); assert.equal(auto.evaluate(scope, pkg).active, true, 'a new PUT is a new generation');
  // After a restart: first evaluation compares with the persisted watermark.
  clock.t += 20 * MINUTE; assert.equal(auto.evaluate(scope, pkg).active, true);
  clock.t -= 5 * MINUTE;
  const restarted = new AutoApprove({ vault: v.make(), now: clock });
  t.after(() => restarted.close());
  assert.equal(restarted.evaluate(scope, pkg).active, false);
});

test('clock guarantee boundary: a clock moved back while nothing evaluated the setting is not detected', (t) => {
  const clock = makeClock();
  const v = vaultFixture(t);
  const auto = new AutoApprove({ vault: v.vault, now: clock });
  t.after(() => auto.close());
  const scope = 'owner\n/work/app', pkg = 'com.example.app';
  auto.put(scope, pkg, '4h');
  clock.t += 10 * MINUTE; auto.evaluate(scope, pkg); // watermark = +10 min; the server then stops
  clock.t += 2 * HOUR; // time passes with no process; the admin then sets the clock back to +20 min
  clock.t = Date.UTC(2026, 11, 14, 12, 20, 0);
  const restarted = new AutoApprove({ vault: v.make(), now: clock });
  t.after(() => restarted.close());
  // 20 min is not before the +10 min watermark, so this documented gap is not detected.
  assert.equal(restarted.evaluate(scope, pkg).active, true);
});

test('the heartbeat starts lazily, writes the watermark and stops after the timed entry ends and on close()', (t) => {
  const clock = makeClock();
  const v = vaultFixture(t);
  const timers = [];
  const auto = new AutoApprove({
    vault: v.vault, now: clock,
    setInterval: (fn, ms) => { const timer = { fn, ms, cleared: false, unref() {} }; timers.push(timer); return timer; },
    clearInterval: (timer) => { timer.cleared = true; },
  });
  const scope = 'owner\n/work/app', pkg = 'com.example.app';
  assert.equal(auto.evaluate(scope, pkg).active, false); assert.equal(timers.length, 0, 'nothing starts for an untouched setting');
  auto.put(scope, 'com.example.perm', 'permanent'); assert.equal(timers.length, 0, 'permanent needs no heartbeat');
  auto.put(scope, pkg, '30m');
  assert.equal(timers.length, 1); assert.equal(timers[0].ms, 60000);
  clock.t += 5 * MINUTE; timers[0].fn();
  assert.equal(v.vault.read(stateScope(scope)).lastSeenAt, clock.t);
  clock.t += 30 * MINUTE; timers[0].fn();
  assert.equal(timers[0].cleared, true, 'stopped once no timed entry remains');
  auto.put(scope, pkg, '30m'); assert.equal(timers.length, 2);
  auto.close(); assert.equal(timers[1].cleared, true);
});

test('hourly limit: ten reservations per folder and package, then a card; the window slides', (t) => {
  const clock = makeClock();
  const v = vaultFixture(t);
  const auto = new AutoApprove({ vault: v.vault, now: clock });
  t.after(() => auto.close());
  const scope = 'owner\n/work/app', pkg = 'com.example.app';
  auto.put(scope, pkg, 'permanent'); auto.put(scope, 'com.example.other', 'permanent');
  const results = Array.from({ length: 12 }, () => auto.decide(scope, pkg));
  assert.equal(results.filter(Boolean).length, 10);
  assert.ok(auto.decide(scope, 'com.example.other'), 'another package has its own counter');
  clock.t += HOUR + 1;
  assert.ok(auto.decide(scope, pkg));
  assert.equal(auto.status(scope, pkg).used, 1);
});

test('a corrupt config file means a normal card, not an exception', async (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.vault.file(configScope(f.scope, PACKAGE)), randomBytes(64), { mode: 0o600 });
  const request = await f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal });
  assert.equal(request.state, 'pending');
});

test('auto-approval runs prepare, submit and publish_draft on internal without a card, with the audit trail', async (t) => {
  const f = fixture(t, { draft: { status: 'draft', versionCodes: ['12'], name: '1.2', releaseNotes: [{ language: 'pl-PL', text: 'x' }] }, bundles: [{ versionCode: 11 }, { versionCode: 12, sha256: 'ab'.repeat(32) }] });
  f.autoApprove.put(f.scope, PACKAGE, '1h');
  const events = [];
  f.requests.observe((event) => events.push(`${event.type}:${event.outcome || ''}:${event.id.endsWith(':result') ? 'result' : 'card'}`));
  // publish_draft first (a draft exists)
  const draft = await f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'publish_draft', args: { packageName: PACKAGE, track: 'internal' } });
  assert.equal(draft.state, 'running'); assert.equal(draft.auto.mode, 'timed');
  assert.throws(() => approve(f.requests, draft.requestId), /not-pending/);
  assert.throws(() => f.requests.answer(draft.requestId, { chatId: 'chat-1', decision: 'auto', owner: 'owner' }), /not-pending|invalid-decision/);
  assert.equal((await waitDone(f, draft.requestId)).state, 'done');
  assert.equal(f.commits(), 1);
  assert.equal(f.posted.length, 0, 'a waited result is not posted again');
  const log = f.autoApprove.status(f.scope, PACKAGE, { forOwner: true }).log;
  assert.equal(log[0].hash, 'ab'.repeat(32)); assert.equal(log[0].state, 'done');
  assert.ok(events.includes('create::result') && events.includes('settle:completed:result'));
});

test('auto prepare then submit: builder runs, submit commits once, checks stay in force', async (t) => {
  const f = fixture(t);
  f.autoApprove.put(f.scope, PACKAGE, 'permanent');
  const events = [];
  f.requests.observe((event) => events.push(`${event.type}:${event.outcome || ''}`));
  const prepare = await f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal });
  assert.equal(prepare.state, 'running');
  const prepared = await waitDone(f, prepare.requestId);
  assert.equal(prepared.state, 'done'); assert.equal(f.built.length, 1);
  assert.equal(f.commits(), 0);
  const submit = await f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'submit' });
  assert.equal(submit.state, 'running');
  assert.equal((await waitDone(f, submit.requestId)).result.state, 'submitted');
  assert.equal(f.commits(), 1);
  // second submit: nothing is ready any more, even with auto on
  await assert.rejects(f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'submit' }), /release-not-ready-or-already-submitted/);
  assert.deepEqual(events.filter((event) => !event.startsWith('result:')), ['create:', 'settle:auto', 'create:', 'settle:completed', 'create:', 'settle:auto', 'create:', 'settle:completed']);
  const prompt = buildPlayResultPrompt({ requestId: 'r', action: 'prepare', state: 'done', auto: { mode: 'timed', expiresAt: Date.UTC(2026, 0, 1) } });
  assert.match(prompt, /approved automatically/); assert.doesNotMatch(prompt, /The human answered/);
});

test('auto does not apply to reconcile, production, other packages or other folders', async (t) => {
  const f = fixture(t);
  f.autoApprove.put(f.scope, PACKAGE, 'permanent');
  for (const mode of ['permanent', '1h']) {
    f.autoApprove.put(f.scope, PACKAGE, mode);
    // An unfinished release: reconcile on internal stays a card, runs only after approval.
    f.vault.write(f.scope, { ...f.vault.read(f.scope), release: { id: 'rel-' + mode, state: 'preparation-failed', packageName: PACKAGE, versionCode: 12, versionName: '1.2', target: 'internal', hash: 'h' } });
    const reconcile = await f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'reconcile' });
    assert.equal(reconcile.state, 'pending');
    assert.equal(f.vault.read(f.scope).release.id, 'rel-' + mode, 'nothing archived before the answer');
    approve(f.requests, reconcile.requestId);
    assert.equal((await waitDone(f, reconcile.requestId)).state, 'done');
  }
  // production prepare is a card even when the agent passes nothing odd
  const production = await f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: { ...proposal, track: 'production' } });
  assert.equal(production.state, 'pending');
  approve(f.requests, production.requestId); await waitDone(f, production.requestId);
  // a release prepared for production stays a card on submit, whatever argument is passed
  const submit = await f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'submit', args: { track: 'internal' } });
  assert.equal(submit.state, 'pending');
  assert.equal(f.commits(), 0);
  f.requests.answer(submit.requestId, { chatId: 'chat-1', decision: 'deny', owner: 'owner' });
  // another package: no setting
  resetRelease(f);
  f.autoApprove.put(f.scope, 'com.example.other', 'permanent'); f.autoApprove.clear(f.scope, PACKAGE);
  const other = await f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: { ...proposal, versionCode: 13 } });
  assert.equal(other.state, 'pending');
  f.requests.answer(other.requestId, { chatId: 'chat-1', decision: 'deny', owner: 'owner' });
});

test('a setting of one folder does not apply to another folder', async (t) => {
  const f = fixture(t);
  const sibling = path.join(path.dirname(f.folder), 'other-app');
  initRepo(sibling); fs.writeFileSync(path.join(sibling, 'gradlew'), ''); git(sibling, 'add', 'gradlew'); git(sibling, 'commit', '-qm', 'w');
  f.vault.write('owner\n' + sibling, f.vault.read(f.scope));
  f.autoApprove.put(f.scope, PACKAGE, 'permanent');
  const request = await f.requests.propose({ chatId: 'chat-1', folder: sibling, action: 'prepare', args: proposal });
  assert.equal(request.state, 'pending');
});

test('existing checks stay in force with auto on: dirty repo, lower version code, AAB hash', async (t) => {
  const f = fixture(t);
  f.autoApprove.put(f.scope, PACKAGE, 'permanent');
  fs.writeFileSync(path.join(f.folder, 'dirty.txt'), 'x');
  await assert.rejects(f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal }), /build-folder-dirty/);
  fs.rmSync(path.join(f.folder, 'dirty.txt'));
  await assert.rejects(f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: { ...proposal, versionCode: 11 } }), /version-code-not-higher-than-play/);
  const prepare = await f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal });
  const prepared = await waitDone(f, prepare.requestId);
  const bag = f.vault.read(f.scope);
  fs.appendFileSync(path.join(f.vault.directory, digest(f.scope) + '-' + prepared.result.id + '.aab'), 'tamper');
  const submit = await f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'submit' });
  assert.equal((await waitDone(f, submit.requestId)).error, 'artifact-changed');
  assert.equal(f.commits(), 0); assert.ok(bag.release);
});

test('disabling during a paused catalog call yields a normal card; DELETE works while the folder lock is held', async (t) => {
  let release; const gate = new Promise((resolve) => { release = resolve; });
  const f = fixture(t, { gate });
  f.autoApprove.put(f.scope, PACKAGE, 'permanent');
  const pending = f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(fs.readdirSync(f.vault.directory).some((name) => name.endsWith('.lock')), 'catalog holds the folder lock');
  f.autoApprove.clear(f.scope, PACKAGE); // no release-busy
  release();
  assert.equal((await pending).state, 'pending');
  assert.equal(f.built.length, 0);
});

test('expiry during a paused catalog call yields a normal card', async (t) => {
  const clock = makeClock(); let release; const gate = new Promise((resolve) => { release = resolve; });
  const f = fixture(t, { gate, clock });
  f.autoApprove.put(f.scope, PACKAGE, '30m');
  const pending = f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal });
  await new Promise((resolve) => setTimeout(resolve, 50));
  clock.t += 31 * MINUTE; release();
  assert.equal((await pending).state, 'pending');
});

test('two instances: DELETE by one wins over a stale decision or a late state write of the other; packages stay independent', (t) => {
  const v = vaultFixture(t);
  const a = new AutoApprove({ vault: v.vault }), b = new AutoApprove({ vault: v.make() });
  t.after(() => { a.close(); b.close(); });
  const scope = 'owner\n/work/app', pkg = 'com.example.app', pkgB = 'com.example.other';
  a.put(scope, pkg, 'permanent'); a.put(scope, pkgB, 'permanent');
  const stale = a.readState(scope); // A has read its state and is about to write it later
  b.clear(scope, pkg);
  assert.equal(a.decide(scope, pkg), null, 'A resumes: the setting is gone');
  a.writeState(scope, stale); // late write of an old STATE snapshot
  assert.equal(a.evaluate(scope, pkg).active, false);
  assert.equal(b.evaluate(scope, pkgB).active, true);
  assert.equal(v.vault.read(configScope(scope, pkg)).mode, undefined);
});

test('the server never writes CONFIG or trust slots while deciding', async (t) => {
  const f = fixture(t);
  f.autoApprove.put(f.scope, PACKAGE, '30m');
  const writes = [];
  const original = f.vault.write.bind(f.vault), originalCreate = f.vault.create.bind(f.vault), originalRemove = f.vault.remove.bind(f.vault);
  f.vault.write = (scope, value) => { writes.push(scope); return original(scope, value); };
  f.vault.create = (scope, value) => { writes.push(scope); return originalCreate(scope, value); };
  f.vault.remove = (scope) => { writes.push(scope); return originalRemove(scope); };
  const request = await f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal });
  await waitDone(f, request.requestId);
  f.autoApprove.tick();
  assert.equal(writes.some((scope) => scope.startsWith('auto-approve-config') || scope.startsWith('auto-approve-trust')), false);
});

// ---- trusted build folders ------------------------------------------------------------------------

/** A second Gradle build folder next to the consent folder, on its own repository. */
function releaseFolder(f, name = 'release-app', { includeBuild = null } = {}) {
  const dir = path.join(path.dirname(f.folder), name);
  initRepo(dir);
  fs.writeFileSync(path.join(dir, 'gradlew'), '');
  fs.writeFileSync(path.join(dir, 'settings.gradle'), includeBuild ? `includeBuild("${includeBuild}")\n` : '');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'gradle');
  return fs.realpathSync(dir);
}
/** A prepared release stays `ready` until it is submitted; drop it so the next prepare can be proposed. */
const resetRelease = (f) => { const bag = f.vault.read(f.scope); delete bag.release; f.vault.write(f.scope, bag); };
const prepareIn = (f, buildFolder, extra = {}) => { resetRelease(f); return prepareRaw(f, buildFolder, extra); };
const prepareRaw = (f, buildFolder, extra = {}) => f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: { ...proposal, buildFolder, ...extra } });

test('trust_folder may name another known project, nothing else may leave the workspace', async (t) => {
  const f = fixture(t);
  const project = path.join(path.dirname(f.folder), 'other-project');
  const lib = path.join(path.dirname(project), 'other-lib');
  for (const dir of [project, lib]) { initRepo(dir); fs.writeFileSync(path.join(dir, 'gradlew'), ''); fs.writeFileSync(path.join(dir, 'settings.gradle'), ''); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'x'); }
  const known = async (folder) => folder === project;
  const tools = Object.fromEntries(createPlayMcpTools({ requests: f.requests, waitMs: 0, knownProject: known }).map((tool) => [tool.name, tool]));
  const context = { session: { chatId: 'chat-1', workspaceFolder: f.folder } };
  const refused = await tools.play_request.handler({ action: 'trust_folder', folder: lib, build_folder: lib }, context);
  assert.equal(refused.structuredContent.error, 'folder-outside-workspace');
  const submit = await tools.play_request.handler({ action: 'submit', folder: project }, context);
  assert.equal(submit.structuredContent.error, 'folder-outside-workspace');
  const created = await tools.play_request.handler({ action: 'trust_folder', folder: project, build_folder: lib, worktrees: true }, context);
  assert.equal(created.structuredContent.state, 'pending');
  const card = f.requests.get(created.structuredContent.requestId);
  assert.equal(card.folder, project);
  assert.equal(card.trustFolder, fs.realpathSync(lib));
});

test('a module attached through projectDir must be clean and trusted; local.properties wins over the default', async (t) => {
  const f = fixture(t);
  const release = releaseFolder(f);
  const parent = path.dirname(f.folder);
  const repo = (name) => { const dir = path.join(parent, name); initRepo(dir); fs.mkdirSync(path.join(dir, 'ui')); fs.writeFileSync(path.join(dir, 'ui', 'build.gradle'), ''); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'ui'); return fs.realpathSync(dir); };
  const unused = repo('ui-default'); fs.writeFileSync(path.join(unused, 'dirty.txt'), 'x');
  const used = repo('ui-release');
  fs.writeFileSync(path.join(release, 'settings.gradle'), 'include(":ui")\nproject(":ui").projectDir = file(local.getProperty("ui.dir", "../ui-default/ui"))\n');
  fs.writeFileSync(path.join(release, '.gitignore'), 'local.properties\n');
  git(release, 'add', '.'); git(release, 'commit', '-qm', 'module');
  fs.writeFileSync(path.join(release, 'local.properties'), 'ui.dir=../ui-release/ui\n');
  f.autoApprove.put(f.scope, PACKAGE, 'permanent');
  f.autoApprove.addTrust(f.scope, f.folder, { path: release });

  fs.writeFileSync(path.join(used, 'dirty.txt'), 'x');
  await assert.rejects(prepareIn(f, release), /build-folder-dirty/);
  fs.rmSync(path.join(used, 'dirty.txt'));

  const card = await prepareIn(f, release);
  assert.equal(card.state, 'pending');
  assert.equal(f.requests.get(card.requestId).autoBlockedFolder, used);
  f.requests.answer(card.requestId, { chatId: 'chat-1', decision: 'deny', owner: 'owner' });

  f.autoApprove.addTrust(f.scope, f.folder, { path: used });
  const auto = await prepareIn(f, release);
  assert.equal(auto.state, 'running');
  assert.equal((await waitDone(f, auto.requestId)).state, 'done');
});

test('trust_folder stores the folder only after the human approves the card, also with auto-approval on', async (t) => {
  const f = fixture(t);
  const release = releaseFolder(f);
  f.autoApprove.put(f.scope, PACKAGE, 'permanent');
  const request = await f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'trust_folder', args: { buildFolder: release, worktrees: true } });
  assert.equal(request.state, 'pending');
  assert.equal(f.requests.get(request.requestId).trustFolder, release);
  assert.equal(f.autoApprove.trustEntries(f.scope).length, 0);
  approve(f.requests, request.requestId);
  assert.equal((await waitDone(f, request.requestId)).state, 'done');
  assert.deepEqual(f.autoApprove.trustEntries(f.scope).map((entry) => [entry.path, entry.worktrees]), [[release, true]]);
});

test('approve_trust on a blocked card trusts the main repository of a release worktree, so the next release is automatic', async (t) => {
  const f = fixture(t);
  const main = releaseFolder(f, 'main-app');
  const worktree = (version) => { const dir = path.join(path.dirname(main), 'app-' + version); git(main, 'worktree', 'add', '-q', dir, '-b', 'release-' + version); return dir; };
  f.autoApprove.put(f.scope, PACKAGE, 'permanent');
  const card = await prepareIn(f, worktree('1'));
  const offer = [{ path: main, worktrees: true }];
  const view = consentWidgetPresentation(PLAY_CONSENT_KIND, f.requests.get(card.requestId));
  assert.deepEqual(view.trustOffer, offer);
  assert.deepEqual(consentWidgetView({ props: { kind: PLAY_CONSENT_KIND, consent_id: card.requestId }, consent: view }).decisions, ['approve', 'approve_trust', 'deny']);
  assert.equal(f.autoApprove.trustEntries(f.scope).length, 0, 'an offer alone stores nothing');
  assert.throws(() => f.requests.answer(card.requestId, { chatId: 'chat-1', decision: 'approve_trust', owner: '' }), /owner-session-required/);
  assert.equal(f.autoApprove.trustEntries(f.scope).length, 0);
  f.requests.answer(card.requestId, { chatId: 'chat-1', decision: 'approve_trust', owner: 'owner' });
  assert.deepEqual(f.autoApprove.trustEntries(f.scope), offer);
  assert.equal((await waitDone(f, card.requestId)).state, 'done');
  // The next version lives in a worktree that did not exist when the owner answered.
  assert.equal(f.autoApprove.covers(f.scope, f.folder, worktree('2')).ok, true);
});

test('approve_trust offers a plain folder itself, keeps the card when storing fails and is refused without an offer', async (t) => {
  const f = fixture(t);
  const release = releaseFolder(f);
  const answer = (id, decision) => f.requests.answer(id, { chatId: 'chat-1', decision, owner: 'owner' });
  const plain = await prepareIn(f, release);
  assert.equal(f.requests.get(plain.requestId).trustOffer, undefined, 'auto-approval is off');
  assert.throws(() => answer(plain.requestId, 'approve_trust'), /invalid-decision/);
  answer(plain.requestId, 'deny');

  f.autoApprove.put(f.scope, PACKAGE, 'permanent');
  const card = await prepareIn(f, release);
  assert.deepEqual(f.requests.get(card.requestId).trustOffer, [{ path: release, worktrees: false }]);
  const { addTrust } = f.autoApprove;
  f.autoApprove.addTrust = () => { throw new Error('trust-list-full'); };
  assert.throws(() => answer(card.requestId, 'approve_trust'), /trust-list-full/);
  f.autoApprove.addTrust = addTrust;
  assert.ok(f.requests.get(card.requestId), 'the card still waits for an answer');
  assert.equal(f.built.length, 0);
  answer(card.requestId, 'deny');
  assert.equal(f.autoApprove.trustEntries(f.scope).length, 0);
});

test('trusted folder: build inside it is auto with trustedBy; neighbours with a shared name prefix, other includeBuild and symlink escapes are cards', async (t) => {
  const f = fixture(t);
  const release = releaseFolder(f);
  f.autoApprove.put(f.scope, PACKAGE, 'permanent');
  // the unrelated pending card of the first proposal must be closed before the next one
  const deny = async (request) => f.requests.answer(request.requestId, { chatId: 'chat-1', decision: 'deny', owner: 'owner' });
  const card = await prepareIn(f, release); assert.equal(card.state, 'pending');
  assert.equal(f.requests.get(card.requestId).autoBlocked, 'untrusted-build-folder', 'the card says why it was not automatic');
  await deny(card);

  f.autoApprove.addTrust(f.scope, f.folder, { path: release });
  const auto = await prepareIn(f, release);
  assert.equal(auto.state, 'running'); assert.equal(auto.auto.mode, 'permanent');
  assert.equal((await waitDone(f, auto.requestId)).state, 'done');
  assert.equal(f.built[0], release);
  const row = f.autoApprove.status(f.scope, PACKAGE, { forOwner: true }).log[0];
  assert.equal(row.trustedBy, release);
  assert.equal(JSON.stringify(await f.requests.status(f.folder, undefined)).includes(release), false, 'agent status has no trusted paths');

  // a neighbour whose name starts with the trusted one is not covered
  const sibling = releaseFolder(f, 'release-app-evil');
  const cardSibling = await prepareIn(f, sibling, { versionCode: 20 }); assert.equal(cardSibling.state, 'pending'); await deny(cardSibling);
  // includeBuild pointing out of the trusted set (with or without Git)
  const outside = path.join(path.dirname(f.folder), 'no-git-lib'); fs.mkdirSync(outside);
  fs.writeFileSync(path.join(release, 'settings.gradle'), 'includeBuild("../no-git-lib")\n'); git(release, 'commit', '-qam', 'include');
  const cardInclude = await prepareIn(f, release, { versionCode: 21 }); assert.equal(cardInclude.state, 'pending'); await deny(cardInclude);
  // symlinked build folder leaving the trusted set resolves to its target
  const link = path.join(path.dirname(f.folder), 'link-to-sibling'); fs.symlinkSync(sibling, link);
  const cardLink = await prepareIn(f, link, { versionCode: 22 }); assert.equal(cardLink.state, 'pending'); await deny(cardLink);
  // gradlew symlinked out of the allowed folders
  const wrapperHost = releaseFolder(f, 'wrapper-host'); const evil = path.join(path.dirname(f.folder), 'evil-gradlew'); fs.writeFileSync(evil, '');
  fs.rmSync(path.join(wrapperHost, 'gradlew')); fs.symlinkSync(evil, path.join(wrapperHost, 'gradlew')); git(wrapperHost, 'add', '-A'); git(wrapperHost, 'commit', '-qm', 'link');
  f.autoApprove.addTrust(f.scope, f.folder, { path: wrapperHost });
  const cardWrapper = await prepareIn(f, wrapperHost, { versionCode: 23 }); assert.equal(cardWrapper.state, 'pending'); await deny(cardWrapper);
  // trust in one consent folder does not apply to another
  assert.deepEqual(new AutoApprove({ vault: f.vault }).trustEntries('owner\n/elsewhere'), []);
});

test('monorepo build folder (repository root above the consent folder) is a normal card', async (t) => {
  const f = fixture(t);
  const mono = path.join(path.dirname(f.folder), 'mono'); initRepo(mono);
  const sub = path.join(mono, 'android'); fs.mkdirSync(sub); fs.writeFileSync(path.join(sub, 'gradlew'), ''); git(mono, 'add', '-A'); git(mono, 'commit', '-qm', 'sub');
  const scope = 'owner\n' + sub;
  f.vault.write(scope, f.vault.read(f.scope));
  f.autoApprove.put(scope, PACKAGE, 'permanent');
  const request = await f.requests.propose({ chatId: 'chat-1', folder: sub, action: 'prepare', args: proposal });
  assert.equal(request.state, 'pending');
  // and the root cannot be added as trusted: it is an ancestor of the consent folder
  fs.writeFileSync(path.join(mono, 'gradlew'), ''); fs.writeFileSync(path.join(mono, 'settings.gradle'), '');
  assert.throws(() => f.autoApprove.addTrust(scope, sub, { path: mono }), /trust-path-too-broad/);
});

test('worktrees option: linked worktree of the trusted repository is trusted; forged gitdir, subdirectory and foreign repo are not', async (t) => {
  const f = fixture(t);
  const main = releaseFolder(f, 'main-repo');
  const linked = path.join(path.dirname(f.folder), 'linked-wt');
  git(main, 'worktree', 'add', '-q', linked, '-b', 'wt');
  const linkedReal = fs.realpathSync(linked);
  const foreign = releaseFolder(f, 'foreign-repo');
  const entries = [{ path: main, worktrees: true }];
  assert.equal(trusted(entries, linkedReal), main);
  assert.equal(trusted([{ path: main, worktrees: false }], linkedReal), null, 'off by default');
  assert.equal(trusted(entries, foreign), null);
  const sub = path.join(linkedReal, 'sub'); fs.mkdirSync(sub);
  assert.equal(trusted(entries, sub), null, 'a subdirectory is not a worktree root');
  // a forged .git/worktrees/*/gitdir pointing to a foreign project does not bring it in
  const forged = path.join(main, '.git', 'worktrees', 'forged'); fs.mkdirSync(forged);
  fs.writeFileSync(path.join(forged, 'gitdir'), path.join(foreign, '.git') + '\n'); fs.writeFileSync(path.join(forged, 'HEAD'), 'ref: refs/heads/master\n');
  assert.equal(trusted(entries, foreign), null);
  // end to end through the registry
  f.autoApprove.put(f.scope, PACKAGE, 'permanent');
  f.autoApprove.addTrust(f.scope, f.folder, { path: main, worktrees: true });
  const request = await prepareIn(f, linkedReal);
  assert.equal(request.state, 'running');
  await waitDone(f, request.requestId);
});

test('trusted() runs git safely and treats prunable, failing or ambiguous output as no trust', () => {
  const dir = fs.realpathSync(os.tmpdir());
  const seen = [];
  const make = (porcelain, { common = '.git', top = null } = {}) => (cwd, args) => {
    seen.push([cwd, args]);
    if (args[0] === 'rev-parse' && args[1] === '--git-common-dir') return common;
    if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return top ?? cwd;
    if (args[0] === 'worktree') return porcelain;
    throw new Error('unexpected');
  };
  const a = fs.mkdtempSync(path.join(dir, 'tw-a-')), b = fs.mkdtempSync(path.join(dir, 'tw-b-'));
  try {
    const common = path.join(a, '.git'); fs.mkdirSync(common);
    const git2 = (cwd, args) => make(`worktree ${a}\nHEAD x\n\nworktree ${b}\nHEAD y\nprunable gitdir file points to non-existent location\n`, { common })(cwd, args);
    assert.equal(trusted([{ path: a, worktrees: true }], b, { git: git2 }), null, 'prunable');
    const ok = (cwd, args) => make(`worktree ${a}\nHEAD x\n\nworktree ${b}\nHEAD y\n`, { common })(cwd, args);
    assert.equal(trusted([{ path: a, worktrees: true }], b, { git: ok }), a);
    assert.equal(trusted([{ path: a, worktrees: true }], b, { git: () => { throw new Error('git failed'); } }), null);
    assert.equal(trusted([{ path: a, worktrees: true }], b, { git: (cwd, args) => (args[0] === 'worktree' ? 'garbage' : make('', { common })(cwd, args)) }), null);
  } finally { fs.rmSync(a, { recursive: true, force: true }); fs.rmSync(b, { recursive: true, force: true }); }
});

test('the default git helper disables hooks and fsmonitor and ignores inherited GIT_* variables', async () => {
  const { safeGit, SAFE_GIT_FLAGS, safeGitEnvironment } = await import('../lib/android/play/auto-approve.js');
  assert.deepEqual(SAFE_GIT_FLAGS, ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null']);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'safe-git-'));
  try {
    initRepo(dir);
    process.env.GIT_DIR = '/nonexistent-git-dir';
    assert.equal('GIT_DIR' in safeGitEnvironment(), false);
    assert.equal(safeGit(dir, ['rev-parse', '--is-inside-work-tree']), 'true');
  } finally { delete process.env.GIT_DIR; fs.rmSync(dir, { recursive: true, force: true }); }
});

test('trust list validation: broad paths, ancestors, non-Gradle, missing, file, newline, the 11th entry, idempotence, realpath', (t) => {
  const v = vaultFixture(t);
  const auto = new AutoApprove({ vault: v.vault });
  t.after(() => auto.close());
  const consent = path.join(v.root, 'repo', 'android'); fs.mkdirSync(consent, { recursive: true });
  const scope = 'owner\n' + consent;
  const gradle = (dir) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'gradlew'), ''); fs.writeFileSync(path.join(dir, 'settings.gradle.kts'), ''); return dir; };
  for (const bad of ['/', '/home', '/tmp', os.homedir(), path.join(v.root, 'repo')]) {
    fs.mkdirSync(bad, { recursive: true }); if (bad === path.join(v.root, 'repo')) gradle(bad);
    assert.throws(() => auto.addTrust(scope, consent, { path: bad }), /trust-path-too-broad|trust-path-not-gradle/, bad);
  }
  assert.throws(() => auto.addTrust(scope, consent, { path: path.join(v.root, 'repo') }), /trust-path-too-broad/);
  const plain = path.join(v.root, 'plain'); fs.mkdirSync(plain);
  assert.throws(() => auto.addTrust(scope, consent, { path: plain }), /trust-path-not-gradle/);
  assert.throws(() => auto.addTrust(scope, consent, { path: path.join(v.root, 'missing') }), /trust-path-not-found/);
  assert.throws(() => auto.addTrust(scope, consent, { path: path.join(plain, '..', 'plain') + '\n' }), /invalid-trust-path|trust-path-not-found/);
  fs.writeFileSync(path.join(v.root, 'file.txt'), ''); assert.throws(() => auto.addTrust(scope, consent, { path: path.join(v.root, 'file.txt') }), /trust-path-not-directory/);
  assert.throws(() => auto.addTrust(scope, consent, { path: 'relative' }), /invalid-trust-path/);
  assert.throws(() => auto.addTrust(scope, consent, { path: plain, worktrees: 'yes' }), /invalid-trust-options/);
  const real = fs.realpathSync(gradle(path.join(v.root, 'g0')));
  const link = path.join(v.root, 'g0-link'); fs.symlinkSync(real, link);
  const first = auto.addTrust(scope, consent, { path: link });
  assert.equal(first.folders[0].path, real, 'realpath is stored');
  auto.addTrust(scope, consent, { path: real }); assert.equal(auto.listTrust(scope).folders.length, 1, 'idempotent');
  assert.equal(auto.addTrust(scope, consent, { path: real, worktrees: true }).folders[0].worktrees, true);
  for (let i = 1; i < 10; i++) auto.addTrust(scope, consent, { path: gradle(path.join(v.root, 'g' + i)) });
  assert.throws(() => auto.addTrust(scope, consent, { path: gradle(path.join(v.root, 'g10')) }), /trust-list-full/);
  assert.equal(auto.removeTrust(scope, { path: path.join(v.root, 'never-added') }).folders.length, 10, 'removing a missing entry succeeds');
  assert.equal(auto.removeTrust(scope, { path: real }).folders.length, 9);
});

test('trust slot storage on a reopened vault: create atomic, parallel adds kept, corrupt slot untrusted and removable by number', async (t) => {
  const v = vaultFixture(t);
  const auto = new AutoApprove({ vault: v.vault });
  t.after(() => auto.close());
  const consent = path.join(v.root, 'c'); fs.mkdirSync(consent);
  const scope = 'owner\n' + consent;
  const dirs = [0, 1, 2].map((i) => { const dir = path.join(v.root, 'b' + i); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'gradlew'), ''); fs.writeFileSync(path.join(dir, 'settings.gradle'), ''); return dir; });
  await Promise.all(dirs.map(async (dir) => auto.addTrust(scope, consent, { path: dir })));
  const reopened = new AutoApprove({ vault: v.make() });
  t.after(() => reopened.close());
  assert.deepEqual(reopened.listTrust(scope).folders.map((row) => row.path).sort(), dirs.map((d) => fs.realpathSync(d)).sort());
  reopened.removeTrust(scope, { path: dirs[1] });
  assert.equal(reopened.listTrust(scope).folders.length, 2, 'DELETE of one slot leaves the others');
  // corrupt slot
  fs.writeFileSync(v.vault.file(trustScope(scope, 5)), randomBytes(64), { mode: 0o600 });
  assert.deepEqual(reopened.listTrust(scope).repairSlots.find((row) => row.slot === 5), { slot: 5, corrupt: true });
  assert.equal(reopened.trustEntries(scope).length, 0, 'any corrupt slot blocks all grants and raises no exception');
  for (let i = 0; i < 8; i++) { const dir = path.join(v.root, 'extra' + i); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'gradlew'), ''); fs.writeFileSync(path.join(dir, 'settings.gradle'), ''); if (i < 7) reopened.addTrust(scope, consent, { path: dir }); else assert.throws(() => reopened.addTrust(scope, consent, { path: dir }), /trust-list-full/); }
  assert.ok(fs.existsSync(v.vault.file(trustScope(scope, 5))), 'the corrupt slot was not overwritten');
  reopened.removeTrust(scope, { slot: 5 });
  assert.equal(reopened.listTrust(scope).repairSlots.some((row) => row.slot === 5), false);
  assert.equal(reopened.trustEntries(scope).length, 9, 'confirmed repair restores the remaining grants');
  assert.throws(() => reopened.removeTrust(scope, { slot: 99 }), /invalid-trust-slot/);
});

test('a corrupt trust slot gives a normal card from propose()', async (t) => {
  const f = fixture(t);
  const release = releaseFolder(f);
  f.autoApprove.put(f.scope, PACKAGE, 'permanent');
  f.autoApprove.addTrust(f.scope, f.folder, { path: release });
  fs.writeFileSync(f.vault.file(trustScope(f.scope, 0)), randomBytes(64), { mode: 0o600 });
  assert.equal((await prepareIn(f, release)).state, 'pending');
});

// ---- integrity before spawn ----------------------------------------------------------------------

test('removing the trust slot between approval and spawn stops the build before gradlew', async (t) => {
  let open; const gate = new Promise((resolve) => { open = resolve; });
  const spawned = [];
  const f = fixture(t, { builder: async ({ built, bytes }, workspace, config, signing, options) => { built.push(workspace); await gate; options.verifyBeforeSpawn(); spawned.push(workspace); return { bytes, fingerprint: 'CERT' }; } });
  const release = releaseFolder(f);
  f.autoApprove.put(f.scope, PACKAGE, 'permanent'); f.autoApprove.addTrust(f.scope, f.folder, { path: release });
  const request = await prepareIn(f, release);
  assert.equal(request.state, 'running');
  await new Promise((resolve) => setTimeout(resolve, 50));
  f.autoApprove.removeTrust(f.scope, { path: release });
  open();
  assert.equal((await waitDone(f, request.requestId)).error, 'build-folder-changed-since-approval');
  assert.deepEqual(spawned, []);
});

test('a card approval also stops when the wrapper content, wrapper jar, HEAD or cleanliness changes before the spawn', async (t) => {
  for (const mutate of [
    (dir) => fs.writeFileSync(path.join(dir, 'gradlew'), 'changed under the same path'),
    (dir) => fs.writeFileSync(path.join(dir, 'gradle', 'wrapper', 'gradle-wrapper.jar'), 'swapped'),
    (dir) => fs.writeFileSync(path.join(dir, 'gradle', 'wrapper', 'gradle-wrapper.properties'), 'swapped'),
    (dir) => { fs.writeFileSync(path.join(dir, 'tracked.txt'), 'new\n'); git(dir, 'commit', '-qam', 'head'); },
    (dir) => fs.writeFileSync(path.join(dir, 'untracked.txt'), 'x'),
    (dir) => fs.appendFileSync(path.join(dir, 'tracked.txt'), 'dirty'),
  ]) {
    let open; const gate = new Promise((resolve) => { open = resolve; });
    const spawned = [];
    const f = fixture(t, { builder: async ({ built, bytes }, workspace, config, signing, options) => { await gate; options.verifyBeforeSpawn(); spawned.push(workspace); return { bytes, fingerprint: 'CERT' }; } });
    // ignored wrapper files: only the content hash can notice a change
    fs.mkdirSync(path.join(f.folder, 'gradle', 'wrapper'), { recursive: true });
    fs.writeFileSync(path.join(f.folder, '.gitignore'), 'gradle/\n'); git(f.folder, 'add', '.gitignore'); git(f.folder, 'commit', '-qm', 'ignore');
    fs.writeFileSync(path.join(f.folder, 'gradle', 'wrapper', 'gradle-wrapper.jar'), 'jar'); fs.writeFileSync(path.join(f.folder, 'gradle', 'wrapper', 'gradle-wrapper.properties'), 'props');
    const request = await f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal });
    assert.equal(request.state, 'pending');
    approve(f.requests, request.requestId);
    await new Promise((resolve) => setTimeout(resolve, 50));
    mutate(f.folder);
    open();
    assert.equal((await waitDone(f, request.requestId)).error, 'build-folder-changed-since-approval');
    assert.deepEqual(spawned, []);
  }
});

test('swapping the gradlew symlink during keytool is caught by the real builder before gradlew starts', async (t) => {
  const key = (() => { try { return execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=Upload', '-days', '2', '-keyout', '/dev/null'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; } })();
  if (!key) { t.skip('openssl is not available'); return; }
  const cert = key.slice(key.indexOf('-----BEGIN CERTIFICATE-----'));
  const ran = [];
  let swap = () => {};
  const runner = async (command, args) => {
    ran.push(path.basename(command));
    if (command === 'keytool') { swap(); return cert; }
    return '';
  };
  const f = fixture(t, { builder: async (_ctx, workspace, config, signing, options) => buildRelease(workspace, config, { ...signing, keystore: 'dGVzdA==', alias: 'upload', storePassword: 'x', keyPassword: 'y' }, { runner, bundletool: '/opt/bundletool.jar', ...options }) });
  const release = releaseFolder(f);
  f.autoApprove.put(f.scope, PACKAGE, 'permanent'); f.autoApprove.addTrust(f.scope, f.folder, { path: release });
  swap = () => { const target = path.join(release, 'gradlew'); fs.rmSync(target); fs.symlinkSync(path.join(path.dirname(f.folder), 'elsewhere'), target); };
  const request = await prepareIn(f, release);
  assert.equal((await waitDone(f, request.requestId)).error, 'build-folder-changed-since-approval');
  assert.equal(ran.includes('gradlew'), false);
});

test('a normal card for a sibling worktree outside the folder reaches manual execution; a swapped path is rejected', async (t) => {
  const f = fixture(t);
  const sibling = releaseFolder(f, 'sibling-wt');
  const request = await prepareIn(f, sibling);
  assert.equal(request.state, 'pending');
  assert.equal(f.requests.get(request.requestId).buildFolder, sibling);
  approve(f.requests, request.requestId);
  assert.equal((await waitDone(f, request.requestId)).state, 'done');
  assert.equal(f.built[0], sibling);
  const second = await prepareIn(f, sibling, { versionCode: 30 });
  fs.rmSync(path.join(sibling, 'gradlew')); fs.symlinkSync(path.join(f.folder, 'gradlew'), path.join(sibling, 'gradlew'));
  approve(f.requests, second.requestId);
  assert.equal((await waitDone(f, second.requestId)).error, 'build-folder-changed-since-approval');
});

// ---- chat audit trail ----------------------------------------------------------------------------

test('consent bridge: one immutable audit card (auto) and a separate result card (completed), restored after re-reading the store', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'play-widgets-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const draft = { status: 'draft', versionCodes: ['12'], name: '1.2', releaseNotes: [] };
  for (const [withHash, withWaiter] of [[true, true], [false, false]]) {
    const f = fixture(t, { draft, bundles: withHash ? [{ versionCode: 12, sha256: 'cd'.repeat(32) }] : [{ versionCode: 11 }] });
    const store = createChatWidgetStore({ dataDir: path.join(dataDir, String(withHash)) });
    const bridge = createConsentWidgetBridge({ getStore: () => store, appendHistory: async () => {} });
    bridge.attach(PLAY_CONSENT_KIND, f.requests);
    f.autoApprove.put(f.scope, PACKAGE, '1h');
    const request = await f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'publish_draft', args: { packageName: PACKAGE, track: 'internal' } });
    const afterCreate = store.list('chat-1');
    assert.equal(afterCreate.length, 1);
    assert.equal(afterCreate[0].state, 'done'); assert.equal(afterCreate[0].resolution.decision, 'auto');
    assert.match(afterCreate[0].resolution.summary, /^Zatwierdzono automatycznie \(tryb timed do \d\d:\d\d\)/);
    assert.ok(afterCreate[0].resolution.summary.length <= 300);
    assert.equal(afterCreate[0].resolution.summary.includes(PACKAGE), true);
    if (withWaiter) await waitDone(f, request.requestId); else await new Promise((resolve) => setTimeout(resolve, 200));
    const cards = createChatWidgetStore({ dataDir: path.join(dataDir, String(withHash)) }).list('chat-1');
    assert.equal(cards.length, 2);
    assert.deepEqual(cards[0].resolution, afterCreate[0].resolution, 'the audit card is unchanged by finish');
    assert.equal(cards[1].props.consent_id, request.requestId + ':result');
    assert.equal(cards[1].resolution.decision, 'completed'); assert.equal(cards[1].state, 'done');
    assert.equal(cards[1].resolution.summary.includes(withHash ? 'cdcdcdcdcdcd' : 'brak hasha'), true);
    assert.equal(f.requests.get(request.requestId + ':result'), null);
    assert.equal(f.posted.length, withWaiter ? 0 : 1, 'the result card itself never wakes the agent');
  }
});

// ---- owner endpoints -------------------------------------------------------------------------------

async function routeFixture(t, f) {
  assert.equal(auth.setPassword('play-auto-test').ok, true);
  const token = auth.createSession(), agent = auth.createSession({ agentSession: true });
  const headers = { cookie: `cr_session=${token}`, [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(token), 'content-type': 'application/json' };
  const app = express();
  app.use((req, _res, next) => { if (req.get('X-Mcp')) req.mcpIntegration = {}; if (req.get('X-Widget')) req.widgetAccess = {}; next(); });
  registerPlayRoutes(app, { service: f.service, requests: f.requests, readSettings: () => ({}), autoApprove: new AutoApprove({ vault: f.vault }) });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/devices/android/play/auto-approve`;
  const call = (method, sub, body, extra = headers, folder = f.folder) => fetch(`${base}${sub}?workspaceFolder=${encodeURIComponent(folder)}${method === 'GET' && body?.packageName ? '&packageName=' + body.packageName : ''}`, { method, headers: extra, ...(method === 'GET' ? {} : { body: JSON.stringify(body) }) });
  return { call, headers, token, agent };
}

test('owner endpoints: session + CSRF only; widget, MCP, agent Browser and folders with a newline are refused', async (t) => {
  const f = fixture(t);
  const r = await routeFixture(t, f);
  const body = { packageName: PACKAGE, mode: '1h' };
  // A request from the agent-driven Browser downgrades its login session, so it gets a session of its own.
  const browserToken = auth.createSession();
  const agentBrowser = { cookie: `cr_session=${browserToken}`, [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(browserToken), 'content-type': 'application/json', [BROWSER_AGENT_PAGE_HEADER]: getBrowserAgentPageToken() };
  for (const sub of ['', '/build-folders']) {
    const payload = sub ? { path: f.folder } : body;
    assert.equal((await r.call('PUT', sub, payload, { 'content-type': 'application/json' })).status, 403, 'no session');
    assert.equal((await r.call('PUT', sub, payload, { cookie: r.headers.cookie, 'content-type': 'application/json' })).status, 403, 'no CSRF');
    assert.equal((await r.call('PUT', sub, payload, { ...r.headers, 'X-Mcp': '1' })).status, 403);
    assert.equal((await r.call('PUT', sub, payload, { ...r.headers, 'X-Widget': '1' })).status, 403);
    assert.equal((await r.call('PUT', sub, payload, { ...r.headers, cookie: `cr_session=${r.agent}` })).status, 403);
    assert.equal((await r.call('PUT', sub, payload, agentBrowser)).status, 403);
    assert.equal((await r.call('DELETE', sub, payload, agentBrowser)).status, 403);
    assert.equal((await r.call('GET', sub, { packageName: PACKAGE }, agentBrowser)).status, 403);
  }
  assert.equal((await r.call('PUT', '', { ...body, mode: '2h' })).status, 400);
  assert.equal((await r.call('PUT', '', { packageName: 'bad', mode: '1h' })).status, 400);
  assert.equal((await r.call('PUT', '', body, r.headers, f.folder + '\nx')).status, 400);
  const mode = async () => (await (await r.call('GET', '', { packageName: PACKAGE })).json()).mode;
  assert.equal(await mode(), 'off', 'nothing was enabled by the refused calls');
  const put = await r.call('PUT', '', body);
  assert.equal(put.status, 200); assert.equal((await put.json()).mode, 'timed');
  assert.equal(await mode(), 'timed');
  const get = await (await r.call('GET', '', { packageName: PACKAGE })).json();
  assert.equal(get.mode, 'timed'); assert.equal(get.limit, 10); assert.ok(get.serverTime);
  assert.equal((await r.call('DELETE', '', { packageName: PACKAGE })).status, 200);
  assert.equal(await mode(), 'off');
  const trustFolder = releaseFolder(f);
  const added = await (await r.call('PUT', '/build-folders', { path: trustFolder, worktrees: false })).json();
  assert.equal(added.folders[0].path, trustFolder);
  assert.equal((await r.call('PUT', '/build-folders', { path: '/' })).status, 400);
  assert.equal((await r.call('DELETE', '/build-folders', { path: trustFolder })).status, 200);
  assert.equal((await (await r.call('GET', '/build-folders')).json()).folders.length, 0);
});

test('a DELETE answered 503 is reported by the route when fsync fails', async (t) => {
  const f = fixture(t, { vaultFs: (directory) => faultyFs(directory).impl });
  const faulty = f.vault.fs;
  const r = await routeFixture(t, f);
  assert.equal((await r.call('PUT', '', { packageName: PACKAGE, mode: 'permanent' })).status, 200);
  // make fsync of the directory fail from now on
  const original = faulty.fsyncSync; const dirFds = new Set(); const open = faulty.openSync;
  faulty.openSync = (file, ...rest) => { const fd = open(file, ...rest); if (file === f.vault.directory) dirFds.add(fd); return fd; };
  faulty.fsyncSync = (fd) => { if (dirFds.has(fd)) throw new Error('EIO'); return original(fd); };
  const response = await r.call('DELETE', '', { packageName: PACKAGE });
  assert.equal(response.status, 503); assert.equal((await response.json()).error, 'secret-store-write-unconfirmed');
  assert.equal((await (await r.call('GET', '', { packageName: PACKAGE })).json()).mode, 'unconfirmed');
});

test('MCP has no tool that writes auto-approval, and play_status shows only mode, expiry and path-free digest', async (t) => {
  const f = fixture(t);
  const tools = createPlayMcpTools({ requests: f.requests, waitMs: 0 });
  assert.deepEqual(tools.map((tool) => tool.name).sort(), ['play_install_stats', 'play_listing', 'play_request', 'play_status', 'play_wait']);
  const request = tools.find((tool) => tool.name === 'play_request');
  assert.equal(JSON.stringify(request.inputSchema).includes('auto'), false, 'play_request has no auto argument');
  assert.match(request.description, /auto-approval/);
  assert.match(request.description, /reconcile and production releases always wait for the human/);
  f.autoApprove.put(f.scope, PACKAGE, '1h');
  const release = releaseFolder(f); f.autoApprove.addTrust(f.scope, f.folder, { path: release });
  const status = await tools.find((tool) => tool.name === 'play_status').handler({ package_name: PACKAGE }, { session: { chatId: 'chat-1', workspaceFolder: f.folder } });
  assert.equal(status.structuredContent.autoApprove.mode, 'timed');
  assert.equal(status.structuredContent.autoApprove.trustedFolders, 1);
  assert.equal(JSON.stringify(status.structuredContent).includes(release), false);
});

test('auto-approval scopes never collide with a folder scope such as W/android', (t) => {
  const v = vaultFixture(t);
  const auto = new AutoApprove({ vault: v.vault });
  t.after(() => auto.close());
  const parent = 'owner\n/W', child = 'owner\n/W/android', pkg = 'com.example.app';
  auto.put(parent, pkg, 'permanent');
  assert.equal(auto.evaluate(child, pkg).active, false);
  assert.notEqual(v.vault.file(configScope(parent, pkg)), v.vault.file(child));
  assert.notEqual(v.vault.file(configScope(child, pkg)), v.vault.file(configScope(parent, pkg)));
  assert.notEqual(v.vault.file(stateScope(child)), v.vault.file(trustScope(child, 0)));
});

// ===== Fix round 1 regressions (F1-F12) ===================================================================

const denyRequest = (f, request) => f.requests.answer(request.requestId, { chatId: 'chat-1', decision: 'deny', owner: 'owner' });

test('F1: a symlinked build folder swapped while the catalog call is pending is caught before the build (auto and card)', async (t) => {
  for (const mode of ['auto', 'card']) {
    let open; const gate = new Promise((resolve) => { open = resolve; });
    const f = fixture(t, { gate });
    const a = releaseFolder(f, 'rel-a-' + mode), b = releaseFolder(f, 'rel-b-' + mode);
    fs.writeFileSync(path.join(b, 'tracked.txt'), 'other head\n'); git(b, 'commit', '-qam', 'another HEAD');
    const link = path.join(path.dirname(f.folder), 'release-link-' + mode); fs.symlinkSync(a, link);
    if (mode === 'auto') { f.autoApprove.put(f.scope, PACKAGE, 'permanent'); f.autoApprove.addTrust(f.scope, f.folder, { path: a }); f.autoApprove.addTrust(f.scope, f.folder, { path: b }); }
    const pending = f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: { ...proposal, buildFolder: link } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    fs.rmSync(link); fs.symlinkSync(b, link); // A -> B while nothing is awaiting the frozen set
    open();
    const request = await pending;
    assert.equal(request.state, mode === 'auto' ? 'running' : 'pending');
    if (mode === 'card') approve(f.requests, request.requestId);
    assert.equal((await waitDone(f, request.requestId)).error, 'build-folder-changed-since-approval');
    assert.deepEqual(f.built, []);
  }
});

test('F2: a trusted worktree never makes an ancestor of the consent folder (monorepo root) trusted', async (t) => {
  const f = fixture(t);
  const mono = releaseFolder(f, 'mono2');
  const sub = path.join(mono, 'android'); fs.mkdirSync(sub); fs.writeFileSync(path.join(sub, 'gradlew'), ''); git(mono, 'add', '-A'); git(mono, 'commit', '-qm', 'sub');
  const second = path.join(path.dirname(f.folder), 'mono2-wt'); git(mono, 'worktree', 'add', '-q', second, '-b', 'wt2');
  const secondReal = fs.realpathSync(second);
  const scope = 'owner\n' + sub;
  f.vault.write(scope, f.vault.read(f.scope));
  f.autoApprove.put(scope, PACKAGE, 'permanent');
  f.autoApprove.addTrust(scope, sub, { path: secondReal, worktrees: true });
  assert.deepEqual(f.autoApprove.covers(scope, sub, mono), { ok: false }, 'git lists the main root, but it is an ancestor');
  assert.equal(f.autoApprove.covers(scope, sub, secondReal).ok, true, 'the sibling worktree itself is still trusted');
  const request = await f.requests.propose({ chatId: 'chat-1', folder: sub, action: 'prepare', args: proposal });
  assert.equal(request.state, 'pending');
});

test('F3: Kotlin triple-quoted and non-literal includeBuild never qualify for auto, literal ones are checked', async (t) => {
  const f = fixture(t);
  f.autoApprove.put(f.scope, PACKAGE, 'permanent');
  const external = path.join(path.dirname(f.folder), 'external-lib'); fs.mkdirSync(external, { recursive: true });
  const cases = [
    ['settings.gradle.kts', 'includeBuild("""../external-lib""")\n', 'pending'],
    ['settings.gradle.kts', 'val dir = "../external-lib"\nincludeBuild(dir)\n', 'reject'],
    ['settings.gradle.kts', 'includeBuild(file("../external-lib"))\n', 'reject'],
    ['settings.gradle', 'includeBuild("${rootDir}/../external-lib")\n', 'reject'],
    ['settings.gradle', 'includeBuild("../external-lib" + suffix)\n', 'reject'],
    ['settings.gradle', 'includeBuild("./lib"\n // continuation\n + suffix)\n', 'reject'],
    ['settings.gradle.kts', 'includeBuild("./missing-lib"\n // continuation\n + suffix)\n', 'reject'],
    ['settings.gradle', 'includeBuild("./missing-lib" + suffix)\n', 'reject'],
    ['settings.gradle', 'includeBuild("./lib" /* continuation */ + suffix)\n', 'reject'],
    ['settings.gradle', 'includeBuild("./lib" )\n', 'pending'],
    ['settings.gradle.kts', 'includeBuild("./lib")\n', 'running'],
    ['settings.gradle.kts', 'includeBuild("""./lib""")\n', 'pending'],
    ['settings.gradle', "includeBuild('./lib')\n", 'running'],
    ['settings.gradle', 'pluginManagement { includeBuild("./lib")\n}\n', 'pending'],
    ['settings.gradle', 'println("setup"); includeBuild("./lib")\n', 'pending'],
    ['settings.gradle', "includeBuild './lib'\n + suffix\n", 'reject'],
    ['settings.gradle', "includeBuild './lib'\n /* continuation */ + suffix\n", 'reject'],
    ['settings.gradle', 'includeBuild("./lib")\n{ dependencySubstitution { } }\n', 'pending'],
    ['settings.gradle', 'includeBuild("./lib") // literal\n // trailing closure\n{ dependencySubstitution { } }\n', 'pending'],
    ['settings.gradle', 'includeBuild("./lib") // closed literal\n', 'running'],
    ['settings.gradle', '// includeBuild(other)\nincludeBuild("./lib")\n', 'running'],
    ['settings.gradle', 'includeBuild("./lib") /* local */\n', 'pending'],
    ['settings.gradle', 'includeBuild("./lib" /* local */)\n', 'pending'],
    ['settings.gradle', 'includeBuild("./lib") /* local */ + suffix\n', 'reject'],
  ];
  let n = 0;
  for (const [name, body, expected] of cases) {
    const dir = releaseFolder(f, 'inc-' + n++);
    fs.rmSync(path.join(dir, 'settings.gradle')); fs.mkdirSync(path.join(dir, 'lib'), { recursive: true }); fs.writeFileSync(path.join(dir, 'lib', 'x.txt'), '');
    fs.writeFileSync(path.join(dir, name), body); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'settings');
    f.autoApprove.addTrust(f.scope, f.folder, { path: dir });
    if (expected === 'reject') {
      await assert.rejects(prepareIn(f, dir, { versionCode: 40 + n }), /build-folder-include-unresolved/, body);
      f.autoApprove.removeTrust(f.scope, { path: dir });
      continue;
    }
    const request = await prepareIn(f, dir, { versionCode: 40 + n }).catch((e) => { throw new Error(body + ' => ' + e.message); });
    assert.equal(request.state, expected, body);
    if (request.state === 'pending') denyRequest(f, request); else await waitDone(f, request.requestId);
    f.autoApprove.removeTrust(f.scope, { path: dir });
  }
});

test('F4: an observed expiry is persisted, so a clock set back (also after reopening the vault) cannot revive the generation', (t) => {
  const clock = makeClock();
  const v = vaultFixture(t);
  const auto = new AutoApprove({ vault: v.vault, now: clock });
  t.after(() => auto.close());
  const scope = 'owner\n/work/app', pkg = 'com.example.app';
  const { expiresAt } = auto.put(scope, pkg, '30m');
  clock.t = expiresAt - 1; assert.equal(auto.evaluate(scope, pkg).active, true);
  clock.t = expiresAt; assert.equal(auto.evaluate(scope, pkg).active, false);
  const { setAt } = v.vault.read(configScope(scope, pkg));
  assert.equal(v.vault.read(stateScope(scope)).invalidated[pkg], setAt, 'the observed expiry is in STATE');
  clock.t = expiresAt - 30 * 1000; assert.equal(auto.evaluate(scope, pkg).active, false);
  const reopened = new AutoApprove({ vault: v.make(), now: clock });
  t.after(() => reopened.close());
  assert.equal(reopened.evaluate(scope, pkg).active, false);
  assert.equal(reopened.decide(scope, pkg), null);
});

test('F5/F6: an unreadable slot never confirms a removal by path; retry by slot number works; an empty unconfirmed slot stays visible', (t) => {
  const v = vaultFixture(t, { fsFactory: true });
  const auto = new AutoApprove({ vault: v.vault });
  t.after(() => auto.close());
  const consent = path.join(v.root, 'c'); fs.mkdirSync(consent);
  const scope = 'owner\n' + consent;
  const dir = path.join(v.root, 'b'); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'gradlew'), ''); fs.writeFileSync(path.join(dir, 'settings.gradle'), '');
  auto.addTrust(scope, consent, { path: dir });
  const original = v.vault.read.bind(v.vault); let failing = true;
  v.vault.read = (key) => { if (failing && key === trustScope(scope, 0)) throw Object.assign(new Error('EIO'), { code: 'secret-store-unavailable' }); return original(key); };
  assert.throws(() => auto.removeTrust(scope, { path: dir }), (e) => e.code === 'trust-slot-unreadable' && e.status === 409);
  assert.ok(fs.existsSync(v.vault.file(trustScope(scope, 0))), 'the file is still there');
  assert.deepEqual(auto.listTrust(scope).repairSlots[0], { slot: 0, corrupt: true });
  failing = false;
  assert.equal(auto.trustEntries(scope).length, 1, 'trust returns once the error clears');
  // retry by number with a failing directory fsync: the file is gone but the slot stays visible and retryable
  v.faulty.state.failDirectorySync = true;
  assert.throws(() => auto.removeTrust(scope, { slot: 0 }), /write-unconfirmed/);
  assert.equal(auto.trustEntries(scope).length, 0);
  assert.deepEqual(auto.listTrust(scope).repairSlots, [{ slot: 0, empty: true, unconfirmed: true }]);
  v.faulty.state.failDirectorySync = false;
  assert.deepEqual(auto.removeTrust(scope, { slot: 0 }).repairSlots, []);
});

test('F8: timed to permanent stops the heartbeat; F11: the hour window is closed at now-1h; F12: list and counter match the real trust set', (t) => {
  const clock = makeClock();
  const v = vaultFixture(t, { fsFactory: true });
  const timers = [];
  const auto = new AutoApprove({ vault: v.vault, now: clock, setInterval: (fn, ms) => { const timer = { fn, ms, cleared: false, unref() {} }; timers.push(timer); return timer; }, clearInterval: (timer) => { timer.cleared = true; } });
  t.after(() => auto.close());
  const consent = path.join(v.root, 'c'); fs.mkdirSync(consent);
  const scope = 'owner\n' + consent, pkg = 'com.example.app';
  auto.put(scope, pkg, '4h'); assert.equal(timers.length, 1);
  auto.put(scope, pkg, 'permanent'); assert.equal(timers[0].cleared, true);
  // F11
  const times = [];
  for (let i = 0; i < 10; i++) times.push(auto.decide(scope, pkg));
  assert.equal(times.filter(Boolean).length, 10);
  clock.t += HOUR; // exactly the boundary: the first timestamp still counts
  assert.equal(auto.decide(scope, pkg), null);
  assert.equal(auto.status(scope, pkg).used, 10);
  clock.t += 1; assert.ok(auto.decide(scope, pkg));
  // F12
  const dir = path.join(v.root, 'b'); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'gradlew'), ''); fs.writeFileSync(path.join(dir, 'settings.gradle'), '');
  const real = fs.realpathSync(dir);
  v.vault.write(trustScope(scope, 0), { path: real, worktrees: false, addedAt: 1 });
  v.vault.write(trustScope(scope, 1), { path: real, worktrees: false, addedAt: 2 });
  const rows = auto.listTrust(scope).folders;
  assert.equal(rows.length, 1, 'GET deduplicates active trusted paths');
  assert.equal(auto.status(scope, pkg).trustedFolders, 1, 'duplicates count once');
  v.faulty.state.failDirectorySync = true;
  assert.throws(() => v.vault.write(trustScope(scope, 2), { path: path.join(v.root, 'x'), worktrees: false }), /write-unconfirmed/);
  assert.equal(auto.status(scope, pkg).trustedFolders, 0, 'unconfirmed data blocks the trust list');
  assert.equal(auto.listTrust(scope).repairSlots.find((row) => row.slot === 2).unconfirmed, true, 'but it stays listed for repair');
});

test('F10: two decisions racing for the last reservation (also across instances) grant exactly one', async (t) => {
  const v = vaultFixture(t);
  const a = new AutoApprove({ vault: v.vault }), b = new AutoApprove({ vault: v.make() });
  t.after(() => { a.close(); b.close(); });
  const scope = 'owner\n/work/app', pkg = 'com.example.app';
  a.put(scope, pkg, 'permanent');
  for (let i = 0; i < 9; i++) assert.ok(a.decide(scope, pkg));
  const results = await Promise.all([Promise.resolve().then(() => a.decide(scope, pkg)), Promise.resolve().then(() => b.decide(scope, pkg)), Promise.resolve().then(() => a.decide(scope, pkg))]);
  assert.equal(results.filter(Boolean).length, 1);
});

test('F10: two held catalog plans on separate registries compete for the last reservation; loser gets a card', async (t) => {
  const f = fixture(t), secondAuto = new AutoApprove({ vault: f.vault }); t.after(() => secondAuto.close());
  const second = createPlayRequests({ service: f.service, ownerIdentity: () => 'owner', notify: () => {}, autoApprove: secondAuto });
  let arrivals = 0, release;
  const gate = new Promise((resolve) => { release = resolve; });
  f.service.catalog = async () => { arrivals++; if (arrivals <= 2) await gate; return { tracks: [], bundles: [{ versionCode: 11 }] }; };
  f.autoApprove.put(f.scope, PACKAGE, 'permanent');
  for (let i = 0; i < 9; i++) assert.ok(f.autoApprove.decide(f.scope, PACKAGE));
  const a = f.requests.propose({ chatId: 'chat-a', folder: f.folder, action: 'prepare', args: proposal });
  const b = second.propose({ chatId: 'chat-b', folder: f.folder, action: 'prepare', args: proposal });
  while (arrivals < 2) await new Promise((resolve) => setTimeout(resolve, 1));
  release();
  const results = await Promise.all([a, b]);
  assert.deepEqual(results.map((result) => result.state).sort(), ['pending', 'running']);
  const pending = results.find((result) => result.state === 'pending');
  (pending.requestId === results[0].requestId ? f.requests : second).answer(pending.requestId, { chatId: pending.requestId === results[0].requestId ? 'chat-a' : 'chat-b', decision: 'deny', owner: 'owner' });
  await Promise.all(results.filter((result) => result.state === 'running').map((result) => (result.requestId === results[0].requestId ? f.requests : second).wait(result.requestId, result.requestId === results[0].requestId ? 'chat-a' : 'chat-b', 5000)));
});

test('F8: two AutoApprove instances both untrack timed entries after another instance makes the config permanent', (t) => {
  const clock = makeClock(), v = vaultFixture(t, { fsFactory: true }), timers = [];
  const makeAuto = () => new AutoApprove({ vault: v.make(), now: clock, setInterval: (fn, ms) => { const timer = { fn, ms, cleared: false, unref() {} }; timers.push(timer); return timer; }, clearInterval: (timer) => { timer.cleared = true; } });
  const routeAuto = makeAuto(), registryAuto = makeAuto(); t.after(() => { routeAuto.close(); registryAuto.close(); });
  const scope = 'owner\n/work/app', pkg = 'com.example.app';
  routeAuto.put(scope, pkg, '1h'); registryAuto.evaluate(scope, pkg);
  assert.equal(timers.length, 2);
  routeAuto.put(scope, pkg, 'permanent');
  registryAuto.tick();
  assert.equal(registryAuto.tracked.size, 0); assert.equal(timers[1].cleared, true);
});

test('F12/F22: an unconfirmed duplicate blocks the confirmed grants until recovery', (t) => {
  const v = vaultFixture(t), auto = new AutoApprove({ vault: v.vault }); t.after(() => auto.close());
  const scope = 'owner\n/work/app', dir = path.join(v.root, 'build'); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'gradlew'), ''); fs.writeFileSync(path.join(dir, 'settings.gradle'), '');
  const real = fs.realpathSync(dir);
  v.vault.write(trustScope(scope, 0), { path: real, worktrees: false, addedAt: 1 });
  v.vault.write(trustScope(scope, 1), { path: real, worktrees: false, addedAt: 2 });
  v.vault.markUnconfirmed(trustScope(scope, 0));
  const listed = auto.listTrust(scope);
  assert.deepEqual(listed.repairSlots.map((row) => row.slot), [0]);
  assert.deepEqual(listed.folders, []);
  assert.equal(auto.trustEntries(scope).length, 0);
  assert.equal(auto.covers(scope, '/work/app', real).ok, false);
  v.vault.write(trustScope(scope, 0), { path: real, worktrees: false, addedAt: 1 });
  assert.equal(auto.covers(scope, '/work/app', real).ok, true);
});

test('F16: revoking a path removes every confirmed duplicate, including a hidden worktrees grant', async (t) => {
  const f = fixture(t);
  const main = releaseFolder(f, 'duplicate-trust');
  const linked = path.join(path.dirname(f.folder), 'duplicate-linked');
  git(main, 'worktree', 'add', '-q', linked, '-b', 'duplicate-wt');
  const linkedReal = fs.realpathSync(linked);
  for (const bySlot of [false, true]) {
    f.vault.write(trustScope(f.scope, 0), { path: main, worktrees: false, addedAt: 1 });
    f.vault.write(trustScope(f.scope, 1), { path: main, worktrees: true, addedAt: 2 });
    assert.equal(f.autoApprove.listTrust(f.scope).folders.length, 1);
    assert.equal(f.autoApprove.listTrust(f.scope).folders[0].worktrees, false);
    assert.equal(f.autoApprove.covers(f.scope, f.folder, main).ok, true);
    assert.equal(f.autoApprove.covers(f.scope, f.folder, linkedReal).ok, false);
    const result = f.autoApprove.removeTrust(f.scope, bySlot ? { slot: 0 } : { path: main });
    assert.deepEqual(result, { folders: [], blockedFolders: [], repairSlots: [] });
    assert.deepEqual(f.autoApprove.trustEntries(f.scope), []);
    assert.equal(f.autoApprove.covers(f.scope, f.folder, main).ok, false);
    assert.equal(f.autoApprove.covers(f.scope, f.folder, linkedReal).ok, false);
    for (const slot of [0, 1]) assert.equal(fs.existsSync(f.vault.file(trustScope(f.scope, slot))), false);
  }
  f.autoApprove.put(f.scope, PACKAGE, 'permanent');
  const request = await prepareIn(f, linkedReal);
  assert.equal(request.state, 'pending', 'production caller has no remaining worktree trust');
  denyRequest(f, request);
});

test('F14: includeBuild relative paths resolve from the canonical build-folder realpath', async (t) => {
  const f = fixture(t); f.autoApprove.put(f.scope, PACKAGE, 'permanent');
  const real = releaseFolder(f, 'canonical/release'), aliasParent = path.join(path.dirname(f.folder), 'alias'); fs.mkdirSync(aliasParent, { recursive: true });
  const actualNeighbour = path.join(path.dirname(real), 'neighbor'), aliasNeighbour = path.join(aliasParent, 'neighbor');
  initRepo(actualNeighbour); initRepo(aliasNeighbour);
  for (const dir of [actualNeighbour, aliasNeighbour]) { fs.writeFileSync(path.join(dir, 'gradlew'), ''); fs.writeFileSync(path.join(dir, 'settings.gradle'), ''); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'gradle marker'); }
  fs.writeFileSync(path.join(real, 'settings.gradle'), 'includeBuild("../neighbor")\n'); git(real, 'add', 'settings.gradle'); git(real, 'commit', '-qm', 'include canonical neighbour');
  const alias = path.join(aliasParent, 'release'); fs.symlinkSync(real, alias);
  f.autoApprove.addTrust(f.scope, f.folder, { path: real }); f.autoApprove.addTrust(f.scope, f.folder, { path: actualNeighbour });
  const request = await prepareIn(f, alias, { versionCode: 62 });
  assert.equal(request.state, 'running'); await waitDone(f, request.requestId);
  assert.equal(f.built.at(-1), real);
});

test('F9: publish_draft result carries the known hash in play_wait and the prompt; the owner log has package, hash and folder, the agent view has no paths', async (t) => {
  const draft = { status: 'draft', versionCodes: ['12'], name: '1.2', releaseNotes: [] };
  const f = fixture(t, { draft, bundles: [{ versionCode: 12, sha256: 'ef'.repeat(32) }] });
  f.autoApprove.put(f.scope, PACKAGE, 'permanent');
  const request = await f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'publish_draft', args: { packageName: PACKAGE, track: 'internal' } });
  const done = await waitDone(f, request.requestId);
  assert.equal(done.result.hash, 'ef'.repeat(32));
  assert.match(buildPlayResultPrompt(done), new RegExp('ef'.repeat(32)));
  const owner = f.autoApprove.status(f.scope, PACKAGE, { forOwner: true }).log[0];
  assert.equal(owner.packageName, PACKAGE); assert.equal(owner.hash, 'ef'.repeat(32)); assert.equal(owner.folder, f.folder);
  const agent = JSON.stringify((await f.requests.status(f.folder, PACKAGE)).autoApprove);
  assert.equal(agent.includes(f.folder), false);
});

test('F9: publish_draft failure preserves the catalog SHA in wait, prompt, owner history, and result card', async (t) => {
  const hash = 'fa'.repeat(32), draft = { status: 'draft', versionCodes: ['12'], name: '1.2', releaseNotes: [] };
  const f = fixture(t, { draft, bundles: [{ versionCode: 12, sha256: hash }] });
  const events = []; f.requests.observe((event) => events.push(event));
  f.autoApprove.put(f.scope, PACKAGE, 'permanent');
  f.service.publishDraft = async () => { throw Object.assign(new Error('publish failed'), { code: 'play-publish-failed' }); };
  const request = await f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'publish_draft', args: { packageName: PACKAGE, track: 'internal' } });
  const done = await waitDone(f, request.requestId);
  assert.equal(done.state, 'failed'); assert.equal(done.result.hash, hash);
  assert.match(buildPlayResultPrompt(done), new RegExp(hash));
  assert.equal(f.autoApprove.status(f.scope, PACKAGE, { forOwner: true }).log[0].hash, hash);
  const resultCard = events.find((event) => event.type === 'settle' && event.id === request.requestId + ':result');
  assert.equal(resultCard.entry.hash, hash);
});

test('F10: slot 503 over HTTP leaves it unconfirmed and listed; link failure over HTTP stores nothing', async (t) => {
  const f = fixture(t, { vaultFs: (directory) => faultyFs(directory).impl });
  const faulty = f.vault.fs;
  const r = await routeFixture(t, f);
  const dir = releaseFolder(f, 'http-slot');
  const dirFds = new Set(); const open = faulty.openSync, close = faulty.closeSync, fsync = faulty.fsyncSync;
  faulty.openSync = (file, ...rest) => { const fd = open(file, ...rest); if (file === f.vault.directory) dirFds.add(fd); return fd; };
  faulty.closeSync = (fd) => { dirFds.delete(fd); return close(fd); };
  let breakSync = true;
  faulty.fsyncSync = (fd) => { if (breakSync && dirFds.has(fd)) throw new Error('EIO'); return fsync(fd); };
  const response = await r.call('PUT', '/build-folders', { path: dir });
  assert.equal(response.status, 503); assert.equal((await response.json()).error, 'secret-store-write-unconfirmed');
  const listed = (await (await r.call('GET', '/build-folders')).json()).repairSlots;
  assert.equal(listed[0].unconfirmed, true); assert.equal(listed[0].path, dir);
  breakSync = false;
  const retry = await (await r.call('DELETE', '/build-folders', { slot: listed[0].slot })).json();
  assert.deepEqual(retry.folders, []);
  const original = faulty.linkSync; faulty.linkSync = () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); };
  const noLink = await r.call('PUT', '/build-folders', { path: dir });
  assert.equal(noLink.status, 501); assert.equal((await noLink.json()).error, 'vault-link-unsupported');
  assert.deepEqual((await (await r.call('GET', '/build-folders')).json()).folders, []);
  faulty.linkSync = original;
});

test('F10: the integrity matrix stops an AUTO-approved prepare as well', async (t) => {
  for (const mutate of [
    (dir) => fs.writeFileSync(path.join(dir, 'gradlew'), 'changed under the same path'),
    (dir) => fs.writeFileSync(path.join(dir, 'gradle', 'wrapper', 'gradle-wrapper.jar'), 'swapped'),
    (dir) => fs.writeFileSync(path.join(dir, 'gradle', 'wrapper', 'gradle-wrapper.properties'), 'swapped'),
    (dir) => { fs.writeFileSync(path.join(dir, 'tracked.txt'), 'new\n'); git(dir, 'commit', '-qam', 'head'); },
    (dir) => fs.writeFileSync(path.join(dir, 'untracked.txt'), 'x'),
    (dir) => fs.appendFileSync(path.join(dir, 'tracked.txt'), 'dirty'),
    (dir) => { fs.rmSync(path.join(dir, 'gradlew')); fs.symlinkSync(path.join(dir, 'tracked.txt'), path.join(dir, 'gradlew')); },
  ]) {
    let open; const gate = new Promise((resolve) => { open = resolve; });
    const spawned = [];
    const f = fixture(t, { builder: async ({ bytes }, workspace, config, signing, options) => { await gate; options.verifyBeforeSpawn(); spawned.push(workspace); return { bytes, fingerprint: 'CERT' }; } });
    const dir = releaseFolder(f, 'matrix-auto');
    fs.writeFileSync(path.join(dir, '.gitignore'), 'gradle/\n'); git(dir, 'add', '.gitignore'); git(dir, 'commit', '-qm', 'ignore');
    fs.mkdirSync(path.join(dir, 'gradle', 'wrapper'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'gradle', 'wrapper', 'gradle-wrapper.jar'), 'jar'); fs.writeFileSync(path.join(dir, 'gradle', 'wrapper', 'gradle-wrapper.properties'), 'props');
    f.autoApprove.put(f.scope, PACKAGE, 'permanent'); f.autoApprove.addTrust(f.scope, f.folder, { path: dir });
    const request = await prepareIn(f, dir);
    assert.equal(request.state, 'running');
    await new Promise((resolve) => setTimeout(resolve, 50));
    mutate(dir);
    open();
    assert.equal((await waitDone(f, request.requestId)).error, 'build-folder-changed-since-approval');
    assert.deepEqual(spawned, []);
  }
});

test('F17: permissive literal includeBuild forms are still checked on ordinary cards; strictness only disables auto', async (t) => {
  const forms = [
    ["includeBuild '../shared-x'\n", 'settings.gradle'],
    ['includeBuild("../shared-x") { dependencySubstitution { } }\n', 'settings.gradle'],
    ['pluginManagement { includeBuild("../shared-x") }\n', 'settings.gradle'],
    ['includeBuild("""../shared-x""")\n', 'settings.gradle.kts'],
    ['includeBuild("../shared-x"); println("x")\n', 'settings.gradle'],
  ];
  let n = 0;
  for (const [body, name] of forms) {
    n++;
    const f = fixture(t);
    f.autoApprove.put(f.scope, PACKAGE, 'permanent');
    const shared = releaseFolder(f, 'shared-x');
    f.autoApprove.addTrust(f.scope, f.folder, { path: shared });
    fs.writeFileSync(path.join(f.folder, name), body); git(f.folder, 'add', '-A'); git(f.folder, 'commit', '-qm', 'include');
    // dirty included repository: rejected, never auto
    fs.writeFileSync(path.join(shared, 'dirty.txt'), 'x');
    await assert.rejects(f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal }), /build-folder-dirty/, body);
    fs.rmSync(path.join(shared, 'dirty.txt'));
    // Both repositories are trusted: the broader syntax itself requires a card, whose frozen HEAD is enforced.
    const request = await f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal });
    assert.equal(request.state, 'pending', body);
    assert.ok(f.requests.get(request.requestId).commits.some((row) => row.repository === '../shared-x'), body);
    fs.writeFileSync(path.join(shared, 'tracked.txt'), 'new head\n'); git(shared, 'commit', '-qam', 'moved');
    approve(f.requests, request.requestId);
    assert.equal((await waitDone(f, request.requestId)).error, 'build-folder-changed-since-approval', body);
    assert.deepEqual(f.built, []);
  }
  // A missing well-formed literal still reports its missing directory before a later unresolved call.
  const f = fixture(t);
  fs.writeFileSync(path.join(f.folder, 'settings.gradle'), 'includeBuild("./missing-lib")\nincludeBuild(other)\n'); git(f.folder, 'add', '-A'); git(f.folder, 'commit', '-qm', 'i');
  await assert.rejects(f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal }), /build-folder-include-missing/);
  assert.ok(n > 0);
});

test('R5-F1/F19: quoted edge paths are checked in full; unresolved expressions create no card', async (t) => {
  for (const [body, folderName] of [
    ['includeBuild("../lib\'aux")\n', "lib'aux"],
    ["includeBuild '../shared$lib'\n", 'shared$lib'],
  ]) {
    const f = fixture(t);
    f.autoApprove.put(f.scope, PACKAGE, 'permanent');
    const included = releaseFolder(f, folderName);
    f.autoApprove.addTrust(f.scope, f.folder, { path: included });
    fs.writeFileSync(path.join(f.folder, 'settings.gradle'), body);
    git(f.folder, 'add', '-A'); git(f.folder, 'commit', '-qm', 'include');
    fs.writeFileSync(path.join(included, 'dirty.txt'), 'x');
    await assert.rejects(f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal }), /build-folder-dirty/, body);
    fs.rmSync(path.join(included, 'dirty.txt'));
    const request = await f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal });
    assert.equal(request.state, 'pending', body);
    assert.ok(f.requests.get(request.requestId).commits.some((row) => row.repository === '../' + folderName), body);
    fs.writeFileSync(path.join(included, 'tracked.txt'), 'new head\n'); git(included, 'commit', '-qam', 'moved');
    approve(f.requests, request.requestId);
    assert.equal((await waitDone(f, request.requestId)).error, 'build-folder-changed-since-approval', body);
    assert.deepEqual(f.built, []);
  }
  for (const body of ['includeBuild("${rootDir}/../shared")\n', 'includeBuild("../shared" + suffix)\n']) {
    const f = fixture(t);
    f.autoApprove.put(f.scope, PACKAGE, 'permanent');
    fs.writeFileSync(path.join(f.folder, 'settings.gradle'), body);
    git(f.folder, 'add', '-A'); git(f.folder, 'commit', '-qm', 'include');
    await assert.rejects(f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal }), /build-folder-include-unresolved/, body);
    assert.deepEqual(f.built, []);
    assert.equal(f.autoApprove.status(f.scope, PACKAGE).used, 0, 'unresolved input never consumes an auto approval');
  }
});

test('R5-F19: unreadable wide duplicate aborts before removing the narrow slot', (t) => {
  const v = vaultFixture(t);
  const auto = new AutoApprove({ vault: v.vault });
  t.after(() => auto.close());
  const consent = path.join(v.root, 'c'); fs.mkdirSync(consent);
  const scope = 'owner\n' + consent;
  const dir = path.join(v.root, 'b'); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'gradlew'), ''); fs.writeFileSync(path.join(dir, 'settings.gradle'), '');
  const real = fs.realpathSync(dir);
  v.vault.write(trustScope(scope, 0), { path: real, worktrees: false, addedAt: 1 });
  v.vault.write(trustScope(scope, 1), { path: real, worktrees: true, addedAt: 2 });
  const read = v.vault.read.bind(v.vault);
  const remove = v.vault.remove.bind(v.vault);
  const reads = new Map(), removed = [];
  v.vault.remove = (key) => {
    if (!removed.length) {
      assert.equal(reads.size, 10, 'all slots were verified before the first removal');
      assert.ok([...reads.values()].every((count) => count === 1), 'validation and ordering use the same snapshot');
    }
    removed.push(key);
    return remove(key);
  };
  let failing = true;
  v.vault.read = (key) => { reads.set(key, (reads.get(key) || 0) + 1); if (failing && key === trustScope(scope, 1)) throw new Error('EIO'); return read(key); };
  assert.throws(() => auto.removeTrust(scope, { path: dir }), (e) => e.code === 'trust-slot-unreadable' && e.status === 409);
  assert.deepEqual(removed, [], 'ambiguous reads cause no mutation');
  assert.ok(fs.existsSync(v.vault.file(trustScope(scope, 0))));
  assert.ok(fs.existsSync(v.vault.file(trustScope(scope, 1))));
  failing = false;
  reads.clear();
  auto.removeTrust(scope, { path: dir });
  assert.deepEqual(removed, [trustScope(scope, 1), trustScope(scope, 0)], 'widest trust first');
  assert.deepEqual(auto.listTrust(scope).folders, []);
});

test('R5-F19: revoking an active slot uses one snapshot for the whole path', (t) => {
  const v = vaultFixture(t);
  const auto = new AutoApprove({ vault: v.vault });
  t.after(() => auto.close());
  const scope = 'owner\n/work/app', dir = path.join(v.root, 'build');
  v.vault.write(trustScope(scope, 0), { path: dir, worktrees: false, addedAt: 1 });
  v.vault.write(trustScope(scope, 1), { path: dir, worktrees: true, addedAt: 2 });
  const read = v.vault.read.bind(v.vault), remove = v.vault.remove.bind(v.vault);
  const reads = new Map(), removed = [];
  v.vault.read = (key) => {
    reads.set(key, (reads.get(key) || 0) + 1);
    if (!removed.length && reads.get(key) > 1) throw new Error('transient second read failure');
    return read(key);
  };
  v.vault.remove = (key) => {
    assert.equal(reads.size, 10);
    assert.ok([...reads.values()].every((count) => count === 1));
    removed.push(key);
    return remove(key);
  };
  auto.removeTrust(scope, { slot: 0 });
  assert.deepEqual(removed, [trustScope(scope, 1), trustScope(scope, 0)]);
  assert.deepEqual(auto.listTrust(scope), { folders: [], blockedFolders: [], repairSlots: [] });
});

test('F16/R5-F19: path DELETE reports read ambiguity as 409, fsync failure as 503 and confirms a recovered retry', async (t) => {
  const f = fixture(t);
  const dir = releaseFolder(f, 'revoke-duplicates');
  const r = await routeFixture(t, f);
  const scope = auth.getInstallationOwnerIdentity() + '\n' + f.folder;
  for (const [slot, worktrees] of [[0, false], [1, true]]) f.vault.write(trustScope(scope, slot), { path: dir, worktrees, addedAt: 1 });
  const read = f.vault.read.bind(f.vault);
  let failing = true;
  f.vault.read = (key) => { if (failing && key === trustScope(scope, 1)) throw new Error('EIO'); return read(key); };
  const refused = await r.call('DELETE', '/build-folders', { path: dir });
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).error, 'trust-slot-unreadable');
  assert.equal(read(trustScope(scope, 0)).worktrees, false);
  assert.equal(read(trustScope(scope, 1)).worktrees, true);
  failing = false;
  const sync = f.vault.syncDirectory.bind(f.vault);
  f.vault.syncDirectory = () => { throw new Error('EIO'); };
  const uncertain = await r.call('DELETE', '/build-folders', { path: dir });
  assert.equal(uncertain.status, 503);
  assert.equal((await uncertain.json()).error, 'secret-store-write-unconfirmed');
  assert.deepEqual(f.autoApprove.trustEntries(scope), []);
  f.vault.syncDirectory = sync;
  const confirmed = await r.call('DELETE', '/build-folders', { path: dir });
  assert.equal(confirmed.status, 200);
  assert.deepEqual(await confirmed.json(), { ok: true, folders: [], blockedFolders: [], repairSlots: [] });
});

test('F16: revoking a path never widens trust on a partial failure, in either slot order; retry by path completes', (t) => {
  for (const order of [[false, true], [true, false]]) {
    const v = vaultFixture(t, { fsFactory: true });
    const auto = new AutoApprove({ vault: v.vault });
    t.after(() => auto.close());
    const consent = path.join(v.root, 'c'); fs.mkdirSync(consent);
    const scope = 'owner\n' + consent;
    const dir = path.join(v.root, 'b'); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'gradlew'), ''); fs.writeFileSync(path.join(dir, 'settings.gradle'), '');
    const real = fs.realpathSync(dir);
    order.forEach((worktrees, slot) => v.vault.write(trustScope(scope, slot), { path: real, worktrees, addedAt: slot + 1 }));
    assert.equal(auto.trustEntries(scope)[0].worktrees, false, 'the narrow duplicate restricts');
    // fail the fsync of exactly the FIRST removal that is attempted
    let calls = 0; const sync = v.vault.syncDirectory.bind(v.vault);
    v.vault.syncDirectory = () => { calls++; if (calls === 1) throw new Error('EIO'); return sync(); };
    assert.throws(() => auto.removeTrust(scope, { path: dir }), /write-unconfirmed/);
    const entry = auto.trustEntries(scope)[0];
    assert.ok(!entry || entry.worktrees === false, 'never wider than before: ' + JSON.stringify(entry));
    v.vault.syncDirectory = sync;
    auto.removeTrust(scope, { path: dir });
    assert.deepEqual(auto.listTrust(scope).folders, []);
    assert.deepEqual(auto.listTrust(scope).repairSlots, []);
    assert.equal(auto.trustEntries(scope).length, 0);
  }
});

test('R5-F2: PUT updates the worktrees option in every duplicate slot', (t) => {
  const v = vaultFixture(t);
  const auto = new AutoApprove({ vault: v.vault });
  t.after(() => auto.close());
  const consent = path.join(v.root, 'c'); fs.mkdirSync(consent);
  const scope = 'owner\n' + consent;
  const dir = path.join(v.root, 'b'); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'gradlew'), ''); fs.writeFileSync(path.join(dir, 'settings.gradle'), '');
  const real = fs.realpathSync(dir);
  v.vault.write(trustScope(scope, 0), { path: real, worktrees: false, addedAt: 1 });
  v.vault.write(trustScope(scope, 1), { path: real, worktrees: true, addedAt: 2 });
  auto.addTrust(scope, consent, { path: dir, worktrees: true });
  assert.equal(v.vault.read(trustScope(scope, 0)).worktrees, true);
  assert.equal(v.vault.read(trustScope(scope, 1)).worktrees, true);
  auto.addTrust(scope, consent, { path: dir, worktrees: false });
  assert.equal(v.vault.read(trustScope(scope, 1)).worktrees, false);
  assert.equal(auto.trustEntries(scope)[0].worktrees, false);
});

test('R5C1-R6F1: comments preserve ordinary-card repository and HEAD checks without truncating strings', async (t) => {
  const forms = [
    '// includeBuild(other)\nincludeBuild("../shared-r6")\n',
    '/* includeBuild("../missing") */\nincludeBuild("../shared-r6")\n',
    'includeBuild("../shared-r6") /* local */\n',
    'includeBuild("../shared-r6") // note\n',
    'includeBuild("../shared-r6//")\n',
    'includeBuild("../shared-r6" /* local */)\n',
  ];
  for (const body of forms) {
    const f = fixture(t);
    const shared = releaseFolder(f, 'shared-r6');
    fs.writeFileSync(path.join(f.folder, 'settings.gradle.kts'), body);
    git(f.folder, 'add', '-A'); git(f.folder, 'commit', '-qm', 'commented includes');
    fs.writeFileSync(path.join(shared, 'dirty.txt'), 'dirty');
    await assert.rejects(f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal }), /build-folder-dirty/, body);
    fs.rmSync(path.join(shared, 'dirty.txt'));
    const request = await f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal });
    assert.equal(request.state, 'pending', body);
    assert.ok(f.requests.get(request.requestId).commits.some((row) => row.repository === '../shared-r6'), body);
    fs.writeFileSync(path.join(shared, 'tracked.txt'), 'changed HEAD\n'); git(shared, 'commit', '-qam', 'changed include');
    approve(f.requests, request.requestId);
    assert.equal((await waitDone(f, request.requestId)).error, 'build-folder-changed-since-approval', body);
    assert.deepEqual(f.built, []);
  }
  for (const body of [
    'val text = "includeBuild(other) // still a string"\nincludeBuild("../shared-r6")\n',
    'includeBuild("./a" /* x */ + suffix)\n',
    'includeBuild("./a" // x\n + suffix)\n',
    "includeBuild './a' /* x */ + suffix\n",
    "includeBuild './a'\n/* x */ + suffix\n",
  ]) {
    const f = fixture(t);
    f.autoApprove.put(f.scope, PACKAGE, 'permanent');
    fs.mkdirSync(path.join(f.folder, 'a')); fs.writeFileSync(path.join(f.folder, 'a', 'tracked.txt'), 'real prefix');
    fs.writeFileSync(path.join(f.folder, 'settings.gradle'), body);
    git(f.folder, 'add', '-A'); git(f.folder, 'commit', '-qm', 'ambiguous include');
    await assert.rejects(f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal }), /build-folder-include-unresolved/, body);
    assert.deepEqual(f.built, []);
    assert.equal(f.autoApprove.status(f.scope, PACKAGE).used, 0);
  }
});

test('R4A1-F16: slot-number DELETE through panel state refuses transient EIO without unlink and safely retries over HTTP', async (t) => {
  const f = fixture(t, { vaultFs: (directory) => faultyFs(directory).impl });
  const dir = releaseFolder(f, 'slot-eio');
  const r = await routeFixture(t, f);
  const scope = auth.getInstallationOwnerIdentity() + '\n' + f.folder;
  for (const [slot, worktrees] of [[0, false], [1, true]]) f.vault.write(trustScope(scope, slot), { path: dir, worktrees, addedAt: slot + 1 });
  const files = [0, 1].map((slot) => f.vault.file(trustScope(scope, slot)));
  const originals = files.map((file) => fs.readFileSync(file));
  const readFile = f.vault.fs.readFileSync, unlink = f.vault.fs.unlinkSync;
  let failing = true;
  const removed = [], responses = [], bodies = [];
  f.vault.fs.readFileSync = (file, ...args) => { if (failing && file === files[0]) throw Object.assign(new Error('EIO'), { code: 'EIO' }); return readFile(file, ...args); };
  f.vault.fs.unlinkSync = (file) => { removed.push(file); return unlink(file); };
  const state = new PlayState({ request: async (_url, options) => {
    const body = options.body ? JSON.parse(options.body) : undefined;
    bodies.push(body);
    const response = await r.call(options.method, '/build-folders', body);
    responses.push(response.status);
    return response;
  } });
  state.workspace = f.folder;
  await state.loadTrust();
  assert.deepEqual(state.trust.repairSlots, [{ slot: 0, corrupt: true }], 'the panel displays the unreadable addressed slot');
  await state.removeTrust({ slot: state.trust.repairSlots[0].slot });
  assert.equal(responses.at(-1), 409);
  assert.equal(state.trustError, 'trust-slot-unreadable');
  assert.deepEqual(removed, []);
  files.forEach((file, index) => assert.deepEqual(fs.readFileSync(file), originals[index], 'ciphertext is unchanged'));
  failing = false;
  await state.removeTrust({ slot: 0 });
  assert.equal(responses.at(-1), 200);
  assert.deepEqual(bodies.at(-1), { slot: 0 });
  assert.deepEqual(removed, [files[1], files[0]], 'the wider duplicate is revoked first');
  assert.deepEqual(state.trust, { ok: true, folders: [], blockedFolders: [], repairSlots: [] });
  assert.equal(state.trustError, '');
});

test('R4A1-F16: permanent content corruption is repairable only without potentially wider surviving trust', (t) => {
  const v = vaultFixture(t, { fsFactory: true });
  const auto = new AutoApprove({ vault: v.vault }); t.after(() => auto.close());
  const scope = 'owner\n/work/app', dir = path.join(v.root, 'build');
  const corrupt = v.vault.file(trustScope(scope, 0));
  fs.writeFileSync(corrupt, randomBytes(64), { mode: 0o600 });
  assert.throws(() => v.vault.read(trustScope(scope, 0)), (error) => error.code === 'secret-store-unavailable' && error.permanentCorruption === true);
  v.vault.write(trustScope(scope, 1), { path: dir, worktrees: true, addedAt: 1 });
  v.faulty.calls.length = 0;
  assert.throws(() => auto.removeTrust(scope, { slot: 0 }), (error) => error.code === 'trust-slot-unreadable' && error.status === 409);
  assert.equal(v.faulty.calls.includes('unlink'), false, 'unknown corrupt path must not expose a wider duplicate');
  assert.ok(fs.existsSync(corrupt));
  v.vault.write(trustScope(scope, 1), { path: dir, worktrees: false, addedAt: 1 });
  assert.deepEqual(auto.removeTrust(scope, { slot: 0 }).repairSlots, []);
  assert.equal(auto.trustEntries(scope)[0].worktrees, false);
});

test('R5A1-F21/R5A2-F21: raw includes hidden by ambiguous syntax refuse ordinary and automatic proposals', async (t) => {
  const hostile = [
    'def a = /"/\nincludeBuild("../evil")\ndef b = /"/\n',
    'val a = "${\'"\'}"\nincludeBuild("../evil")\nval b = "${\'"\'}"\n',
    'val label = """${includeBuild("../shared")}"""\n',
    '[ /* /* */ includeBuild("../evil") /* */ , */ 1 / ]\n',
  ];
  for (const name of ['settings.gradle', 'settings.gradle.kts']) {
    for (const body of hostile) {
      for (const automatic of [false, true]) {
        const f = fixture(t);
        const evil = releaseFolder(f, 'evil'), shared = releaseFolder(f, 'shared');
        if (automatic) f.autoApprove.put(f.scope, PACKAGE, 'permanent');
        fs.writeFileSync(path.join(f.folder, name), body); git(f.folder, 'add', '-A'); git(f.folder, 'commit', '-qm', 'ambiguous syntax');
        for (const dir of [evil, shared]) fs.writeFileSync(path.join(dir, 'dirty.txt'), 'dirty include');
        const propose = () => f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal });
        await assert.rejects(propose(), /build-folder-include-unresolved/, name + ': dirty: ' + body);
        for (const dir of [evil, shared]) { fs.rmSync(path.join(dir, 'dirty.txt')); fs.writeFileSync(path.join(dir, 'tracked.txt'), 'changed HEAD'); git(dir, 'commit', '-qam', 'changed include'); }
        await assert.rejects(propose(), /build-folder-include-unresolved/, name + ': changed HEAD: ' + body);
        assert.deepEqual(f.built, []); assert.equal(f.uploads(), 0);
        assert.equal(f.autoApprove.status(f.scope, PACKAGE).used, 0);
      }
    }
  }
});

test('R5A1-F21: only unambiguous comments may omit raw tokens; nesting is Kotlin-only', async (t) => {
  for (const [name, body, allowed] of [
    ['settings.gradle', '// includeBuild(other)\n', true],
    ['settings.gradle', '/* includeBuild(other) */\n', true],
    ['settings.gradle.kts', '/* /* includeBuild(other) */ */\n', true],
    ['settings.gradle', '/* /* includeBuild(other) */ */\n', false],
    ['settings.gradle', 'def text = "includeBuild(other)"\n', false],
    ['settings.gradle.kts', 'val text = """includeBuild(other)"""\n', false],
    ['settings.gradle.kts', 'val text = 1 // includeBuild(other)\n', false],
    ['settings.gradle', 'def regex = /"/\n// includeBuild("../evil")\n', false],
    ['settings.gradle.kts', 'val `includeBuild` = 1\n', false],
    ['settings.gradle', 'def text = $/ includeBuild("../evil") /$\n', false],
  ]) {
    const f = fixture(t);
    fs.writeFileSync(path.join(f.folder, name), body); git(f.folder, 'add', '-A'); git(f.folder, 'commit', '-qm', 'raw token comments');
    const propose = () => f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal });
    if (!allowed) await assert.rejects(propose(), /build-folder-include-unresolved/, body);
    else { const request = await propose(); assert.equal(request.state, 'pending', body); denyRequest(f, request); }
  }
});

test('R5A1-F22/R5A2-F22: unknown or unconfirmed restricting duplicates never grant worktree auto approval', async (t) => {
  const f = fixture(t);
  const main = releaseFolder(f, 'trust-read-main'), linked = path.join(path.dirname(f.folder), 'trust-read-linked');
  git(main, 'worktree', 'add', '-q', linked, '-b', 'trust-read-linked');
  f.autoApprove.put(f.scope, PACKAGE, 'permanent');
  f.vault.write(trustScope(f.scope, 0), { path: main, worktrees: false, addedAt: 1 });
  f.vault.write(trustScope(f.scope, 1), { path: main, worktrees: true, addedAt: 2 });
  const read = f.vault.read.bind(f.vault);
  let failing = true;
  f.vault.read = (key) => { if (failing && key === trustScope(f.scope, 0)) throw new Error('EIO'); return read(key); };
  assert.deepEqual(f.autoApprove.trustEntries(f.scope), []);
  assert.equal(f.autoApprove.covers(f.scope, f.folder, linked).ok, false);
  const card = await prepareIn(f, linked); assert.equal(card.state, 'pending'); denyRequest(f, card);
  assert.deepEqual(f.built, []);
  failing = false;
  assert.equal(f.autoApprove.covers(f.scope, f.folder, linked).ok, false, 'recovery restores the narrower option');
  f.vault.markUnconfirmed(trustScope(f.scope, 0));
  assert.equal(f.autoApprove.covers(f.scope, f.folder, linked).ok, false);
  assert.equal(f.autoApprove.covers(f.scope, f.folder, main).ok, false, 'unconfirmed data blocks even a known path');
  const uncertain = await prepareIn(f, linked); assert.equal(uncertain.state, 'pending'); denyRequest(f, uncertain);
  f.vault.write(trustScope(f.scope, 0), { path: main, worktrees: false, addedAt: 1 });
  const recovered = await prepareIn(f, main); assert.equal(recovered.state, 'running'); assert.equal((await waitDone(f, recovered.requestId)).state, 'done');
  f.autoApprove.addTrust(f.scope, f.folder, { path: main, worktrees: true });
  const worktree = await prepareIn(f, linked); assert.equal(worktree.state, 'running'); assert.equal((await waitDone(f, worktree.requestId)).state, 'done');
});

test('R5A2-F22: persistent EIO blocks both the run-start and before-spawn trust rechecks', async (t) => {
  for (const when of ['run-start', 'before-spawn']) {
    let failing = false, started = 0, spawned = 0;
    let narrowAndFail = () => {};
    const f = fixture(t, { builder: async ({ bytes }, _workspace, _config, _signing, options) => {
      started++; narrowAndFail(); options.verifyBeforeSpawn(); spawned++; return { bytes, fingerprint: 'CERT' };
    } });
    const main = releaseFolder(f, 'recheck-main'), linked = path.join(path.dirname(f.folder), 'recheck-linked');
    git(main, 'worktree', 'add', '-q', linked, '-b', 'recheck-linked');
    f.autoApprove.put(f.scope, PACKAGE, 'permanent');
    f.vault.write(trustScope(f.scope, 0), { path: main, worktrees: true, addedAt: 1 });
    f.vault.write(trustScope(f.scope, 1), { path: main, worktrees: true, addedAt: 2 });
    narrowAndFail = () => { f.vault.write(trustScope(f.scope, 0), { path: main, worktrees: false, addedAt: 1 }); failing = true; };
    const read = f.vault.read.bind(f.vault);
    f.vault.read = (key) => { if (failing && key === trustScope(f.scope, 0)) throw new Error('EIO'); return read(key); };
    f.requests.observe((event) => { if (when === 'run-start' && event.type === 'settle' && event.outcome === 'auto') narrowAndFail(); });
    const request = await prepareIn(f, linked); assert.equal(request.state, 'running');
    assert.equal((await waitDone(f, request.requestId)).error, 'build-folder-changed-since-approval', when);
    assert.equal(started, when === 'run-start' ? 0 : 1, when); assert.equal(spawned, 0); assert.equal(f.uploads(), 0);
    assert.equal(f.autoApprove.covers(f.scope, f.folder, linked).ok, false, 'the read error persists');
  }
});

test('R5A2-F23: owner HTTP recovery revokes a vanished wider path before repairing permanent corruption', async (t) => {
  const f = fixture(t), r = await routeFixture(t, f);
  const main = releaseFolder(f, 'vanished-trust'), other = releaseFolder(f, 'corrupt-trust');
  const added = await r.call('PUT', '/build-folders', { path: main, worktrees: true }); assert.equal(added.status, 200);
  const second = await r.call('PUT', '/build-folders', { path: other }); assert.equal(second.status, 200);
  const scope = auth.getInstallationOwnerIdentity() + '\n' + f.folder;
  fs.writeFileSync(f.vault.file(trustScope(scope, 1)), randomBytes(64), { mode: 0o600 });
  fs.rmSync(main, { recursive: true, force: true });
  assert.equal((await r.call('DELETE', '/build-folders', { slot: 1 })).status, 409);
  const narrow = await r.call('PUT', '/build-folders', { path: main, worktrees: false }); assert.equal(narrow.status, 400, 'the vanished path cannot be validated for PUT');
  assert.equal((await r.call('DELETE', '/build-folders', { path: main }, { 'content-type': 'application/json' })).status, 403);
  assert.equal((await r.call('DELETE', '/build-folders', { path: main }, { cookie: r.headers.cookie, 'content-type': 'application/json' })).status, 403);
  assert.equal((await r.call('DELETE', '/build-folders', { path: main }, { ...r.headers, 'X-Mcp': '1' })).status, 403);
  const browserToken = auth.createSession();
  const browserHeaders = { ...r.headers, cookie: 'cr_session=' + browserToken, [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(browserToken), [BROWSER_AGENT_PAGE_HEADER]: getBrowserAgentPageToken() };
  assert.equal((await r.call('DELETE', '/build-folders', { path: main }, browserHeaders)).status, 403);
  const revoked = await r.call('DELETE', '/build-folders', { path: main }); assert.equal(revoked.status, 200);
  assert.deepEqual(await revoked.json(), { ok: true, folders: [], blockedFolders: [], repairSlots: [{ slot: 1, corrupt: true }] });
  const repaired = await r.call('DELETE', '/build-folders', { slot: 1 }); assert.equal(repaired.status, 200);
  assert.deepEqual(await repaired.json(), { ok: true, folders: [], blockedFolders: [], repairSlots: [] });
  assert.equal((await r.call('GET', '/build-folders')).status, 200);
});

test('F21 round 8: extra quote delimiters refuse ordinary and automatic requests in both Gradle languages', async (t) => {
  const hostile = [];
  for (const quote of ['"', "'"]) {
    for (const count of [4, 5, 6]) {
      for (const atStart of [false, true]) {
        const opening = quote.repeat(atStart ? count : 3), closing = quote.repeat(atStart ? 3 : count);
        hostile.push('val a = ' + opening + 'x' + closing + ' + "/*"\nincludeBuild("../evil")\nval b = "*/" // "\n');
      }
    }
  }
  for (const name of ['settings.gradle', 'settings.gradle.kts']) {
    for (const automatic of [false, true]) {
      const f = fixture(t), evil = releaseFolder(f, 'evil');
      if (automatic) f.autoApprove.put(f.scope, PACKAGE, 'permanent');
      fs.writeFileSync(path.join(evil, 'dirty.txt'), 'dirty include');
      for (const body of hostile) {
        fs.writeFileSync(path.join(f.folder, name), body); git(f.folder, 'add', '-A'); git(f.folder, 'commit', '-qm', 'ambiguous quote delimiters');
        await assert.rejects(f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal }), /build-folder-include-unresolved/, name + ': ' + body);
      }
      assert.deepEqual(f.built, []); assert.equal(f.uploads(), 0);
      assert.equal(f.autoApprove.status(f.scope, PACKAGE).used, 0);
    }
  }
});

test('F21 round 8: only standalone block comments may omit raw tokens and every occurrence is accounted for', async (t) => {
  for (const name of ['settings.gradle', 'settings.gradle.kts']) {
    const f = fixture(t), evil = releaseFolder(f, 'evil');
    fs.writeFileSync(path.join(evil, 'dirty.txt'), 'dirty include');
    const refused = [
      'val a = "x" /* includeBuild("../evil") */\n',
      '/* includeBuild("../evil") */ val a = "x"\n',
      '/* first\n includeBuild("../evil")\n */ val a = "x"\n',
      'val a = "x" /* first\n includeBuild("../evil")\n */\n',
      '/* includeBuild("../evil") */ /* includeBuild("../evil") */\n',
      '/* includeBuild("../evil")',
      'val a = "unfinished\nincludeBuild("../evil")\n',
    ];
    for (const automatic of [false, true]) {
      if (automatic) f.autoApprove.put(f.scope, PACKAGE, 'permanent');
      for (const body of refused) {
        fs.writeFileSync(path.join(f.folder, name), body); git(f.folder, 'add', '-A'); git(f.folder, 'commit', '-qm', 'ambiguous comment boundaries');
        await assert.rejects(f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal }), /build-folder-include-unresolved/, name + ': ' + body);
      }
    }
    const body = '  /* first includeBuild(other)\n includeBuild("../missing")\n */\n// includeBuild(another)\nincludeBuild("../evil") /* local */\n';
    fs.writeFileSync(path.join(f.folder, name), body); git(f.folder, 'add', '-A'); git(f.folder, 'commit', '-qm', 'accounted comment and call tokens');
    await assert.rejects(f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal }), /build-folder-dirty/);
    fs.rmSync(path.join(evil, 'dirty.txt'));
    const request = await f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal });
    assert.equal(request.state, 'pending');
    assert.ok(f.requests.get(request.requestId).commits.some((row) => row.repository === '../evil'));
    fs.writeFileSync(path.join(evil, 'tracked.txt'), 'changed head'); git(evil, 'commit', '-qam', 'changed include');
    approve(f.requests, request.requestId);
    assert.equal((await waitDone(f, request.requestId)).error, 'build-folder-changed-since-approval');
    assert.deepEqual(f.built, []);
  }
});

test('R5C3-R8F1: permanent corruption blocks a wider duplicate until owner API revocation, repair and renewed trust', async (t) => {
  const f = fixture(t), r = await routeFixture(t, f);
  const owner = auth.getInstallationOwnerIdentity(), scope = owner + '\n' + f.folder;
  f.vault.write(scope, f.vault.read(f.scope));
  const requests = createPlayRequests({ service: f.service, ownerIdentity: () => owner, notify: () => {}, autoApprove: f.autoApprove });
  const main = releaseFolder(f, 'corrupt-restricting'), linked = path.join(path.dirname(f.folder), 'corrupt-restricting-linked');
  git(main, 'worktree', 'add', '-q', linked, '-b', 'corrupt-restricting-linked');
  f.vault.write(trustScope(scope, 0), { path: main, worktrees: false, addedAt: 1 });
  f.vault.write(trustScope(scope, 1), { path: main, worktrees: true, addedAt: 2 });
  assert.equal((await r.call('PUT', '', { packageName: PACKAGE, mode: 'permanent' })).status, 200);
  assert.equal(f.autoApprove.covers(scope, f.folder, linked).ok, false);
  fs.writeFileSync(f.vault.file(trustScope(scope, 0)), randomBytes(64), { mode: 0o600 });
  assert.equal(f.autoApprove.covers(scope, f.folder, linked).ok, false, 'corruption must not restore worktree trust');
  assert.deepEqual(f.autoApprove.trustEntries(scope), []);
  const listed = await (await r.call('GET', '/build-folders')).json();
  assert.deepEqual(listed, { ok: true, folders: [], blockedFolders: [{ slot: 1, path: main, worktrees: true, addedAt: 2 }], repairSlots: [{ slot: 0, corrupt: true }] });
  assert.equal(f.autoApprove.status(scope, PACKAGE).trustedFolders, 0);
  assert.equal(f.autoApprove.covers(scope, f.folder, main).ok, false, 'blocked paths never grant even direct folder trust');
  const propose = () => requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: { ...proposal, buildFolder: linked } });
  const card = await propose(); assert.equal(card.state, 'pending'); assert.deepEqual(f.built, []); assert.equal(f.uploads(), 0);
  requests.answer(card.requestId, { chatId: 'chat-1', decision: 'deny', owner });
  assert.equal((await r.call('DELETE', '/build-folders', { slot: 0 })).status, 409, 'repair cannot expose the wider duplicate');
  const revoked = await r.call('DELETE', '/build-folders', { path: listed.blockedFolders[0].path });
  assert.equal(revoked.status, 200);
  const remaining = await revoked.json();
  assert.deepEqual(remaining.blockedFolders, []);
  assert.deepEqual(f.autoApprove.trustEntries(scope), []);
  assert.equal(f.autoApprove.covers(scope, f.folder, linked).ok, false);
  const repaired = await r.call('DELETE', '/build-folders', { slot: remaining.repairSlots[0].slot }); assert.equal(repaired.status, 200);
  assert.deepEqual(await repaired.json(), { ok: true, folders: [], blockedFolders: [], repairSlots: [] });
  assert.equal(f.autoApprove.covers(scope, f.folder, linked).ok, false, 'repair must never renew revoked trust');
  assert.equal(f.autoApprove.covers(scope, f.folder, main).ok, false);
  assert.equal((await r.call('PUT', '/build-folders', { path: main, worktrees: true })).status, 200, 'the owner explicitly renews worktree trust');
  const automatic = await propose(); assert.equal(automatic.state, 'running');
  assert.equal((await requests.wait(automatic.requestId, 'chat-1', 5000)).state, 'done');
  assert.deepEqual(f.built, [fs.realpathSync(linked)]);
});

test('R5C3-R8F1: permanent corruption blocks both trust rechecks before Gradle starts', async (t) => {
  for (const when of ['run-start', 'before-spawn']) {
    let corrupt = () => {}, started = 0, spawned = 0;
    const f = fixture(t, { builder: async ({ bytes }, _workspace, _config, _signing, options) => {
      started++; corrupt(); options.verifyBeforeSpawn(); spawned++; return { bytes, fingerprint: 'CERT' };
    } });
    const main = releaseFolder(f, 'corrupt-recheck'), linked = path.join(path.dirname(f.folder), 'corrupt-recheck-linked');
    git(main, 'worktree', 'add', '-q', linked, '-b', 'corrupt-recheck-linked');
    f.autoApprove.put(f.scope, PACKAGE, 'permanent');
    f.vault.write(trustScope(f.scope, 0), { path: main, worktrees: true, addedAt: 1 });
    f.vault.write(trustScope(f.scope, 1), { path: main, worktrees: true, addedAt: 2 });
    corrupt = () => { fs.writeFileSync(f.vault.file(trustScope(f.scope, 0)), randomBytes(64), { mode: 0o600 }); };
    f.requests.observe((event) => { if (when === 'run-start' && event.type === 'settle' && event.outcome === 'auto') corrupt(); });
    const request = await prepareIn(f, linked); assert.equal(request.state, 'running');
    assert.equal((await waitDone(f, request.requestId)).error, 'build-folder-changed-since-approval');
    assert.equal(started, when === 'run-start' ? 0 : 1); assert.equal(spawned, 0); assert.equal(f.uploads(), 0);
    assert.equal(f.autoApprove.covers(f.scope, f.folder, linked).ok, false);
  }
});

test('FU1 round 9: backslashes outside strings refuse ordinary and automatic requests in both Gradle languages', async (t) => {
  const bodies = [
    String.raw`def hidden = \u0022\u0022\u0022` + '\nincludeBuild("./included")\n' + String.raw`\u0022\u0022\u0022`,
    String.raw`\includeBuild("./included")`,
  ];
  for (const name of ['settings.gradle', 'settings.gradle.kts']) {
    for (const automatic of [false, true]) {
      const f = fixture(t);
      fs.mkdirSync(path.join(f.folder, 'included'));
      if (automatic) f.autoApprove.put(f.scope, PACKAGE, 'permanent');
      for (const body of bodies) {
        fs.writeFileSync(path.join(f.folder, name), body);
        git(f.folder, 'add', '-A'); git(f.folder, 'commit', '-qm', 'escaped code');
        await assert.rejects(f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal }), /build-folder-include-unresolved/, `${name}, automatic=${automatic}: ${body}`);
      }
      assert.deepEqual(f.built, []); assert.equal(f.uploads(), 0);
      assert.equal(f.autoApprove.status(f.scope, PACKAGE).used, 0);
    }
  }
});

test('prepare5s waits five seconds, settles one card and leaves submission manual', async (t) => {
  const f = fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  f.autoApprove.put(f.scope, PACKAGE, 'prepare5s');
  const events = [];
  f.requests.observe(e => events.push(e.type + ':' + (e.outcome || '')));
  const input = { chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal };
  const { requestId } = await f.requests.propose(input);
  assert.ok(f.requests.get(requestId).autoAt);
  t.mock.timers.tick(4999);
  assert.ok(f.requests.get(requestId));
  t.mock.timers.tick(1);
  assert.equal(f.requests.get(requestId), null);
  assert.equal((await waitDone(f, requestId)).state, 'done');
  assert.equal(events.filter(e => e === 'create:').length, 2);
  assert.ok(events.includes('settle:auto'));
  const submit = await f.requests.propose({ chatId: 'chat-1', folder: f.folder, action: 'submit' });
  assert.equal(submit.state, 'pending');
  assert.equal(f.requests.get(submit.requestId).autoAt, undefined);
  assert.equal(f.commits(), 0);
});

test('prepare5s honours denial and revocation without consuming quota', async (t) => {
  const f = fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  f.autoApprove.put(f.scope, PACKAGE, 'prepare5s');
  const input = { chatId: 'chat-1', folder: f.folder, action: 'prepare', args: proposal };
  const first = await f.requests.propose(input);
  f.requests.answer(first.requestId, { chatId: 'chat-1', owner: 'owner', decision: 'deny' });
  t.mock.timers.tick(5000);
  const second = await f.requests.propose(input);
  f.autoApprove.clear(f.scope, PACKAGE);
  t.mock.timers.tick(5000);
  assert.ok(f.requests.get(second.requestId));
  assert.equal(f.autoApprove.status(f.scope, PACKAGE).used, 0);
  assert.equal(f.built.length, 0);
});
