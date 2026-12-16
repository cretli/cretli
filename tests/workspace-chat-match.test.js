import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildFolderOwnerIndex,
  chatBelongsToWorkspaceGroup,
  findWorkspaceFileContainingFolder,
  listCloneFoldersForWorkspaceFile,
  resolveWorkspaceTargetForChat,
  workspaceDisplayNameForFolder,
} from '../app_front/features/sidebar/workspaceChatMatch.js';

const workspaceFile = '/ws/app.code-workspace';
const parentFolder = '/ws/app';
const landingFolder = '/ws/landing';
const workspaces = [
  { workspaceFile, sidebarKey: workspaceFile, isClone: false },
  {
    workspaceFile,
    sidebarKey: `${workspaceFile}#clone-landing`,
    isClone: true,
  },
];

test('a shared projects directory does not inherit the Acme watcher name', () => {
  const catalog = [
    { name: 'user-acme', workspaceFile: '/projects/acme.code-workspace', workspaceDir: '/projects' },
    { name: 'Backend', workspaceFile: '/projects/shop.code-workspace', workspaceDir: '/projects' },
    { name: 'Shop', workspaceFile: '/projects/shop.code-workspace', sidebarKey: '/projects/shop.code-workspace#clone-shop', workspaceDir: '/projects' },
  ];
  const preferred = (key) => key.includes('clone') ? '/shop' : key.includes('acme') ? '/acme' : '/backend';
  assert.equal(workspaceDisplayNameForFolder(catalog, '/projects', preferred), 'projects');
  assert.equal(workspaceDisplayNameForFolder(catalog, '/acme', preferred), 'user-acme');
  assert.equal(workspaceDisplayNameForFolder(catalog, '/backend', preferred), 'Backend');
  assert.equal(workspaceDisplayNameForFolder(catalog, '/shop', preferred), 'Shop');
});

test('a workspace without a configured folder can still name its own directory', () => {
  assert.equal(workspaceDisplayNameForFolder([{ name: 'Plain', workspaceDir: '/plain' }], '/plain'), 'Plain');
});

test('listCloneFoldersForWorkspaceFile returns clone folders only', () => {
  const actual = listCloneFoldersForWorkspaceFile(
    workspaces,
    workspaceFile,
    (sidebarKey) => (String(sidebarKey).includes('clone') ? landingFolder : parentFolder),
  );
  assert.deepEqual(actual, [landingFolder]);
});

test('clone group keeps chats in its folder only', () => {
  const cloneChat = { workspaceFile, workspaceFolder: landingFolder };
  const parentChat = { workspaceFile, workspaceFolder: parentFolder };
  const params = {
    workspaceFile,
    groupFolder: landingFolder,
    isClone: true,
    cloneFolders: [landingFolder],
  };
  assert.equal(chatBelongsToWorkspaceGroup(cloneChat, params), true);
  assert.equal(chatBelongsToWorkspaceGroup(parentChat, params), false);
});

test('parent group hides chats that belong to a clone folder', () => {
  const cloneChat = { workspaceFile, workspaceFolder: landingFolder };
  const parentChat = { workspaceFile, workspaceFolder: parentFolder };
  const params = {
    workspaceFile,
    groupFolder: parentFolder,
    isClone: false,
    cloneFolders: [landingFolder],
  };
  assert.equal(chatBelongsToWorkspaceGroup(cloneChat, params), false);
  assert.equal(chatBelongsToWorkspaceGroup(parentChat, params), true);
});

test('parent group keeps chats without a folder', () => {
  const actual = chatBelongsToWorkspaceGroup(
    { workspaceFile },
    {
      workspaceFile,
      groupFolder: parentFolder,
      isClone: false,
      cloneFolders: [landingFolder],
    },
  );
  assert.equal(actual, true);
});

test('clone group does not take chats without a folder', () => {
  const actual = chatBelongsToWorkspaceGroup(
    { workspaceFile },
    {
      workspaceFile,
      groupFolder: landingFolder,
      isClone: true,
      cloneFolders: [landingFolder],
    },
  );
  assert.equal(actual, false);
});

test('chat without workspaceFile matches parent group by workspaceFolder', () => {
  // Watcher orchestrator chats and their delegation sub-chats have only
  // workspaceFolder set (workspaceFile is null). They should appear in the
  // sidebar under the matching workspace group.
  const watcherChat = { workspaceFolder: parentFolder };
  assert.equal(
    chatBelongsToWorkspaceGroup(watcherChat, {
      workspaceFile,
      groupFolder: parentFolder,
      isClone: false,
      cloneFolders: [],
    }),
    true,
  );
});

test('resolveWorkspaceTargetForChat switches file and folder from the chat', () => {
  const catalog = [
    {
      workspaceFile,
      workspaceDir: parentFolder,
      folders: [{ resolvedPath: landingFolder }],
    },
  ];
  const active = { workspaceFile: '/ws/other.code-workspace', workspaceFolder: '/ws/other' };
  assert.deepEqual(
    resolveWorkspaceTargetForChat(
      { workspaceFile, workspaceFolder: landingFolder },
      active,
      catalog,
    ),
    { workspaceFile, workspaceFolder: landingFolder },
  );
  assert.equal(
    resolveWorkspaceTargetForChat(
      { workspaceFile, workspaceFolder: landingFolder },
      { workspaceFile, workspaceFolder: landingFolder },
      catalog,
    ),
    null,
  );
});

test('resolveWorkspaceTargetForChat finds the file from a folder-only chat', () => {
  const catalog = [
    { workspaceFile, workspaceDir: parentFolder, folders: [{ resolvedPath: parentFolder }] },
  ];
  assert.equal(findWorkspaceFileContainingFolder(catalog, parentFolder), workspaceFile);
  assert.deepEqual(
    resolveWorkspaceTargetForChat(
      { workspaceFolder: parentFolder },
      { workspaceFile: '/ws/other.code-workspace', workspaceFolder: '/ws/other' },
      catalog,
    ),
    { workspaceFile, workspaceFolder: parentFolder },
  );
  assert.equal(
    resolveWorkspaceTargetForChat({ title: 'legacy' }, { workspaceFile }, catalog),
    null,
  );
});

test('resolveWorkspaceTargetForChat uses the sidebar preferred folder', () => {
  const sidebarKey = `${workspaceFile}#clone-landing`;
  const rows = [
    { workspaceFile, sidebarKey: workspaceFile, isClone: false, workspaceDir: parentFolder },
    { workspaceFile, sidebarKey, isClone: true, workspaceDir: parentFolder },
  ];
  const prefer = (key) => (key === sidebarKey ? landingFolder : parentFolder);
  assert.equal(findWorkspaceFileContainingFolder(rows, landingFolder, prefer), workspaceFile);
  assert.deepEqual(
    resolveWorkspaceTargetForChat(
      { workspaceFolder: landingFolder },
      { workspaceFile, workspaceFolder: parentFolder },
      rows,
      prefer,
    ),
    { workspaceFile, workspaceFolder: landingFolder },
  );
});

test('a legacy chat in the workspace-file directory selects the configured project folder', () => {
  const file = '/projects/acme.code-workspace';
  const catalog = [{ workspaceFile: file, workspaceDir: '/projects' }];
  const preferred = () => '/acme';
  const chat = { workspaceFile: file, workspaceFolder: '/projects' };
  assert.deepEqual(resolveWorkspaceTargetForChat(chat,
    { workspaceFile: '/projects/other.code-workspace', workspaceFolder: '/other' },
    catalog, preferred,
  ), { workspaceFile: file, workspaceFolder: '/acme' });
  assert.equal(resolveWorkspaceTargetForChat(chat,
    { workspaceFile: file, workspaceFolder: '/acme' }, catalog, preferred,
  ), null, 'chat alignment must not restore projects after the sidebar selected acme');
  assert.deepEqual(resolveWorkspaceTargetForChat(chat, {}, [], preferred),
    { workspaceFile: file, workspaceFolder: '/acme' }, 'works before the catalog loads');
});

test('legacy folder resolution preserves explicit project, clone and folder-only watcher scopes', () => {
  const file = '/projects/acme.code-workspace';
  const clone = `${file}#clone-projects`;
  const catalog = [
    { workspaceFile: file, workspaceDir: '/projects' },
    { workspaceFile: file, sidebarKey: clone, isClone: true, workspaceDir: '/projects' },
  ];
  const preferred = (key) => key === clone ? '/projects' : '/acme';
  for (const chat of [
    { workspaceFile: file, workspaceFolder: '/libs' },
    { workspaceFile: file, workspaceFolder: '/projects' },
    { workspaceFolder: '/projects' },
  ]) {
    assert.deepEqual(resolveWorkspaceTargetForChat(chat, {}, catalog, preferred),
      { workspaceFile: file, workspaceFolder: chat.workspaceFolder });
  }
  assert.deepEqual(resolveWorkspaceTargetForChat({ workspaceFile: file }, {}, catalog, preferred),
    { workspaceFile: file, workspaceFolder: '/acme' });
  assert.deepEqual(resolveWorkspaceTargetForChat(
    { workspaceFile: file, workspaceFolder: '/projects' }, {}, catalog,
  ), { workspaceFile: file, workspaceFolder: '/projects' }, 'no configured default keeps the saved folder');
});

test('a folder-only watcher chooses its primary workspace before a read-only inclusion', () => {
  const catalog = [
    { workspaceFile: '/ws/shop.code-workspace', folders: [{ resolvedPath: '/ws/acme' }] },
    { workspaceFile: '/ws/acme.code-workspace', folders: [{ resolvedPath: '/ws/acme' }] },
  ];
  const prefer = (file) => file.includes('shop') ? '/ws/backend' : '/ws/acme';
  assert.deepEqual(resolveWorkspaceTargetForChat(
    { workspaceFolder: '/ws/acme' },
    { workspaceFile: '/ws/shop.code-workspace', workspaceFolder: '/ws/backend' },
    catalog, prefer,
  ), { workspaceFile: '/ws/acme.code-workspace', workspaceFolder: '/ws/acme' });
});

test('chat without workspaceFile follows the exact clone folder', () => {
  const watcherChat = { workspaceFolder: parentFolder };
  assert.equal(
    chatBelongsToWorkspaceGroup(watcherChat, {
      workspaceFile,
      groupFolder: landingFolder,
      isClone: false,
      cloneFolders: [],
    }),
    false,
    'wrong folder',
  );
  assert.equal(
    chatBelongsToWorkspaceGroup(watcherChat, {
      workspaceFile,
      groupFolder: parentFolder,
      isClone: true,
      cloneFolders: [parentFolder],
    }),
    true,
    'matching clone group',
  );
  assert.equal(chatBelongsToWorkspaceGroup(watcherChat, {
    workspaceFile,
    groupFolder: parentFolder,
    isClone: false,
    cloneFolders: [parentFolder],
  }), false, 'the parent must not duplicate a chat owned by its clone');
});

test('Shop folder-only Scout chats are visible only in Shop, including archived chats', () => {
  const file = '/projects/user-shop.code-workspace';
  const fresh = '/www/shop.example';
  const backend = '/www/api.shop.example';
  const chats = [
    { id: 'scout', title: '[Scout] shop.example', workspaceFolder: fresh },
    { id: 'review', title: '[Scout] review', workspaceFolder: fresh, parentChatId: 'scout' },
    { id: 'archive', title: '[Scout] shop.example', workspaceFolder: fresh, archivedAt: '2026-10-06' },
    { id: 'backend', title: '[Scout] api.shop.example', workspaceFolder: backend },
    { id: 'unknown', title: '[Scout]' },
  ];
  const cloneFolders = [fresh];
  const inGroup = (groupFolder, isClone) => chats.filter((chat) => chatBelongsToWorkspaceGroup(chat,
    { workspaceFile: file, groupFolder, isClone, cloneFolders })).map((chat) => chat.id);
  assert.deepEqual(inGroup(fresh, true), ['scout', 'review', 'archive']);
  assert.deepEqual(inGroup(backend, false), ['backend']);
  assert.deepEqual(inGroup('/www/unrelated', true), []);
});


test('a project that split off keeps the chats stored in its folder, whatever file they name', () => {
  const shopFile = '/ws/shop.code-workspace';
  const splitFile = 'cretli:ws:split';
  const rows = [
    { workspaceFile: shopFile, sidebarKey: shopFile, isClone: false },
    { workspaceFile: splitFile, sidebarKey: splitFile, isClone: false },
  ];
  const folders = { [shopFile]: '/ws/shop', [splitFile]: '/ws/split' };
  const folderOwners = buildFolderOwnerIndex(rows, (key) => folders[key]);
  const chat = { workspaceFile: shopFile, workspaceFolder: '/ws/split' };
  const shopGroup = { workspaceFile: shopFile, groupFolder: '/ws/shop', isClone: false, cloneFolders: [] };
  const splitGroup = { workspaceFile: splitFile, groupFolder: '/ws/split', isClone: false, cloneFolders: [] };

  // Without the owner index the old file rule applies.
  assert.equal(chatBelongsToWorkspaceGroup(chat, shopGroup), true);
  assert.equal(chatBelongsToWorkspaceGroup(chat, splitGroup), false);
  // With it the owner of the folder wins.
  assert.equal(chatBelongsToWorkspaceGroup(chat, { ...shopGroup, folderOwners }), false);
  assert.equal(chatBelongsToWorkspaceGroup(chat, { ...splitGroup, folderOwners }), true);
  // A chat in another folder of the old project stays with it.
  const own = { workspaceFile: shopFile, workspaceFolder: '/ws/shop/worktrees/a' };
  assert.equal(chatBelongsToWorkspaceGroup(own, { ...shopGroup, folderOwners }), true);
  assert.equal(chatBelongsToWorkspaceGroup(own, { ...splitGroup, folderOwners }), false);
});

test('a folder pinned by two rows has no owner and keeps the file rule', () => {
  const rows = [
    { workspaceFile: '/ws/a.code-workspace', sidebarKey: 'a', isClone: false },
    { workspaceFile: '/ws/b.code-workspace', sidebarKey: 'b', isClone: false },
  ];
  const owners = buildFolderOwnerIndex(rows, () => '/ws/shared');
  assert.equal(owners.size, 0);
});

test('clones still own their folder and the parent still excludes it with an owner index', () => {
  const rows = [
    { workspaceFile, sidebarKey: workspaceFile, isClone: false },
    { workspaceFile, sidebarKey: `${workspaceFile}#clone-landing`, isClone: true },
  ];
  const folders = { [workspaceFile]: parentFolder, [`${workspaceFile}#clone-landing`]: landingFolder };
  const folderOwners = buildFolderOwnerIndex(rows, (key) => folders[key]);
  const cloneChat = { workspaceFile, workspaceFolder: landingFolder };
  const parentChat = { workspaceFile, workspaceFolder: parentFolder };
  const parentGroup = { workspaceFile, groupFolder: parentFolder, isClone: false, cloneFolders: [landingFolder], folderOwners };
  const cloneGroup = { workspaceFile, groupFolder: landingFolder, isClone: true, cloneFolders: [landingFolder], folderOwners };
  assert.equal(chatBelongsToWorkspaceGroup(cloneChat, cloneGroup), true);
  assert.equal(chatBelongsToWorkspaceGroup(cloneChat, parentGroup), false);
  assert.equal(chatBelongsToWorkspaceGroup(parentChat, parentGroup), true);
  assert.equal(chatBelongsToWorkspaceGroup(parentChat, cloneGroup), false);
});
