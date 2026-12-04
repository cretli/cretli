import './helpers/isolated-data-dir.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  TODO_ATTACHMENTS_UI_MAX,
  TODO_ATTACHMENT_UI_MAX_BYTES,
  imageFilesFrom,
  planAttachmentUpload,
} from '../app_front/features/todo/todoAttachmentFiles.js';
import { TODO_ATTACHMENTS_MAX_PER_TODO, TODO_ATTACHMENT_MAX_BYTES } from '../lib/todo-attachments.js';

const file = (name, type, size = 10) => ({ name, type, size });

test('UI upload limits mirror the server limits', () => {
  assert.equal(TODO_ATTACHMENTS_UI_MAX, TODO_ATTACHMENTS_MAX_PER_TODO);
  assert.equal(TODO_ATTACHMENT_UI_MAX_BYTES, TODO_ATTACHMENT_MAX_BYTES);
});

test('imageFilesFrom keeps image files and falls back to clipboard items', () => {
  assert.deepEqual(imageFilesFrom(null), []);
  const png = file('a.png', 'image/png');
  const txt = file('a.txt', 'text/plain');
  assert.deepEqual(imageFilesFrom({ files: [png, txt] }), [png]);
  const shot = file('image.png', 'image/png');
  const items = [
    { kind: 'string', getAsFile: () => null },
    { kind: 'file', getAsFile: () => shot },
  ];
  assert.deepEqual(imageFilesFrom({ files: [], items }), [shot]);
});

test('planAttachmentUpload cuts the batch to free slots and refuses oversized files', () => {
  const small = [file('1.png', 'image/png'), file('2.png', 'image/png'), file('3.png', 'image/png')];
  assert.deepEqual(planAttachmentUpload(small, 0), { accepted: small, truncated: false, error: '' });
  const cut = planAttachmentUpload(small, TODO_ATTACHMENTS_UI_MAX - 2);
  assert.equal(cut.accepted.length, 2);
  assert.equal(cut.truncated, true);
  assert.equal(cut.error, '');
  assert.equal(planAttachmentUpload(small, TODO_ATTACHMENTS_UI_MAX).error, 'limit');
  const big = file('big.png', 'image/png', TODO_ATTACHMENT_UI_MAX_BYTES + 1);
  const refused = planAttachmentUpload([small[0], big], 0);
  assert.equal(refused.error, 'size');
  assert.equal(refused.file, big);
  assert.deepEqual(refused.accepted, []);
});
