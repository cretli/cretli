/**
 * Workspace pickers of the app shell: the header popover list and the sidebar
 * workspace menu (`cr-workspace-menu`). Split out of workspaceContext.js; the
 * context passes its closure state in through the options objects.
 */
import { t } from '../../i18n/index.js';
import { normalizePath, resolveWorkspaceItemKey } from './workspaceHelpers.js';
import { CrWorkspaceMenu } from '../../features/sidebar/cr-workspace-menu.js';
import { createWorkspaceMarkerElement } from '../../features/sidebar/sidebarWorkspaceMarker.js';
import {
  readHiddenWorkspacesSet,
  writeHiddenWorkspacesSet,
} from '../../features/sidebar/state/sidebarPersistence.js';
import {
  readSidebarOnlyActiveWorkspaceFlag,
  writeSidebarOnlyActiveWorkspaceFlag,
} from '../../features/sidebar/sidebarOnlyActiveFilter.js';
import {
  buildFolderOwnerIndex,
  chatBelongsToWorkspaceGroup,
  listCloneFoldersForWorkspaceFile,
} from '../../features/sidebar/workspaceChatMatch.js';

/**
 * Render the header workspace popover rows into `#header-workspace-items`.
 *
 * @param {{
 *   activeWorkspaceFile: string,
 *   expanded: any[],
 *   resolveFolderForWorkspaceSelection: (sidebarKey: string) => string,
 *   switchWorkspace: (workspaceFile: string, workspaceFolder: string) => unknown,
 *   closePopover: () => void,
 * }} options
 */
export function renderWorkspacePopoverList(options) {
  const { activeWorkspaceFile, expanded, resolveFolderForWorkspaceSelection, switchWorkspace, closePopover } = options;
  const itemsEl = document.getElementById('header-workspace-items');
  if (!itemsEl) return;
  itemsEl.replaceChildren();

  if (!expanded.length) {
    const empty = document.createElement('li');
    empty.className = 'chat-list-item chat-list-item-header';
    empty.textContent = t('workspace.none');
    itemsEl.appendChild(empty);
    return;
  }

  const activeNorm = normalizePath(activeWorkspaceFile);
  expanded.forEach((workspaceItem) => {
    const li = document.createElement('li');
    li.className = 'chat-list-item';
    const itemKey = resolveWorkspaceItemKey(workspaceItem);
    const isActive = activeNorm && itemKey === activeNorm;
    if (isActive) li.classList.add('is-active');
    li.setAttribute('role', 'option');
    li.setAttribute('tabindex', '-1');
    li.dataset.workspaceFile = workspaceItem.workspaceFile || workspaceItem.id || '';

    const title = document.createElement('span');
    title.className = 'chat-list-item-title';
    title.textContent = workspaceItem.name || workspaceItem.workspaceFile || '(workspace)';
    li.appendChild(title);

    const hint = document.createElement('span');
    hint.className = 'header-workspace-popover-count';
    const enabledCount = (workspaceItem.folders || []).filter((folder) => folder.enabled !== false).length;
    hint.textContent = enabledCount
      ? t(enabledCount === 1 ? 'workspace.folderCountOne' : 'workspace.folderCountMany', { count: enabledCount })
      : '';
    li.appendChild(hint);

    li.addEventListener('click', () => {
      const folder = resolveFolderForWorkspaceSelection(workspaceItem.sidebarKey || itemKey);
      void switchWorkspace(workspaceItem.workspaceFile || workspaceItem.id || '', folder);
      closePopover();
    });

    itemsEl.appendChild(li);
  });
}

/**
 * Paint the sidebar workspace picker (`#sidebar-active-workspace`): the active
 * workspace's marker while the chat list is scoped to it, a multi-folder icon
 * while it lists every workspace.
 *
 * @param {{ workspaceFile: string, sidebarKey: string, name: string, appearance: any } | null} markerState
 */
export function paintSidebarWorkspaceMarker(markerState) {
  const sidebarMarker = /** @type {import('../../components/ui/cr-swipe-picker.js').CrSwipePicker | null} */ (document.getElementById('sidebar-active-workspace'));
  if (!sidebarMarker || !markerState) return;
  const { workspaceFile, sidebarKey, name, appearance } = markerState;
  const scoped = readSidebarOnlyActiveWorkspaceFlag();
  sidebarMarker.hidden = !workspaceFile;
  sidebarMarker.dataset.scope = scoped ? 'workspace' : 'all';
  const scopeTitle = scoped ? t('sidebar.scopeOnlyTitle', { name }) : t('sidebar.scopeAllTitle');
  sidebarMarker.title = `${scopeTitle} · ${t('workspace.pickerHint')}`;
  sidebarMarker.setAttribute('aria-label', scoped ? name : t('sidebar.scopeAll'));
  sidebarMarker.label = t('workspace.swipeHint');
  sidebarMarker.items = [{ value: sidebarKey || workspaceFile, label: name }];
  sidebarMarker.value = sidebarKey || workspaceFile;
  let marker;
  if (scoped) {
    marker = createWorkspaceMarkerElement(appearance);
    if (!appearance.icon && !appearance.color) marker.className = 'mdi mdi-folder-outline';
  } else {
    marker = document.createElement('span');
    marker.className = 'mdi mdi-folder-multiple-outline';
    marker.setAttribute('aria-hidden', 'true');
  }
  sidebarMarker.replaceChildren(marker);
}

/** Menu value of the "all workspaces" scope row; never a real sidebar key. */
export const SIDEBAR_SCOPE_ALL_VALUE = '__scope_all__';

/**
 * Create the sidebar workspace menu for the `#sidebar-active-workspace` marker
 * and wire the marker's click and vertical-step (`cr-vstep`) handlers.
 *
 * @param {{
 *   sidebarMarker: HTMLElement,
 *   trigger: HTMLElement,
 *   selectableWorkspaces: () => any[],
 *   getChats: () => any[],
 *   resolveFolderForWorkspaceSelection: (sidebarKey: string) => string,
 *   findSidebarKeyByWorkspaceContext: (workspaceFile: string, workspaceFolder: string) => string,
 *   switchWorkspace: (workspaceFile: string, workspaceFolder: string) => unknown,
 *   onSidebarVisibilityChanged: () => void,
 *   onScopeChanged?: () => void,
 * }} options
 * @returns {CrWorkspaceMenu}
 */
export function attachSidebarWorkspaceMenu(options) {
  const {
    sidebarMarker,
    trigger,
    selectableWorkspaces,
    getChats,
    resolveFolderForWorkspaceSelection,
    findSidebarKeyByWorkspaceContext,
    switchWorkspace,
    onSidebarVisibilityChanged,
    onScopeChanged = onSidebarVisibilityChanged,
  } = options;
  const sidebarWorkspaceMenu = new CrWorkspaceMenu();
  sidebarWorkspaceMenu.id = 'sidebar-workspace-menu';
  sidebarWorkspaceMenu.addEventListener('cr-workspace-change', (event) => {
    const value = /** @type {CustomEvent<{ value: string }>} */ (event).detail.value;
    // The picker doubles as the chat-list scope: "all" lists every workspace,
    // picking a workspace scopes the list to it (and switches to it).
    if (value === SIDEBAR_SCOPE_ALL_VALUE) {
      writeSidebarOnlyActiveWorkspaceFlag(false);
      onScopeChanged();
      return;
    }
    const item = selectableWorkspaces().find((workspace) => workspace.sidebarKey === value);
    if (!item) return;
    const wasScoped = readSidebarOnlyActiveWorkspaceFlag();
    writeSidebarOnlyActiveWorkspaceFlag(true);
    const current = findSidebarKeyByWorkspaceContext(trigger.dataset.workspaceFile || '', trigger.dataset.workspaceFolder || '');
    if (value !== current) void switchWorkspace(item.workspaceFile || item.id || '', resolveFolderForWorkspaceSelection(item.sidebarKey));
    if (!wasScoped || value === current) onScopeChanged();
  });
  sidebarWorkspaceMenu.addEventListener('cr-workspace-visibility-change', (event) => {
    const { value, visible } = /** @type {CustomEvent<{ value: string, visible: boolean }>} */ (event).detail;
    const key = normalizePath(value);
    if (!key) return;
    const hidden = readHiddenWorkspacesSet();
    if (visible) hidden.delete(key);
    else hidden.add(key);
    writeHiddenWorkspacesSet(hidden);
    sidebarWorkspaceMenu.items = (Array.isArray(sidebarWorkspaceMenu.items) ? sidebarWorkspaceMenu.items : []).map(
      (entry) => (normalizePath(entry.value) === key ? { ...entry, visible } : entry),
    );
    onSidebarVisibilityChanged();
  });
  document.body.append(sidebarWorkspaceMenu);
  sidebarMarker.addEventListener('click', (event) => {
    // The native button lives in shadow DOM; keep the outside-click handler from treating its host as outside.
    event.stopPropagation();
    if (sidebarWorkspaceMenu.isOpen()) { sidebarWorkspaceMenu.close(); return; }
    const button = sidebarMarker.shadowRoot?.querySelector('button');
    if (!(button instanceof HTMLElement)) return;
    const workspaces = selectableWorkspaces();
    const hiddenWorkspaces = readHiddenWorkspacesSet();
    const activeChats = (Array.isArray(getChats()) ? getChats() : []).filter(
      (chat) => chat && chat.archived !== true && !chat.archivedAt,
    );
    const cloneFoldersCache = new Map();
    const folderOwners = buildFolderOwnerIndex(workspaces, (key) => resolveFolderForWorkspaceSelection(key));
    const countChatsForWorkspace = (workspace) => {
      const workspaceFile = normalizePath(workspace.workspaceFile);
      if (!workspaceFile) return 0;
      if (!cloneFoldersCache.has(workspaceFile)) {
        cloneFoldersCache.set(
          workspaceFile,
          listCloneFoldersForWorkspaceFile(workspaces, workspaceFile, (key) => resolveFolderForWorkspaceSelection(key)),
        );
      }
      const groupFolder = normalizePath(resolveFolderForWorkspaceSelection(workspace.sidebarKey || workspace.workspaceFile));
      const cloneFolders = cloneFoldersCache.get(workspaceFile);
      let count = 0;
      for (const chat of activeChats) {
        if (chatBelongsToWorkspaceGroup(chat, {
          workspaceFile,
          groupFolder,
          isClone: workspace.isClone === true,
          cloneFolders,
          folderOwners,
        })) count += 1;
      }
      return count;
    };
    sidebarWorkspaceMenu.items = [
      {
        value: SIDEBAR_SCOPE_ALL_VALUE,
        label: t('sidebar.scopeAll'),
        isScopeAll: true,
        chatCount: activeChats.length,
      },
      ...workspaces.map((item) => ({
        value: item.sidebarKey,
        label: item.name,
        icon: item.icon,
        color: item.color,
        chatCount: countChatsForWorkspace(item),
        visible: !hiddenWorkspaces.has(normalizePath(item.sidebarKey || item.workspaceFile || '')),
      })),
    ];
    sidebarWorkspaceMenu.value = readSidebarOnlyActiveWorkspaceFlag()
      ? findSidebarKeyByWorkspaceContext(trigger.dataset.workspaceFile || '', trigger.dataset.workspaceFolder || '')
      : SIDEBAR_SCOPE_ALL_VALUE;
    void sidebarWorkspaceMenu.show(button);
  });
  sidebarMarker.addEventListener('cr-vstep', (event) => {
    const detail = /** @type {CustomEvent<{ dir: number, handled: boolean }>} */ (event).detail;
    const items = selectableWorkspaces();
    const current = findSidebarKeyByWorkspaceContext(trigger.dataset.workspaceFile || '', trigger.dataset.workspaceFolder || '');
    const index = items.findIndex((item) => item.sidebarKey === current);
    const next = items[index < 0 ? (detail.dir > 0 ? 0 : items.length - 1) : index + detail.dir];
    if (!next) return;
    detail.handled = true;
    const folder = resolveFolderForWorkspaceSelection(next.sidebarKey);
    void switchWorkspace(next.workspaceFile || next.id || '', folder);
  });
  return sidebarWorkspaceMenu;
}
