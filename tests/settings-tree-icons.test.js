import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveSettingsNodeIcon } from '../app_front/features/settings/settingsTreeIcons.js';
import { SETTINGS_CATEGORIES, SETTINGS_SUBCATEGORIES } from '../app_front/features/settings/settingsCategories.js';

test('harness providers get their logo', () => {
  assert.deepEqual(resolveSettingsNodeIcon({ id: 'harness-claude' }), { kind: 'img', src: '/harness-icons/claude.svg' });
  assert.deepEqual(resolveSettingsNodeIcon({ id: 'harness-sdk' }), { kind: 'img', src: '/harness-icons/cursor.svg' });
});

test('sub-panels resolve an icon by their last id segment', () => {
  assert.equal(resolveSettingsNodeIcon({ id: 'harness-claude-keys' }).cls, 'mdi-key-outline');
  assert.equal(resolveSettingsNodeIcon({ id: 'interface-voice' }).cls, 'mdi-microphone-outline');
  assert.equal(resolveSettingsNodeIcon({ id: 'chat-aux-ai' }).cls, 'mdi-creation-outline');
  assert.equal(resolveSettingsNodeIcon({ id: 'chat-quick-replies' }).cls, 'mdi-comment-flash-outline');
  assert.equal(resolveSettingsNodeIcon({ id: 'chat-attachments' }).cls, 'mdi-paperclip');
  assert.equal(resolveSettingsNodeIcon({ id: 'unknown-thing' }).cls, 'mdi-circle-small');
});

test('every category and sub-category resolves a dedicated icon (no generic fallback)', () => {
  for (const node of [...SETTINGS_CATEGORIES, ...SETTINGS_SUBCATEGORIES]) {
    const icon = resolveSettingsNodeIcon(node);
    assert.ok(icon, node.id);
    if (icon.kind === 'mdi') {
      assert.notEqual(icon.cls, 'mdi-circle-small', `missing dedicated icon for ${node.id}`);
    }
  }
});
