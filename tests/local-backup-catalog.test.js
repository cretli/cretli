import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import express from 'express';
import { makeTempDir } from './helpers/temp-dir.js';
import { listLocalBackups, readLocalBackupPage, resolveLocalBackupFile, LOCAL_BACKUP_PAGE_SIZE } from '../lib/backup/local-backup-catalog.js';
import { registerLocalBackupRoutes } from '../lib/routes/local-backup-routes.js';
import { AUTH_COOKIE_NAME, createSession } from '../lib/auth.js';

const ID = '2026-01-02T03-04-05-000Z';
const row = (name, text = '{}') => ({ path: name, size: Buffer.byteLength(text), sha256: crypto.createHash('sha256').update(text).digest('hex'), records: 0 });
async function fixture(entries = [row('chats.json')], errors = []) {
  const dataDir = makeTempDir('cretli-backup-catalog-');
  const root = path.join(dataDir, 'backups/auto', ID);
  await fs.mkdir(root, { recursive: true });
  const manifest = { format: 'cretli-auto-backup/1', createdAt: '2026-01-02T03:04:05Z', entries, errors };
  await fs.writeFile(path.join(root, 'manifest.json'), JSON.stringify(manifest));
  for (const entry of entries) {
    await fs.mkdir(path.dirname(path.join(root, entry.path)), { recursive: true });
    await fs.writeFile(path.join(root, entry.path), '{}');
  }
  return { dataDir, root, manifest };
}

test('lists only completed snapshots and accounts for pruned SQLite copies', async () => {
  const { dataDir, root } = await fixture([row('chats.json'), row('recovery.sqlite')], [{ path: 'another.sqlite', message: 'copy failed' }]);
  await fs.unlink(path.join(root, 'recovery.sqlite'));
  await fs.mkdir(path.join(dataDir, 'backups/auto/.2026-01-02.tmp'));
  const catalog = await listLocalBackups(dataDir);
  assert.equal(catalog.snapshots.length, 1);
  assert.equal(catalog.unfinishedCount, 1);
  assert.equal(catalog.snapshots[0].fileCount, 1);
  assert.equal(catalog.snapshots[0].sqliteCount, 0);
  assert.equal(catalog.snapshots[0].prunedSqliteCount, 1);
  assert.equal(catalog.snapshots[0].warningCount, 1);
  const page = await readLocalBackupPage(dataDir, ID);
  assert.equal(page.files.find((file) => file.path === 'recovery.sqlite').available, false);
  await assert.rejects(resolveLocalBackupFile(dataDir, ID, 'recovery.sqlite'), { code: 'FILE_NOT_FOUND' });
});

test('file pages are bounded, prioritize the chat list and have no gaps', async () => {
  const entries = Array.from({ length: 103 }, (_, i) => row(`todos/${String(i).padStart(3, '0')}.json`));
  entries.push(row('chats.json'));
  const { dataDir } = await fixture(entries);
  const found = [];
  let offset = 0;
  do {
    const page = await readLocalBackupPage(dataDir, ID, offset);
    assert.ok(page.files.length <= LOCAL_BACKUP_PAGE_SIZE);
    if (offset === 0) assert.equal(page.files[0].path, 'chats.json');
    found.push(...page.files.map((entry) => entry.path));
    offset = page.nextOffset;
  } while (offset !== null);
  assert.equal(new Set(found).size, entries.length);
  assert.equal(found.length, entries.length);
  await assert.rejects(readLocalBackupPage(dataDir, ID, -1), { code: 'INVALID_OFFSET' });
});

test('rejects traversal, symlinks and unlisted files; corrupt snapshots stay isolated', async () => {
  const { dataDir, root, manifest } = await fixture();
  await assert.rejects(readLocalBackupPage(dataDir, '../elsewhere'), { code: 'INVALID_BACKUP' });
  await assert.rejects(resolveLocalBackupFile(dataDir, ID, '../../config.json'), { code: 'FILE_NOT_FOUND' });
  await fs.unlink(path.join(root, 'chats.json'));
  const outside = path.join(dataDir, 'private.json');
  await fs.writeFile(outside, 'private');
  await fs.symlink(outside, path.join(root, 'chats.json'));
  await assert.rejects(resolveLocalBackupFile(dataDir, ID, 'chats.json'), { code: 'UNSAFE_BACKUP' });
  await fs.writeFile(path.join(root, 'manifest.json'), JSON.stringify({ ...manifest, entries: [row('../private.json')] }));
  await assert.rejects(readLocalBackupPage(dataDir, ID), { code: 'UNSAFE_BACKUP' });
  assert.equal((await listLocalBackups(dataDir)).invalidCount, 1);
  const missing = await listLocalBackups(makeTempDir('cretli-backup-empty-'));
  assert.deepEqual(missing.snapshots, []);
});

test('HTTP routes allow only human sessions and serialize backup requests', async (t) => {
  const { dataDir } = await fixture();
  const app = express();
  let running = false, runs = 0;
  app.use((req, _res, next) => {
    if (req.headers['x-test-widget']) req.widgetAccess = {};
    if (req.headers['x-test-mcp']) req.mcpIntegration = {};
    next();
  });
  registerLocalBackupRoutes(app, {
    dataDir, status: () => ({ available: true, running, lastError: null }),
    run: () => { runs += 1; running = true; return true; },
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/local-backups`;
  const human = { Cookie: `${AUTH_COOKIE_NAME}=${createSession()}` };
  for (const headers of [
    {}, { Cookie: `${AUTH_COOKIE_NAME}=${createSession({ agentSession: true })}` },
    { Cookie: `${AUTH_COOKIE_NAME}=${createSession({ browserPreview: true })}` },
    { ...human, 'x-test-widget': '1' }, { ...human, 'x-test-mcp': '1' },
  ]) {
    for (const suffix of ['', `/${ID}`, `/${ID}/file?path=chats.json`]) {
      assert.equal((await fetch(base + suffix, { headers })).status, 403);
    }
    assert.equal((await fetch(base + '/run', { method: 'POST', headers })).status, 403);
  }
  const catalog = await fetch(base, { headers: human });
  assert.equal(catalog.status, 200);
  assert.equal(catalog.headers.get('Cache-Control'), 'no-store');
  assert.equal((await catalog.json()).snapshots.length, 1);
  const file = await fetch(`${base}/${ID}/file?path=chats.json`, { headers: human });
  assert.equal(file.status, 200);
  assert.equal(await file.text(), '{}');
  assert.match(file.headers.get('Content-Disposition'), /attachment/);
  assert.equal((await fetch(`${base}/${ID}/file?path=config.json`, { headers: human })).status, 404);
  assert.equal((await fetch(base + '/run', { method: 'POST', headers: human })).status, 202);
  assert.equal((await fetch(base + '/run', { method: 'POST', headers: human })).status, 409);
  assert.equal(runs, 1);
});

test('list summaries are isolated and revalidated after replacement or symlink changes', async () => {
  const { dataDir, root, manifest } = await fixture();
  const file = path.join(root, 'manifest.json');
  const first = await listLocalBackups(dataDir);
  first.snapshots[0].totalBytes = 99;
  assert.equal((await listLocalBackups(dataDir)).snapshots[0].totalBytes, 2);
  manifest.entries[0].size = 7;
  await fs.writeFile(file + '.new', JSON.stringify(manifest));
  await fs.rename(file + '.new', file);
  assert.equal((await listLocalBackups(dataDir)).snapshots[0].totalBytes, 7);
  await fs.rename(file, file + '.old');
  await fs.symlink(file + '.old', file);
  assert.equal((await listLocalBackups(dataDir)).invalidCount, 1);
});

test('listing checks SQLite retention even when the manifest is unchanged', async () => {
  const { dataDir, root } = await fixture([row('recovery.sqlite')]);
  assert.equal((await listLocalBackups(dataDir)).snapshots[0].sqliteCount, 1);
  await fs.unlink(path.join(root, 'recovery.sqlite'));
  const [snapshot] = (await listLocalBackups(dataDir)).snapshots;
  assert.equal(snapshot.sqliteCount, 0);
  assert.equal(snapshot.prunedSqliteCount, 1);
});
