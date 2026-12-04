import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { assertForkWorkspaceScope, ConversationForkError } from '../lib/conversation-fork-execute.js';

// File workspaces are keyed by their .code-workspace path.
const acme = '/workspace/acme.code-workspace';
const other = '/workspace/other.code-workspace';
const settings = {
  workspaces: [
    { id: acme, kind: 'file', workspaceFile: acme },
    { id: other, kind: 'file', workspaceFile: other },
  ],
  workspaceSidebarConfig: {
    [acme]: { folders: { '/workspace/acme': { enabled: true } } },
    [other]: { folders: { '/workspace/other': { enabled: true } } },
  },
};
const parent = { id: 'p', workspaceFile: '/workspace/acme.code-workspace', workspaceFolder: '/workspace/acme' };

/** @param {() => void} fn */
function codeOf(fn) {
  try { fn(); return ''; } catch (err) {
    assert.ok(err instanceof ConversationForkError);
    assert.equal(err.status, 400);
    return err.code;
  }
}

test('a fork that keeps the parent workspace is always allowed', () => {
  assert.equal(codeOf(() => assertForkWorkspaceScope(parent, '', '', settings)), '');
  // A legacy parent folder outside the registry stays usable for its own forks.
  const legacy = { id: 'l', workspaceFile: '/workspace/acme.code-workspace', workspaceFolder: '/old/clone/' };
  assert.equal(codeOf(() => assertForkWorkspaceScope(legacy, legacy.workspaceFile, '/old/clone', settings)), '');
});

test('a fork into another workspace needs a folder of that workspace', () => {
  assert.equal(codeOf(() => assertForkWorkspaceScope(parent, '/workspace/other.code-workspace', '/workspace/other', settings)), '');
  assert.equal(codeOf(() => assertForkWorkspaceScope(parent, '/workspace/other.code-workspace', '/workspace/acme', settings)), 'workspace-scope-conflict');
  // Only the file changes: the parent's folder is not a folder of the new workspace.
  assert.equal(codeOf(() => assertForkWorkspaceScope(parent, '/workspace/other.code-workspace', '', settings)), 'workspace-scope-conflict');
  assert.equal(codeOf(() => assertForkWorkspaceScope(parent, '/workspace/missing.code-workspace', '/workspace/acme', settings)), 'workspace-unknown');
});
