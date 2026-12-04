import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { request } from 'node:http';
import express from 'express';
import { registerUploadsRoutes } from '../lib/routes/uploads-routes.js';
import { FILE_UPLOAD_MAX_BYTES } from '../lib/routes/uploads-file-routes.js';
import { requireAuth, setPassword, createSession, getCsrfTokenForSessionToken } from '../lib/auth.js';
import { getUploadsStats, sweepUploads } from '../lib/uploads-retention.js';

const root = await mkdtemp(path.join(tmpdir(), 'cretli-generic-upload-'));
setPassword('generic-upload-test-password');
const session = createSession();
const headers = { cookie: `cr_session=${session}`, 'x-cretli-csrf': getCsrfTokenForSessionToken(session), 'Content-Type': 'application/octet-stream' };
const app = express();
app.use(express.json());
app.use(requireAuth);
registerUploadsRoutes(app, { uploadsDir: root });
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const upload = (name, body, override = {}) => fetch(`${base}/api/upload-file`, {
  method: 'POST', headers: { ...headers, 'x-cretli-file-name': encodeURIComponent(name), ...override }, body,
});

test.after(async () => { await new Promise((resolve) => server.close(resolve)); await rm(root, { recursive: true, force: true }); });

test('PDF, TXT, archives and active HTML store exact bytes under generated paths and download safely', async () => {
  for (const [name, body] of [['guide.pdf', '%PDF-1.7 sample'], ['notes.txt', 'Hello'], ['archive.zip', 'PKsample'], ['page.html', '<script>alert(1)</script>'], ['report @ v1.txt', 'sample']]) {
    const response = await upload(name, body);
    assert.equal(response.status, 200);
    const saved = await response.json();
    assert.match(saved.filename, /^[a-f0-9-]{36}\.file\.[a-z0-9]{1,12}$/);
    assert.equal(path.dirname(saved.path), root);
    assert.equal(await readFile(saved.path, 'utf8'), body);
    assert.equal(saved.name.includes('@'), false);
    const download = await fetch(`${base}/api/uploads/${saved.filename}`, { headers: { cookie: headers.cookie } });
    assert.equal(await download.text(), body);
    assert.equal(download.headers.get('content-type'), 'application/octet-stream');
    assert.equal(download.headers.get('x-content-type-options'), 'nosniff');
    assert.match(download.headers.get('content-disposition'), /^attachment;/);
  }
  const stats = getUploadsStats(root);
  assert.equal(stats.files, 5); assert.equal(stats.videos, 0);
});

test('rejects unsafe names, encoded traversal, empty files and inappropriate body type', async () => {
  const before = await readdir(root);
  for (const name of ['../secret.txt', '..\\secret.txt', '/etc/passwd', 'bad\0.txt', '.', '..', 'a'.repeat(181)]) {
    assert.equal((await upload(name, 'sample')).status, 400, name);
  }
  assert.equal((await upload('safe.txt', 'sample', { 'x-cretli-file-name': '%ZZ' })).status, 400);
  assert.equal((await upload('safe.txt', 'sample', { 'x-cretli-file-name': '%2e%2e%2fsecret' })).status, 400);
  assert.equal((await upload('empty.txt', '')).status, 400);
  assert.equal((await upload('safe.txt', '{}', { 'content-type': 'application/json' })).status, 415);
  await new Promise(setImmediate);
  assert.deepEqual(await readdir(root), before);
});

test('real session and CSRF middleware reject missing session, missing CSRF and invalid bearer', async () => {
  for (const [override, status] of [[{ cookie: '' }, 401], [{ 'x-cretli-csrf': '' }, 403], [{ authorization: 'Bearer invalid' }, 401]]) {
    assert.equal((await upload('safe.txt', 'sample', override)).status, status);
  }
  const filename = (await readdir(root))[0];
  assert.equal((await fetch(`${base}/api/uploads/${filename}`)).status, 401);
});

test('declared and chunked oversized uploads are rejected and partial files removed', async () => {
  assert.equal((await upload('big.bin', Buffer.alloc(FILE_UPLOAD_MAX_BYTES + 1))).status, 413);
  const before = await readdir(root);
  const status = await new Promise((resolve, reject) => {
    const req = request(`${base}/api/upload-file`, { method: 'POST', headers: { ...headers, 'x-cretli-file-name': 'chunked.bin' } }, (res) => {
      res.resume(); res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    for (let i = 0; i < 17; i++) req.write(Buffer.alloc(1024 * 1024));
    req.end();
  });
  assert.equal(status, 413);
  for (let i = 0; i < 50 && (await readdir(root)).length !== before.length; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(await readdir(root), before);
});

test('generic files participate in retention without counting as videos', async () => {
  const old = new Date(Date.now() - 40 * 86400000);
  for (const name of await readdir(root)) await utimes(path.join(root, name), old, old);
  assert.equal(sweepUploads({ uploadsDir: root, days: 30 }).deleted, 5);
  assert.equal(getUploadsStats(root).files, 0);
});


test('generic upload errors follow the requested interface language', async () => {
  const response = await upload('../secret.txt', 'sample', { 'Accept-Language': 'pl' });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, 'Nieprawidłowa nazwa pliku');
});

test('?inline=1 serves verified PDF and audio inline while keeping HTML and spoofed PDF as attachments', async () => {
  const validPdf = await (await upload('statement.pdf', '%PDF-1.7\n1 0 obj\n')).json();
  const fakePdf = await (await upload('fake.pdf', '<html><script>alert(1)</script></html>')).json();
  const activeHtml = await (await upload('page.html', '<script>alert(1)</script>')).json();
  const audio = await (await upload('clip.mp3', 'ID3sample')).json();

  const pdfInline = await fetch(`${base}/api/uploads/${validPdf.filename}?inline=1`, { headers: { cookie: headers.cookie } });
  assert.equal(pdfInline.status, 200);
  assert.equal(pdfInline.headers.get('content-type'), 'application/pdf');
  assert.match(pdfInline.headers.get('content-disposition'), /^inline;/);
  assert.equal(pdfInline.headers.get('x-content-type-options'), 'nosniff');
  assert.match(pdfInline.headers.get('content-security-policy'), /frame-ancestors 'self'/);

  const fakeInline = await fetch(`${base}/api/uploads/${fakePdf.filename}?inline=1`, { headers: { cookie: headers.cookie } });
  assert.equal(fakeInline.headers.get('content-type'), 'application/octet-stream');
  assert.match(fakeInline.headers.get('content-disposition'), /^attachment;/);

  const htmlInline = await fetch(`${base}/api/uploads/${activeHtml.filename}?inline=1`, { headers: { cookie: headers.cookie } });
  assert.equal(htmlInline.headers.get('content-type'), 'application/octet-stream');
  assert.match(htmlInline.headers.get('content-disposition'), /^attachment;/);

  const audioInline = await fetch(`${base}/api/uploads/${audio.filename}?inline=1`, { headers: { cookie: headers.cookie } });
  assert.equal(audioInline.headers.get('content-type'), 'audio/mpeg');
  assert.match(audioInline.headers.get('content-disposition'), /^inline;/);
  assert.match(audioInline.headers.get('content-security-policy'), /sandbox/);
});
