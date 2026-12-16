import assert from 'node:assert/strict';
import { isSidebarSelectableWorkspace } from '../app_front/features/sidebar/sidebarSelectableWorkspace.js';
import {
  listNewChatWorkspaces,
  selectedNewChatWorkspaceValue,
  setNewChatWorkspaceLookup,
  setNewChatCloneLookup,
  withNewChatClones,
} from '../app_front/features/chat/newChatWorkspaceRows.js';

setNewChatCloneLookup(() => [{ workspaceFile: 'a', sidebarKey: 'a::clone', cloneFolder: '/w/shop' }]);

const rows = withNewChatClones([{ workspaceFile: 'a' }, { workspaceFile: 'b' }]);
assert.deepEqual(rows.map((row) => row.sidebarKey || row.workspaceFile), ['a', 'a::clone', 'b']);
assert.equal(selectedNewChatWorkspaceValue(rows, 'a', '/w/shop/'), 'a::clone');
assert.equal(selectedNewChatWorkspaceValue(rows, 'a', '/w/other'), 'a');
assert.equal(selectedNewChatWorkspaceValue(rows, 'b', '/w/shop'), 'b');

// The project pickers (new chat, "move to project") use the sidebar selector's list.
const live = { workspaceFile: 'live', folders: [{ enabled: true, exists: true }] };
const missingFile = { workspaceFile: 'gone', fileExists: false, folders: [{ enabled: true, exists: true }] };
const noFolder = { workspaceFile: 'empty', folders: [{ enabled: false, exists: true }, { enabled: true, exists: false }] };
assert.equal(isSidebarSelectableWorkspace(live), true);
assert.equal(isSidebarSelectableWorkspace(missingFile), false);
assert.equal(isSidebarSelectableWorkspace(noFolder), false);
assert.equal(isSidebarSelectableWorkspace(null), false);

const raw = [live, missingFile, noFolder];
setNewChatWorkspaceLookup(() => null);
assert.deepEqual(listNewChatWorkspaces(raw).map((w) => w.workspaceFile), ['live', 'gone', 'empty'], 'raw fallback before the sidebar list loads');
setNewChatWorkspaceLookup(() => raw.filter(isSidebarSelectableWorkspace).map((w) => ({ ...w, name: 'Shown name' })));
assert.deepEqual(listNewChatWorkspaces(raw).map((w) => [w.workspaceFile, w.name]), [['live', 'Shown name']]);

console.log('new-chat-workspace-rows.test.js: ok');
