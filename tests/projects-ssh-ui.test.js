import test from 'node:test';
import assert from 'node:assert/strict';
import { KEY_REFS_MAX, SSH_ERRORS, sshErrorMessage } from '../app_front/features/projects/sshKeys.js';
import { LIMITS } from '../lib/projects/validate.js';
import { en } from '../app_front/i18n/en.js';
import { pl } from '../app_front/i18n/pl.js';

/** @param {any} dictionary @param {string} key */
const lookup = (dictionary, key) => key.split('.').reduce((node, part) => node?.[part], dictionary);

test('sshErrorMessage maps every known code to its key and unknown codes to the storage fallback', () => {
  for (const code of SSH_ERRORS) assert.equal(sshErrorMessage(code).key, `projects.keys.errors.${code}`);
  for (const code of [undefined, null, '', 'nope', 42, 'projectNotFound']) {
    assert.deepEqual(sshErrorMessage(code), { key: 'projects.keys.errors.sshKeyStorageUnavailable', vars: null });
  }
});

test('sshKeyRefsFull carries the key reference limit, which mirrors the server limit', () => {
  assert.equal(KEY_REFS_MAX, LIMITS.keyRefs);
  assert.deepEqual(sshErrorMessage('sshKeyRefsFull').vars, { max: KEY_REFS_MAX });
  for (const dictionary of [en, pl]) {
    const message = lookup(dictionary, sshErrorMessage('sshKeyRefsFull').key);
    assert.ok(message.includes('{max}'), 'limit is a parameter, not a literal');
    assert.ok(!/\b20\b/.test(message));
  }
});

test('every mapped SSH error key exists in en and pl', () => {
  for (const dictionary of [en, pl]) {
    for (const code of SSH_ERRORS) {
      const message = lookup(dictionary, sshErrorMessage(code).key);
      assert.equal(typeof message, 'string', code);
      assert.ok(message.length > 0, code);
      if (code !== 'sshKeyStorageUnavailable') assert.notEqual(message, dictionary.projects.keys.errors.sshKeyStorageUnavailable, code);
    }
    for (const code of ['projectBastionUnknown', 'projectInvalid']) {
      assert.equal(lookup(dictionary, sshErrorMessage(code).key), dictionary.projects.errors[code]);
    }
  }
});
