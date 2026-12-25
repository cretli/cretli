/** Settings → Diagnostics → Performance → Temporary files: rendered states, request handling and translations. */
import './helpers/isolated-data-dir.js';
import './helpers/stub-style-imports.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { en } from '../app_front/i18n/en.js';
import { pl } from '../app_front/i18n/pl.js';
import { flattenLit } from './helpers/flatten-lit.js';

const { formatTempSize, renderTempFiles } = await import('../app_front/features/settings/tempFilesSettings.js');
const MB = 1024 * 1024;

function status(scan = {}, extra = {}) {
  return {
    usage: { usedMb: 9216, totalMb: 32768, usedPercent: 28 }, limits: { maxUsedMb: 8192, maxUsedPercent: 50 }, alarm: true, lastCleanup: null,
    lastScan: {
      at: '2026-01-02T03:04:05.000Z', entries: 12, bytes: 3 * MB, dryRun: true, usageKnown: true, removable: 7, removableBytes: 2 * MB,
      groups: [{ name: 'cretli-online-*', known: true, count: 5, bytes: 2 * MB }, { name: 'my-build-*', known: false, count: 1, bytes: MB }], ...scan,
    },
    ...extra,
  };
}

test('shows usage, the dry-run result and which groups are never removed', () => {
  const markup = flattenLit(renderTempFiles(status()));
  assert.match(markup, /data-status-tone="warn"/);
  for (const text of ['9.0 GB', '32.0 GB', '28%', 'Cleanup would remove 7 item(s), 2.0 MB.']) assert.ok(markup.includes(text), `${text}\n${markup}`);
  assert.match(markup, /<td>cretli-online-\*<\/td><td>5<\/td><td>2\.0 MB<\/td><td>Removed when unused<\/td>/);
  assert.match(markup, /<td>my-build-\*<\/td><td>1<\/td><td>1\.0 MB<\/td><td>Never removed<\/td>/);
});

test('a real cleanup replaces the dry-run line; missing scan and unknown usage are explained', () => {
  const done = { at: '2026-01-02T03:04:05.000Z', removed: 7, freedBytes: 2 * MB };
  const cleaned = flattenLit(renderTempFiles(status({ dryRun: false }, { lastCleanup: done })));
  assert.doesNotMatch(cleaned, /would remove/);
  assert.match(cleaned, /removed 7 item\(s\), 2\.0 MB/);
  assert.ok(flattenLit(renderTempFiles(status({ usageKnown: false }))).includes(en.tempFiles.usageUnknown));
  assert.ok(flattenLit(renderTempFiles(status({}, { lastScan: null, usage: null }))).includes(en.tempFiles.noScan));
});

test('requests keep the last data, and a refusal says who may use the card', async () => {
  const card = /** @type {any} */ (new (customElements.get('cr-temp-files-settings'))());
  await card.request(async () => ({ ok: true, removed: 3 }), (json) => `removed ${json.removed}`);
  assert.deepEqual([card.message, card.isError, card.busy], ['removed 3', false, false]);
  await card.request(async () => ({ ok: false, code: 'forbidden' }));
  assert.deepEqual([card.message, card.isError, card.data.removed], [en.tempFiles.forbidden, true, 3]);
  await card.request(async () => { throw new Error('network'); });
  assert.equal(card.message, en.tempFiles.failed);
});

test('sizes and translations', () => {
  assert.deepEqual([0, 5 * MB, 500 * MB, 2048 * MB].map(formatTempSize), ['0.0 MB', '5.0 MB', '500 MB', '2.0 GB']);
  assert.deepEqual(Object.keys(pl.tempFiles), Object.keys(en.tempFiles));
});
