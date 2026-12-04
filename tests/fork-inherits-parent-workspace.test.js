/**
 * A fork / analysis sub-chat from the new-chat modal inherits the parent's
 * workspace unless the operator picked a location. The workspace picker is
 * hidden for forks, so the modal's workspace is only a guess: for a folder-only
 * parent it was the header workspace with its first folder (the directory of the
 * .code-workspace file), which put the sub-chat in another project and later
 * tripped the link ownership check ("this chat belongs to another workspace").
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const source = fs.readFileSync(
  new URL('../app_front/features/chat/services/chatCreateFromModal.js', import.meta.url),
  'utf8',
);

test('fork values carry no workspace unless the location was chosen', () => {
  const body = source.slice(source.indexOf('const sourceParent = monitorParent || forkParent;'),
    source.indexOf('const passMessageParent'));
  assert.match(body, /const inheritParentWorkspace = !newChatModalState\.newChatLocationUserTouched;/);
  assert.match(body, /workspaceFile: inheritParentWorkspace \? '' : createCtx\.workspaceFile,/);
  assert.match(body, /workspaceFolder: inheritParentWorkspace \? '' : createCtx\.workspaceFolder,/);
});

test('an empty fork workspace falls back to the parent chat record', () => {
  const body = source.slice(source.indexOf('export async function createForkChatFromModal('),
    source.indexOf('function workspaceMismatchMessage('));
  assert.match(body, /const workspaceFile = values\.workspaceFile \|\| parentChat\.workspaceFile;/);
  assert.match(body, /const workspaceFolder = values\.workspaceFolder \|\| parentChat\.workspaceFolder;/);
});
