import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  EMOJI_CATEGORY_DEFS,
  buildEmojiCatalog,
  normalizeEmojiSearch,
  searchEmojiCatalog,
} from '../app_front/components/ui/emojiCatalog.js';
import { sanitizeWorkspaceIcon } from '../lib/persist/settings-sidebar.js';

const enRows = JSON.parse(fs.readFileSync(path.resolve('node_modules/emojibase-data/en/compact.json'), 'utf8'));
const plRows = JSON.parse(fs.readFileSync(path.resolve('node_modules/emojibase-data/pl/compact.json'), 'utf8'));

// Diacritic folding covers Polish letters including ł.
assert.equal(normalizeEmojiSearch('Żółw i Słońce'), 'zolw i slonce');
assert.equal(normalizeEmojiSearch('T-Shirt'), 't shirt');

// Full catalog exposes all 9 Unicode categories and excludes skin-tone components.
const plCatalog = buildEmojiCatalog(enRows, plRows);
assert.equal(plCatalog.categories.length, EMOJI_CATEGORY_DEFS.length);
assert.ok(plCatalog.all.length > 1800, `expected > 1800 emojis, got ${plCatalog.all.length}`);
for (const cat of plCatalog.categories) {
  assert.ok(cat.emojis.length > 50, `category ${cat.id} unexpectedly small (${cat.emojis.length})`);
}

// T-shirt is discoverable in Polish and English and ranks first for exact label matches.
const plShirt = searchEmojiCatalog(plCatalog, 'koszulka');
assert.equal(plShirt[0]?.emoji, '👕');
const enShirt = searchEmojiCatalog(plCatalog, 't-shirt');
assert.ok(enShirt.some((item) => item.emoji === '👕'));
const asciiPolish = searchEmojiCatalog(plCatalog, 'zolw');
assert.ok(asciiPolish.some((item) => item.emoji === '🐢'));

// Direct emoji paste finds itself.
const direct = searchEmojiCatalog(plCatalog, '👕');
assert.equal(direct[0]?.emoji, '👕');

// Every emoji in the picker catalog is accepted by sanitizeWorkspaceIcon.
const rejected = plCatalog.all.filter((item) => sanitizeWorkspaceIcon(item.emoji) !== item.emoji);
assert.deepEqual(rejected, [], `emojis rejected by sanitizeWorkspaceIcon: ${rejected.map((r) => r.emoji).join(' ')}`);

console.log(`emoji-catalog tests passed (${plCatalog.all.length} emojis)`);
