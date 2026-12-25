import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { PlayVault } from '../lib/android/play/vault.js';
import { PlayService } from '../lib/android/play/service.js';
import { createPlayRequests } from '../lib/android/play/requests.js';
import { AutoApprove } from '../lib/android/play/auto-approve.js';
import { createPlayMcpTools } from '../lib/mcp/builtin/play-tools.js';
import { consentWidgetPresentation } from '../lib/chat-widgets/types/consent.js';

const PACKAGE = 'com.example.myapp';
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** A PNG header is all the validation reads; the trailing byte keeps files distinct. */
function png(width, height, tag = 0) {
  const bytes = Buffer.alloc(25);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  bytes.writeUInt32BE(width, 16); bytes.writeUInt32BE(height, 20); bytes[24] = tag;
  return bytes;
}

function fixture(t, { commitError = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'play-listing-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const folder = path.join(root, 'app');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, '1.png'), png(1080, 1920, 1));
  fs.writeFileSync(path.join(folder, '2.png'), png(1080, 1920, 2));
  fs.writeFileSync(path.join(folder, 'feature.png'), png(1024, 500));
  const listing = { language: 'en-US', title: 'App', shortDescription: 'Short', fullDescription: 'Full' };
  const calls = [];
  const ok = (value) => new Response(JSON.stringify(value), { status: 200 });
  const fetcher = async (url, options) => {
    calls.push({ url, method: options.method, body: options.body, type: options.headers['Content-Type'] });
    if (url.includes('uploadType')) return ok({ image: { sha256: sha256(options.body) } });
    if (url.includes(':commit') && commitError) return new Response(JSON.stringify({ error: { status: 'FAILED_PRECONDITION' } }), { status: 400 });
    if (url.endsWith('/edits')) return ok({ id: 'edit-1' });
    if (url.endsWith('/listings') && options.method === 'GET') return ok({ listings: [listing] });
    if (url.endsWith('/phoneScreenshots') && options.method === 'GET') return ok({ images: [{ sha256: 'old-1' }, { sha256: 'old-2' }, { sha256: 'old-3' }] });
    return ok({});
  };
  fs.mkdirSync(path.join(root, 'secrets'), { mode: 0o700 });
  const keyFile = path.join(root, 'master.key');
  fs.writeFileSync(keyFile, randomBytes(32), { mode: 0o600 });
  const vault = new PlayVault({ directory: path.join(root, 'secrets'), keyFile });
  vault.write('owner\n' + folder, {});
  const service = new PlayService({ vault, fetcher, oauth: { token: async () => 'token' } });
  service.status = () => ({ configured: true, connected: true, release: null });
  const autoApprove = new AutoApprove({ vault });
  t.after(() => autoApprove.close());
  const requests = createPlayRequests({ service, ownerIdentity: () => 'owner', notify: () => {}, autoApprove });
  const tool = (name) => createPlayMcpTools({ requests }).find((item) => item.name === name);
  const session = { workspaceFolder: folder, chatId: 'chat-1' };
  const propose = (args) => tool('play_request').handler({ action: 'listing', package_name: PACKAGE, language: 'en-US', ...args }, { session });
  const writes = () => calls.filter((call) => call.method !== 'GET' && !/\/edits(\/edit-1)?$/.test(call.url));
  return { root, folder, calls, listing, requests, tool, session, propose, writes };
}

const approve = async (requests, requestId) => {
  requests.answer(requestId, { chatId: 'chat-1', decision: 'approve', owner: 'owner' });
  return requests.wait(requestId, 'chat-1', 5000);
};

test('a listing change is shown on the card and reaches Play only after approval', async (t) => {
  const f = fixture(t);
  const proposed = await f.propose({ short_description: 'New short', images: { phoneScreenshots: ['2.png', '1.png'], featureGraphic: ['feature.png'] } });
  assert.equal(proposed.structuredContent.state, 'pending');
  assert.equal(f.writes().length, 0);
  const card = consentWidgetPresentation('play_release', f.requests.get(proposed.structuredContent.requestId));
  assert.deepEqual(card.texts, [{ field: 'shortDescription', text: 'New short' }]);
  assert.deepEqual(card.images.map((group) => [group.type, group.replaces, group.files.map((file) => file.name)]), [['phoneScreenshots', 3, ['2.png', '1.png']], ['featureGraphic', 0, ['feature.png']]]);

  const result = await approve(f.requests, proposed.structuredContent.requestId);
  assert.equal(result.state, 'done');
  assert.deepEqual(result.result.images, { phoneScreenshots: 2, featureGraphic: 1 });
  const steps = f.writes().map((call) => `${call.method} ${call.url.split('/edits/edit-1')[1]}`);
  assert.deepEqual(steps, [
    'PATCH /listings/en-US',
    'DELETE /listings/en-US/phoneScreenshots',
    'POST /listings/en-US/phoneScreenshots?uploadType=media',
    'POST /listings/en-US/phoneScreenshots?uploadType=media',
    'DELETE /listings/en-US/featureGraphic',
    'POST /listings/en-US/featureGraphic?uploadType=media',
    'POST :validate',
    'POST :commit?changesInReviewBehavior=ERROR_IF_IN_REVIEW',
  ]);
  const uploads = f.writes().filter((call) => call.url.includes('uploadType'));
  assert.equal(uploads[0].type, 'image/png');
  assert.equal(uploads[0].body[24], 2);
});

test('a file or listing changed after the card stops before anything is written', async (t) => {
  const f = fixture(t);
  const first = await f.propose({ images: { phoneScreenshots: ['1.png', '2.png'] } });
  fs.writeFileSync(path.join(f.folder, '1.png'), png(1080, 1920, 9));
  assert.equal((await approve(f.requests, first.structuredContent.requestId)).error, 'listing-file-changed-since-approval');
  const second = await f.propose({ title: 'Other' });
  f.listing.fullDescription = 'Edited in Console';
  assert.equal((await approve(f.requests, second.structuredContent.requestId)).error, 'listing-changed-since-approval');
  assert.equal(f.writes().length, 0);
});

test('changes already in review are reported and never cancelled', async (t) => {
  const f = fixture(t, { commitError: true });
  const proposed = await f.propose({ title: 'Other' });
  assert.equal((await approve(f.requests, proposed.structuredContent.requestId)).error, 'changes-already-in-review');
});

test('a proposal Play would refuse never raises a card', async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, 'outside.png'), png(1080, 1920));
  fs.symlinkSync(path.join(f.root, 'outside.png'), path.join(f.folder, 'link.png'));
  const error = async (args) => (await f.propose(args)).structuredContent.error;
  assert.equal(await error({ images: { phoneScreenshots: ['1.png', 'link.png'] } }), 'folder-outside-workspace');
  assert.equal(await error({ images: { phoneScreenshots: ['1.png'] } }), 'listing-image-count');
  assert.equal(await error({ images: { featureGraphic: ['1.png'] } }), 'listing-image-wrong-size');
  assert.equal(await error({ short_description: 'x'.repeat(81) }), 'listing-text-invalid');
  assert.equal(await error({ language: 'de-DE', title: 'Nur Name' }), 'listing-new-language-needs-all-texts');
  assert.equal(await error({}), 'listing-nothing-to-change');
});

test('play_listing reads the listing and leaves no edit behind', async (t) => {
  const f = fixture(t);
  const value = (await f.tool('play_listing').handler({ package_name: PACKAGE, language: 'en-US' }, { session: f.session })).structuredContent;
  assert.equal(value.listings[0].shortDescription, 'Short');
  assert.deepEqual(value.images.phoneScreenshots, ['old-1', 'old-2', 'old-3']);
  assert.equal(f.calls.at(-1).method, 'DELETE');
  assert.match(f.calls.at(-1).url, /\/edits\/edit-1$/);
});
