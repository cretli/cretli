/**
 * Header label next to the hamburger icon: workspace marker and active chat title. On a phone the
 * workspace name is a separate line above the title (CSS hides it on wider screens).
 * Full workspace and chat names remain available in the tooltip and accessible name.
 */
import { bindHeaderChatSwipe } from './headerChatSwipe.js';
import { createWorkspaceMarkerElement } from '../../features/sidebar/sidebarWorkspaceMarker.js';
import { findWorkspaceForFolder, normalizeWorkspacePath } from '../../features/sidebar/workspaceChatMatch.js';
import { t } from '../../i18n/index.js';

export function createHeaderContextTitle({ getActiveChatId, getChats, onActivate, getChatNavigationIds = () => [], selectChat = null, getWorkspaces = () => [], getPreferredWorkspaceFolder = (/** @type {string} */ _key) => '' }) {
  function readWorkspaceLabelFromTrigger() {
    const el = document.getElementById('header-workspace-label');
    if (!el) return '';
    return (el.textContent || '').trim();
  }

  function basename(pathValue) {
    const raw = pathValue == null ? '' : String(pathValue).trim();
    if (!raw) return '';
    const normalized = raw.replace(/\\/g, '/').replace(/\/$/, '');
    const tail = normalized.split('/').pop() || '';
    return tail || normalized;
  }

  function workspaceNameFromFile(workspaceFile) {
    const base = basename(workspaceFile);
    if (!base) return '';
    return base.replace(/\.code-workspace$/i, '').trim();
  }

  function readActiveChat() {
    const id = getActiveChatId();
    if (!id) return null;
    return getChats().find((c) => c.id === id) || null;
  }

  function readWorkspaceLabel(activeChat) {
    if (activeChat && typeof activeChat === 'object') {
      const workspaceName = workspaceNameFromFile(activeChat.workspaceFile);
      const folderName = basename(activeChat.workspaceFolder);
      if (workspaceName && folderName && folderName !== workspaceName) {
        return `${workspaceName} • ${folderName}`;
      }
      if (workspaceName) return workspaceName;
      if (folderName) return folderName;
    }
    return readWorkspaceLabelFromTrigger();
  }

  function readChatTitle(activeChat) {
    if (!activeChat) return '';
    return activeChat?.title ? String(activeChat.title).trim() : '';
  }

  function readWorkspace(activeChat) {
    const trigger = document.getElementById('header-workspace-trigger');
    const file = normalizeWorkspacePath(activeChat ? activeChat.workspaceFile || '' : trigger?.dataset.workspaceFile || '');
    const folder = activeChat ? activeChat.workspaceFolder || '' : trigger?.dataset.workspaceFolder || '';
    const rows = getWorkspaces();
    const matchingFile = file ? rows.filter((workspace) => normalizeWorkspacePath(workspace.workspaceFile) === file) : [];
    return (folder ? findWorkspaceForFolder(matchingFile.length ? matchingFile : rows, folder, (key = '') => getPreferredWorkspaceFolder(key)) : null)
      || matchingFile.find((workspace) => !workspace.isClone) || matchingFile[0] || null;
  }

  function bindHomeClick() {
    if (typeof document === 'undefined' || typeof onActivate !== 'function') return;
    const el = document.getElementById('header-context-title');
    if (!el || el.dataset.homeBound === '1') return;
    el.dataset.homeBound = '1';
    el.setAttribute('role', 'button');
    el.tabIndex = 0;
    if (typeof selectChat === 'function') bindHeaderChatSwipe(el, {
      getChatIds: getChatNavigationIds, getActiveChatId, selectChat,
    });
    const goHome = () => onActivate();
    el.addEventListener('click', goHome);
    el.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      goHome();
    });
  }

  function refresh() {
    if (typeof document === 'undefined') return;
    bindHomeClick();
    const el = document.getElementById('header-context-title');
    if (!el) return;

    const activeChat = readActiveChat();
    const workspace = readWorkspace(activeChat);
    const workspaceLabel = workspace?.name || readWorkspaceLabel(activeChat);
    const chatTitle = readChatTitle(activeChat);
    const parts = [workspaceLabel, chatTitle].filter(Boolean);
    let marker = /** @type {HTMLElement | null} */ (el.querySelector('.header-context-workspace'));
    let title = /** @type {HTMLElement | null} */ (el.querySelector('.header-context-chat'));
    let name = /** @type {HTMLElement | null} */ (el.querySelector('.header-context-name'));
    if (!marker || !title || !name) {
      marker = document.createElement('span');
      marker.className = 'header-context-workspace';
      marker.setAttribute('aria-hidden', 'true');
      title = document.createElement('span');
      title.className = 'header-context-chat';
      title.setAttribute('aria-hidden', 'true');
      name = document.createElement('span');
      name.setAttribute('aria-hidden', 'true');
      const text = document.createElement('span');
      text.className = 'header-context-text';
      text.append(name, title);
      el.replaceChildren(marker, text);
    }
    const markerKey = JSON.stringify([workspace?.icon || '', workspace?.color || '']);
    if (marker.dataset.markerKey !== markerKey) {
      const icon = createWorkspaceMarkerElement(workspace);
      if (!workspace?.icon && !workspace?.color) icon.className = 'mdi mdi-folder-outline';
      marker.replaceChildren(icon);
      marker.dataset.markerKey = markerKey;
    }
    marker.hidden = !workspaceLabel;
    name.className = `header-context-name${workspace?.color ? ` ws-color-${workspace.color}` : ''}`;
    name.textContent = workspaceLabel;
    name.hidden = !workspaceLabel;
    title.textContent = chatTitle;
    title.hidden = !chatTitle;
    el.removeAttribute('data-i18n-title');
    el.title = parts.join(' · ') || t('header.contextTitle');
    el.setAttribute('aria-label', el.title);
    el.classList.toggle('is-empty', parts.length === 0);
  }

  return { refresh };
}
