import '../tests/helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { publishServerAuditFindings } from '../lib/notifications/server-audit-producer.ts';
import { publishNotification, readNotificationStoreSync } from '../lib/notifications/notification-store.ts';
import { createFindingsStore } from '../lib/servers/findings-store.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('persisted notifications follow opened, duplicate, resolved, and reopened finding episodes', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-audit-notifications-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const findings = createFindingsStore({ dataDir });
  const notificationPath = path.join(dataDir, 'notification-center.json');
  let now = Date.parse('2026-11-01T00:00:00Z');
  const publish = (input) => publishNotification(input, { storePath: notificationPath, now: () => now, broadcast: false });
  const finding = { id: 'sf_grant_new', hostId: 'host1', ruleId: 'grant-new', key: 'grant-new:abc', severity: 'high', title: 'New grant' };
  const recordAlerts = (result) => publishServerAuditFindings(result, { publish });

  const first = findings.applyFindings('host1', [finding], new Date(now));
  assert.equal(first.opened.length, 1);
  await recordAlerts(first);
  assert.equal(readNotificationStoreSync({ storePath: notificationPath }).items.length, 1);

  now += 60_000;
  const duplicate = findings.applyFindings('host1', [finding], new Date(now));
  assert.deepEqual(duplicate, { opened: [], reopened: [], resolved: [] });
  await recordAlerts(duplicate);
  assert.equal(readNotificationStoreSync({ storePath: notificationPath }).items.length, 1);

  now += 60_000;
  const resolved = findings.applyFindings('host1', [], new Date(now));
  assert.equal(resolved.resolved.length, 1);
  await recordAlerts(resolved);
  assert.equal(readNotificationStoreSync({ storePath: notificationPath }).items.length, 1);

  now += 60_000;
  const reopened = findings.applyFindings('host1', [finding], new Date(now));
  assert.equal(reopened.reopened.length, 1);
  assert.notEqual(reopened.reopened[0].episodeId, first.opened[0].episodeId);
  await recordAlerts(reopened);
  const persisted = readNotificationStoreSync({ storePath: notificationPath }).items;
  assert.equal(persisted.length, 2);
  assert.notEqual(persisted[0].fingerprint, persisted[1].fingerprint);
});

test('medium and informational findings are suppressed', async () => {
  const published = [];
  await publishServerAuditFindings({ opened: [
    { severity: 'medium', hostId: 'h', ruleId: 'm', key: 'm', episodeId: 'a' },
    { severity: 'info', hostId: 'h', ruleId: 'i', key: 'i', episodeId: 'a' },
  ] }, { publish: async (input) => { published.push(input); return { created: true }; } });
  assert.deepEqual(published, []);
});
