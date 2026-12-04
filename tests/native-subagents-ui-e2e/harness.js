import '@mdi/font/css/materialdesignicons.css';
import { initI18n, t } from '../../app_front/i18n/index.js';
import '../../app_front/features/sidebar/cr-sidebar-workspace.js';
import { beginSidebarWorkspacePass, endSidebarWorkspacePass } from '../../app_front/features/sidebar/sidebarWorkspacePass.js';
import { beginSidebarChatRowPass, endSidebarChatRowPass, registerSidebarChatRow } from '../../app_front/features/sidebar/sidebarChatRowPass.js';
import { createSidebarWorkspaceGroups } from '../../app_front/features/sidebar/views/sidebarWorkspaceGroups.js';
import { createSdkRichView } from '../../app_front/features/chat/history/index.js';
import { createRouteResourceRestorer } from '../../app_front/app/appShell/routeResourceRestore.js';
import { createSpaNavigation } from '../../app_front/app/appShell/spaNavigation.js';
import { syncNativeSubagentPanels } from '../../app_front/features/native-subagents/nativeSubagentNavigation.js';
import { mountNativeSubagentPreview } from '../../app_front/features/native-subagents/mountNativeSubagentPreview.js';

await initI18n();
const escapeHtml = (value) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
const deps = { t, escapeHtml, resolveChatState: () => 'idle', getTerminalStateMeta: () => ({ tone: 'idle', label: 'Idle' }), canPinChatToUrl: () => false,
  renderChatActionButtonsHtml: () => '<button class="sidebar-chat-archive-btn">Archive</button>', getSidebarChatStateMeta: () => ({ tone: 'idle', label: 'Idle', activityKey: '' }) };
const parent = { id: 'parent-1', title: 'Parent chat', agentTransport: 'claude' };
const child = { id: 'child-1', title: 'Ordinary subchat', parentChatId: parent.id, agentTransport: 'claude' };
const emptyCount = Number(new URLSearchParams(location.search).get('empties')) || 0;
const empties = Array.from({ length: emptyCount }, (_, i) => ({ id: `empty-${i}`, title: `Empty ${i}`, agentTransport: 'claude' }));
const background = new URLSearchParams(location.search).has('background') ? [{ id: 'parent-2', title: 'Background parent', agentTransport: 'claude' }] : [];
const tree = [{ chat: parent, level: 0 }, { chat: child, level: 1, parentId: parent.id, isLastChild: true }, ...[...background, ...empties].map((chat) => ({ chat, level: 0 }))];
beginSidebarWorkspacePass(); beginSidebarChatRowPass();
const groups = createSidebarWorkspaceGroups({ getPreferredWorkspaceFolder: () => '', escapeHtml, state: { settledGroupsByParent: new Map() }, showAllChatsBySidebarKey: new Set(),
  isWorkspaceCollapsed: () => false, isArchiveSectionOpen: () => false, archiveCollapsedForChatId: () => false,
  workspaceModel: () => ({ live: [parent, child, ...background, ...empties], archived: [], grouped: { items: tree, groups: [] }, tree }),
  sidebarChatRowDeps: () => deps, registerSubchatGroupEntry: () => {},
  registerChatRowEntry: (chat, activeChatId, opts) => registerSidebarChatRow(chat.id, { chat, activeChatId, opts, deps }),
  isSearchActive: () => false, archivedCountForWorkspace: () => 0 });
groups.registerWorkspaceGroupEntry({ sidebarKey: 'workspace-1', name: 'Workspace' }, '', '', parent.id, [parent, child, ...background, ...empties], new Set());
endSidebarChatRowPass(); endSidebarWorkspacePass();
const sidebar = document.createElement('aside'); sidebar.innerHTML = '<ul><cr-sidebar-workspace sidebar-key="workspace-1"></cr-sidebar-workspace></ul>';
document.body.appendChild(sidebar);
const tabs = document.createElement('main'); tabs.id = 'chat-tabs'; document.body.appendChild(tabs);
const known = new Map([[parent.id, parent]]);
const panes = new Map();
function ordinaryPane(chat) {
  const pane = document.createElement('div'); pane.className = 'chat-tab-pane active'; pane.dataset.chatId = chat.id;
  const answer = document.createElement('div'); answer.id = 'parent-answer'; pane.appendChild(answer);
  const view = createSdkRichView(chat, answer, { appendPlain: () => {}, onHistoryRecord: () => {} });
  view.applyEvent({ type: 'tool_call', id: 'toolu_1', name: 'Agent', args: { task: 'Known native task' }, status: 'completed' });
  view.applyEvent({ type: 'tool_call', id: 'unrelated', name: 'Task', args: {}, status: 'completed' });
  const panel = document.createElement('cr-native-subagents-panel'); panel.setAttribute('chat-id', chat.id); pane.appendChild(panel);
  tabs.appendChild(pane); chat.pane = pane; panes.set(chat.id, pane);
  return pane;
}
ordinaryPane(parent);
const restore = createRouteResourceRestorer({ replaceCanonical: () => {}, restoreChat: async (id, subagentId) => {
  if (!known.has(id)) {
    const response = await fetch(`/api/chats/${id}`); const data = await response.json();
    if (!data.ok) return; known.set(id, data.chat);
  }
  let pane = panes.get(id);
  if (!pane) { pane = mountNativeSubagentPreview(known.get(id), tabs); panes.set(id, pane); }
  for (const candidate of tabs.querySelectorAll('.chat-tab-pane')) candidate.classList.toggle('active', candidate === pane);
  syncNativeSubagentPanels(id, subagentId);
} });
const nav = createSpaNavigation({ readLocation: () => location, readHistoryState: () => history.state || {},
  writeHistory: (url, mode, state) => history[mode === 'push' ? 'pushState' : 'replaceState'](state, '', url),
  restoreRouteResources: restore, registerPopstate: (handler) => window.addEventListener('popstate', handler),
  applyRouteContext: () => syncNativeSubagentPanels('', ''), ensurePanelReady: async () => {}, showPanel: () => {}, getModeConfig: () => ({}), isPanelAllowed: () => true });
nav.initPopstate();
await nav.applyFromLocation({ history: 'none' });
window.__addDuplicatePane = () => {
  const duplicate = mountNativeSubagentPreview({ id: parent.id }, tabs); duplicate.classList.add('active');
};
window.__pollNative = async () => {
  for (const panel of document.querySelectorAll('cr-native-subagents-panel')) await panel._poll();
};
window.__ready = true;
