/**
 * Account UI contracts: pure model (selector options respect capabilities, fork/explicit fields,
 * header state, localized errors), PL/EN completeness of every key the UI uses, and design-system
 * rules (cr-dialog, tokens only, t()). Rendered user flows run separately in
 * tests/ui-smoke/accounts.spec.js.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const repoPath = (file) => fileURLToPath(new URL(`../${file}`, import.meta.url));
import { toChatListDto } from '../lib/chat-list-dto.js';
import { sanitizeChatRowForBootCache } from '../app_front/features/chat/chatLocalBootCache.js';
import { en } from '../app_front/i18n/en.js';
import { pl } from '../app_front/i18n/pl.js';
import {
  accountErrorMessage, accountRequestFields, buildAccountOptions, defaultAccountValue,
  describeChatAccount, isManagedHarness, profilesOfHarness,
} from '../app_front/features/accounts/accountsModel.js';

const row = (id, harness, extra = {}) => ({
  id, harness, label: id, legacy: id.startsWith('legacy:'), status: 'active', identityGeneration: 1,
  state: 'ready', usable: true, isDefault: false, authMethod: 'x', capabilities: {}, ...extra,
});
const listing = {
  enabled: true,
  adapters: { claude: { managed: true }, codex: { managed: true }, antigravity: { managed: false } },
  profiles: [
    row('legacy:claude', 'claude', { state: 'legacy' }),
    row('profile:a', 'claude', { label: 'Work', isDefault: true }),
    row('profile:b', 'claude', { label: 'Home', state: 'disconnected', usable: false }),
    row('profile:c', 'claude', { label: 'Old', status: 'archived', state: 'archived', usable: false }),
    row('legacy:antigravity', 'antigravity', { state: 'legacy' }),
  ],
};

test('selector respects capabilities: unusable disabled with reason, archived hidden, default preselected', () => {
  const options = buildAccountOptions(listing, 'claude');
  assert.deepEqual(options.map((o) => [o.value, o.disabled]), [['legacy:claude', false], ['profile:b', true], ['profile:a', false]]);
  assert.match(options[1].label, /Home/);
  assert.equal(defaultAccountValue(listing, 'claude'), 'profile:a');
  assert.equal(isManagedHarness(listing, 'antigravity'), false);
  assert.equal(profilesOfHarness(listing, 'claude').at(-1).id, 'profile:c');
  // Raw ids never reach the visible label.
  assert.equal(options.some((o) => o.label.includes('profile:')), false);
});

test('request fields: explicit account only when it differs from the fork source; none when feature off', () => {
  assert.deepEqual(accountRequestFields({ listing, harness: 'claude', value: 'profile:a' }), { credentialProfileId: 'profile:a', credentialProfileGeneration: 1 });
  const source = { credentialProfileId: 'profile:a', agentTransport: 'claude' };
  assert.deepEqual(accountRequestFields({ listing, harness: 'claude', value: 'profile:a', sourceChat: source }), {});
  assert.equal(accountRequestFields({ listing, harness: 'claude', value: 'profile:b', sourceChat: source }).credentialProfileId, 'profile:b');
  assert.deepEqual(accountRequestFields({ listing: { ...listing, enabled: false }, harness: 'claude', value: 'profile:a' }), {});
  assert.deepEqual(accountRequestFields({ listing, harness: 'codex', value: 'profile:a' }), {}, 'foreign harness is never sent');
});

test('header state: pinned account, disconnected, stale generation, no pin, feature off', () => {
  assert.equal(describeChatAccount(listing, { credentialProfileId: 'profile:a', credentialProfileGeneration: 1 }).tone, 'ok');
  const off = describeChatAccount(listing, { credentialProfileId: 'profile:b', credentialProfileGeneration: 1 });
  assert.equal(off.visible, true);
  assert.equal(off.tone, 'warn');
  assert.equal(describeChatAccount(listing, { credentialProfileId: 'profile:a', credentialProfileGeneration: 3 }).tone, 'warn');
  assert.equal(describeChatAccount(listing, {}).visible, false);
  assert.equal(describeChatAccount({ ...listing, enabled: false }, { credentialProfileId: 'profile:a' }).visible, false);
  assert.equal(describeChatAccount(listing, { credentialProfileId: 'profile:zzz' }).visible, true, 'unknown pin is shown as unknown, not hidden');
});

test('errors map to localized messages without exposing codes or secrets', () => {
  for (const code of ['profile_disconnected', 'claude_profile_not_authenticated', 'codex_profile_not_authenticated', 'profile_unavailable', 'profile_capability_unverified', 'integration_profiles_disabled']) {
    const message = accountErrorMessage({ code });
    assert.ok(message && !message.includes('profile_') && !message.includes('accounts.error'), code);
  }
  assert.equal(accountErrorMessage({ code: 'something_else' }), '');
  assert.equal(accountErrorMessage(null), '');
});

function flat(dict, prefix = '', out = new Map()) {
  for (const [k, v] of Object.entries(dict)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object') flat(v, key, out); else out.set(key, v);
  }
  return out;
}

test('every account i18n key used by UI code and markup exists in PL and EN', () => {
  const sources = [
    'app_front/features/accounts/accountsModel.js', 'app_front/features/accounts/accountsSettings.js',
    'app_front/features/accounts/newChatAccount.js', 'public/index.html',
  ].map((file) => fs.readFileSync(repoPath(file), 'utf8')).join('\n');
  const keys = new Set([...sources.matchAll(/['"`](accounts\.[A-Za-z0-9_.-]+)['"`]/g)].map((m) => m[1]));
  for (const m of sources.matchAll(/data-i18n(?:-aria|-title)?="(accounts\.[A-Za-z0-9_.-]+)"/g)) keys.add(m[1]);
  // Dynamic keys: states and methods.
  for (const s of ['ready', 'legacy', 'disconnected', 'unverified', 'archived', 'unavailable', 'stale']) keys.add(`accounts.state.${s}`);
  for (const m of ['codex-cli-chatgpt', 'codex-cli-api-key', 'claude-cli-config-dir']) keys.add(`accounts.method.${m}`);
  keys.add('settings.category.accounts');
  const enFlat = flat(en); const plFlat = flat(pl);
  assert.ok(keys.size > 30);
  for (const key of keys) {
    assert.ok(enFlat.get(key), `EN ${key}`);
    assert.ok(plFlat.get(key), `PL ${key}`);
  }
  // Same set of accounts.* keys in both languages.
  const names = (m) => [...m.keys()].filter((k) => k.startsWith('accounts.')).sort();
  assert.deepEqual(names(plFlat), names(enFlat));
});

test('design-system rules: cr-dialog for modals, token colours only, no native alert, no raw ids in markup', () => {
  const settings = fs.readFileSync(repoPath('app_front/features/accounts/accountsSettings.js'), 'utf8');
  assert.equal((settings.match(/<cr-dialog\b/g) || []).length, 3);
  assert.equal(/\balert\(|confirm\(|prompt\(/.test(settings.replace(/crConfirm\(/g, '')), false);
  const scss = fs.readFileSync(repoPath('app_front/css/features/accounts/_accounts.scss'), 'utf8');
  assert.equal(/#[0-9a-fA-F]{3,8}\b|rgba?\(/.test(scss), false, 'colours via var(--cr-*) only');
  assert.ok(scss.includes('var(--cr-'));
  const html = fs.readFileSync(repoPath('public/index.html'), 'utf8');
  for (const id of ['accounts-root', 'chat-new-account', 'chat-account-badge', 'chat-fork-account-btn']) assert.ok(html.includes(`id="${id}"`), id);
  // Comments in English: no Polish diacritics in the new modules' comments.
  for (const file of ['accountsModel.js', 'accountsSettings.js', 'newChatAccount.js']) {
    const text = fs.readFileSync(repoPath(`app_front/features/accounts/${file}`), 'utf8');
    const comments = [...text.matchAll(/\/\/.*$|\/\*[\s\S]*?\*\//gm)].map((m) => m[0]).join('\n');
    assert.equal(/[ąćęłńóśźż]/i.test(comments), false, file);
  }
});

test('request wiring: create/fork carry the account and errors are localized (source contract)', () => {
  const create = fs.readFileSync(repoPath('app_front/features/chat/services/chatCreateFromModal.js'), 'utf8');
  assert.ok(create.includes('readNewChatAccountFields(values.harness, parentChat)'), 'fork payload');
  assert.ok(create.includes('Object.assign(payload, readNewChatAccountFields(harness))'), 'create payload');
  assert.equal((create.match(/accountErrorMessage\(/g) || []).length, 2);
  const limits = fs.readFileSync(repoPath('app_front/features/chat/services/newChatHarnessState.js'), 'utf8');
  assert.ok(limits.includes('profile: account'), 'new-chat limits use the chosen account');
  const details = fs.readFileSync(repoPath('app_front/features/chat/views/chatContextDetails.js'), 'utf8');
  assert.ok(details.includes('pinnedAccountSelector(chat)'), 'context limits use the pinned account');
});


test('account identity and generation survive list DTO and local boot cache without secrets', () => {
  const chat = { id: 'test-chat', credentialProfileId: 'profile:a', credentialProfileGeneration: 3, secretRef: 'private-store', credentialProfileSnapshot: { endpoint: 'private-endpoint' } };
  for (const project of [toChatListDto, sanitizeChatRowForBootCache]) {
    const projected = project(chat);
    assert.equal(projected.credentialProfileId, chat.credentialProfileId);
    assert.equal(projected.credentialProfileGeneration, 3);
    assert.equal('secretRef' in projected, false);
    assert.equal('credentialProfileSnapshot' in projected, false);
    assert.equal(describeChatAccount(listing, projected).tone, 'warn');
  }
});


test('a disconnected default stays selected instead of rotating to another account', () => {
  const disconnectedDefault = { ...listing, defaults: { claude: 'profile:a' }, profiles: listing.profiles.map(row => row.id === 'profile:a' ? { ...row, state: 'disconnected', usable: false } : row) };
  assert.equal(defaultAccountValue(disconnectedDefault, 'claude'), 'profile:a');
});
