import { createModuleToolCatalog } from './moduleToolCatalog.js';
import { navigateSpa } from '../../app/appShell/spaNavigationBridge.js';
import { moduleShortcutPanels } from './moduleShortcutPanels.js';
import { cretliApiFetch } from '../../core/api/index.js';
import { t } from '../../i18n/index.js';
import { recommendModuleTools } from '../../../lib/mcp/module-tool-recommendations.js';
import { markDeferredMcpTools } from '../../../lib/mcp/mcp-deferred-tools.js';
import { readModuleViewPrefs, writeModuleViewPrefs, visibleModuleShortcuts } from './moduleViewPrefs.js';

function button(label, onClick, pressed = null) {
  const node = document.createElement('button');
  node.type = 'button';
  node.textContent = label;
  if (pressed != null) node.setAttribute('aria-pressed', String(pressed));
  node.addEventListener('click', onClick);
  return node;
}

/** A view-only navigator. It never writes chat.moduleId or tool permissions. */
export function initModuleShortcuts() {
  const sidebar = document.getElementById('sidebar-module-shortcuts');
  const target = document.getElementById('chat-operation-target');
  if (!sidebar || !target || document.body.classList.contains('embed-mode')) return;
  let chatId = '';
  let context = null;
  let request = 0;
  let catalog = [];
  const readCatalog = createModuleToolCatalog(cretliApiFetch);
  const getActiveChatId = () => document.querySelector('.chat-tab-pane.active')?.getAttribute('data-chat-id') || '';

  function render() {
    sidebar.replaceChildren();
    target.replaceChildren();
    const modules = Array.isArray(context?.availableModules) ? context.availableModules : [];
    sidebar.hidden = !chatId || modules.length === 0;
    target.hidden = !chatId || modules.length === 0;
    if (!chatId || modules.length === 0) return;
    const workspaceId = context.workspaceId || '';
    const prefs = readModuleViewPrefs(localStorage, workspaceId, modules);
    const save = (next) => { writeModuleViewPrefs(localStorage, workspaceId, next, modules); render(); };
    const heading = document.createElement('strong');
    heading.textContent = t('sidebar.moduleShortcuts.title');
    sidebar.append(heading);
    const modes = document.createElement('div');
    modes.className = 'sidebar-module-modes';
    for (const mode of ['all', 'pinned', 'selected']) {
      modes.append(button(t(`sidebar.moduleShortcuts.${mode}`), () => save({ ...prefs, mode }), prefs.mode === mode));
    }
    sidebar.append(modes);
    const list = document.createElement('div');
    list.className = 'sidebar-module-list';
    const visible = visibleModuleShortcuts(modules, prefs);
    if (!visible.length) {
      const empty = document.createElement('span');
      empty.textContent = t('sidebar.moduleShortcuts.empty');
      list.append(empty);
    }
    for (const module of visible) {
      const row = document.createElement('div');
      row.className = 'sidebar-module-row';
      const selected = prefs.selected.includes(module.id);
      row.append(button(module.name, () => save({ ...prefs, selected: selected ? prefs.selected.filter((id) => id !== module.id) : [...prefs.selected, module.id] }), selected));
      const pinned = prefs.pinned.includes(module.id);
      const pin = button(pinned ? '★' : '☆', () => save({ ...prefs, pinned: pinned ? prefs.pinned.filter((id) => id !== module.id) : [...prefs.pinned, module.id] }), pinned);
      pin.setAttribute('aria-label', t(pinned ? 'sidebar.moduleShortcuts.unpin' : 'sidebar.moduleShortcuts.pin', { name: module.name }));
      pin.title = pin.getAttribute('aria-label');
      row.append(pin);
      list.append(row);
      const links = document.createElement('div');
      links.className = 'sidebar-module-links';
      for (const panel of moduleShortcutPanels(module)) {
        links.append(button(t(panel === 'files' ? 'sidebar.contentModes.files' : `tabs.${panel}`), () => {
          void navigateSpa({ panel }, { explicit: true });
          if (window.matchMedia('(max-width: 768px)').matches) document.getElementById('sidebar-close-btn')?.click();
        }));
      }
      list.append(links);
    }
    sidebar.append(list);
    if (context.module && catalog.length) {
      const recommendations = recommendModuleTools(context.module, catalog).slice(0, 5);
      if (recommendations.length) {
        const tools = document.createElement('p');
        tools.className = 'sidebar-module-tools';
        tools.textContent = `${t('sidebar.moduleShortcuts.tools')}: ${recommendations.map((item) => `${item.name}${item.deferred ? ' ↗' : ''}`).join(', ')}`;
        sidebar.append(tools);
      }
    }
    const targetLabel = document.createElement('span');
    targetLabel.textContent = context.module
      ? t('chat.operationTarget', { name: context.module.name, path: context.resolvedPath || '' })
      : t('chat.operationTargetSelect');
    target.append(targetLabel);
  }

  async function refresh(force = false) {
    const nextId = getActiveChatId();
    if (!force && nextId === chatId && context) return;
    chatId = nextId;
    context = null;
    catalog = [];
    render();
    const token = ++request;
    if (!nextId) return;
    try {
      const response = await cretliApiFetch(`/api/chats/${encodeURIComponent(nextId)}/module-context`);
      const next = response.ok ? await response.json() : null;
      if (token !== request || getActiveChatId() !== nextId) return;
      context = next;
      render();
      // The catalog only feeds the suggestions of a selected module.
      if (next?.module) void loadCatalog(token);
    } catch { if (token === request) render(); }
  }

  async function loadCatalog(token) {
    const requestedChat = chatId;
    try {
      const tools = await readCatalog(requestedChat);
      if (token !== request || requestedChat !== chatId) return;
      catalog = markDeferredMcpTools(tools);
      render();
    } catch { /* Recommendations are optional when the catalog is unavailable. */ }
  }

  window.addEventListener('cr-active-chat-changed', () => { void refresh(); });
  window.addEventListener('cr-chat-module-changed', () => { void refresh(true); });
  window.addEventListener('cr-lang-changed', render);
  window.addEventListener('focus', () => { void refresh(true); });
  window.addEventListener('storage', (event) => { if (event.key === 'cretli-module-view-v1') render(); });
  void refresh();
}
