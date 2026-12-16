import { LitElement, html, nothing } from 'lit';
import { repeat } from 'lit/directives/repeat.js';
import {
  clearSidebarWorkspacePayloadFromHost,
  readSidebarWorkspacePayloadFromHost,
  stashSidebarWorkspacePayloadOnHost,
} from './sidebarWorkspaceMount.js';
import { stashSidebarChatRowPayloadOnHost } from './sidebarChatRowMount.js';
import { t } from '../../i18n/index.js';
import { workspaceIconImageUrl } from './sidebarWorkspaceMarker.js';
import './cr-sidebar-subchat-group.ts';
import './cr-sidebar-native-subagents.js';
import './cr-sidebar-archive-group.js';
import './cr-sidebar-chat-row.js';

const WORKSPACE_COLORS = new Set(['red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink', 'gray']);

class CrSidebarWorkspace extends LitElement {
  static properties = {
    sidebarKey: { type: String, attribute: 'sidebar-key' },
  };

  constructor() {
    super();
    /** @type {string} */
    this.sidebarKey = '';
  }

  createRenderRoot() {
    return this;
  }

  connectedCallback() {
    super.connectedCallback();
    this.style.display = 'contents';
  }

  disconnectedCallback() {
    clearSidebarWorkspacePayloadFromHost(this);
    super.disconnectedCallback();
  }

  updated() {
    stashSidebarWorkspacePayloadOnHost(this);
    this.querySelectorAll('cr-sidebar-chat-row').forEach((child) => {
      stashSidebarChatRowPayloadOnHost(child);
      if (typeof child.requestUpdate === 'function') child.requestUpdate();
    });
    this.querySelectorAll('cr-sidebar-subchat-group, cr-sidebar-archive-group').forEach((child) => {
      if (typeof child.requestUpdate === 'function') child.requestUpdate();
    });
  }

  /**
   * @param {import('./sidebarWorkspaceModel.js').SidebarListEntry} entry
   */
  renderListEntry(entry) {
    if (!entry?.key) return nothing;
    if (entry.kind === 'chat' && entry.chatId) {
      return html`<cr-sidebar-chat-row chat-id=${entry.chatId}></cr-sidebar-chat-row>`;
    }
    if (entry.kind === 'native-subagents' && entry.parentId) {
      return html`<cr-sidebar-native-subagents chat-id=${entry.parentId} .level=${entry.level || 0} .hasSubchats=${Boolean(entry.hasSubchats)}></cr-sidebar-native-subagents>`;
    }
    if (entry.kind === 'subchat-group' && entry.parentId) {
      return html`<cr-sidebar-subchat-group parent-id=${entry.parentId}></cr-sidebar-subchat-group>`;
    }
    if (entry.kind === 'archive' && entry.sidebarKey) {
      return html`<cr-sidebar-archive-group sidebar-key=${entry.sidebarKey}></cr-sidebar-archive-group>`;
    }
    if (entry.kind === 'more' && entry.sidebarKey) {
      const hidden = Number(entry.hiddenCount) || 0;
      if (!hidden) return nothing;
      return html`
        <li
          class="sidebar-chat-more"
          role="button"
          tabindex="0"
          data-sidebar-key=${entry.sidebarKey}
          aria-label=${t('sidebar.showMoreChats', { count: String(hidden) })}
        >
          <span class="sidebar-chat-more-chevron mdi mdi-chevron-down" aria-hidden="true"></span>
          <span class="sidebar-chat-more-title">${t('sidebar.showMore')}</span>
          <span class="sidebar-chat-more-count">${hidden}</span>
        </li>
      `;
    }
    if (entry.kind === 'date-separator') {
      return html`<li class="sidebar-date-separator" role="presentation">${entry.label || ''}</li>`;
    }
    if (entry.kind === 'archive-day') {
      return html`
        <li class="sidebar-archive-day">
          <button type="button" class="sidebar-archive-day-toggle" data-day=${entry.day}
            aria-expanded=${entry.open ? 'true' : 'false'} aria-busy=${entry.loading ? 'true' : 'false'}>
            <span class="mdi mdi-chevron-${entry.open ? 'down' : 'right'}" aria-hidden="true"></span>
            <span class="mdi ${entry.loading ? 'mdi-loading mdi-spin' : 'mdi-archive-outline'}" aria-hidden="true"></span>
            <span class="sidebar-archive-day-title">${t('sidebar.archivedDay')}</span>
            <span class="sidebar-workspace-count">${String(entry.count || 0)}</span>
          </button>
        </li>
      `;
    }
    if (entry.kind === 'archive-day-limit') {
      return html`<li class="sidebar-chat-empty">${t('sidebar.archivedDayLimit', {
        shown: String(entry.shown), total: String(entry.count),
      })}</li>`;
    }
    if (entry.kind === 'empty') {
      return html`
        <li class="sidebar-chat-empty">${t('sidebar.noChats')}</li>
      `;
    }
    return nothing;
  }

  render() {
    const sidebarKey = String(this.sidebarKey || '').trim();
    if (!sidebarKey) return nothing;
    const reg = readSidebarWorkspacePayloadFromHost(this);
    if (!reg) return nothing;
    stashSidebarWorkspacePayloadOnHost(this);
    const translate = reg.deps?.t || t;
    const workspace = /** @type {any} */ (reg.workspace || {});
    // The flat view's header is a label, never folded.
    const isCollapsed = reg.isCollapsed === true && workspace.isAllChats !== true;
    const listEntries = Array.isArray(reg.listEntries) ? reg.listEntries : [];
    const wsFile = String(workspace.workspaceFile || '');
    const wsName = String(workspace.name || workspace.workspaceFile || '(workspace)');
    const wsColor = WORKSPACE_COLORS.has(String(workspace.color || '')) ? String(workspace.color) : '';
    const wsIcon = String(workspace.icon || '').trim();
    const wsIconUrl = workspaceIconImageUrl(wsIcon);
    return html`
      <li
        class="sidebar-workspace${workspace.isAllChats ? ' is-all-chats' : ''}${reg.isActive ? ' is-active' : ''}${workspace.isClone ? ' is-clone' : ''}${isCollapsed ? ' is-collapsed' : ''}"
        data-sidebar-key=${sidebarKey}
        data-workspace-file=${wsFile}
      >
        <div
          class="sidebar-workspace-header"
          role="button"
          tabindex="0"
          aria-expanded="${isCollapsed ? 'false' : 'true'}"
        >
          ${workspace.isAllChats ? nothing : html`<span
            class="sidebar-workspace-chevron mdi mdi-chevron-${isCollapsed ? 'right' : 'down'}"
            aria-hidden="true"
          ></span>`}
          ${wsColor || wsIcon ? html`<span
            class="sidebar-ws-marker${wsColor ? ` ws-color-${wsColor}` : ''}${wsIcon ? ' has-icon' : ''}${wsIconUrl ? ' has-image' : ''}"
            aria-hidden="true"
          >${wsIconUrl
            ? html`<img class="ws-icon-image" src=${wsIconUrl} alt="" decoding="async" draggable="false" />`
            : wsIcon}</span>` : nothing}
          <span class="sidebar-workspace-title">${wsName}</span>
          <span class="sidebar-workspace-count">${reg.count ? String(reg.count) : ''}</span>
          ${reg.autopilotBadge ? html`
            <span class="sidebar-workspace-autopilot" data-state=${reg.autopilotBadge.state} data-cycle-count=${String(reg.autopilotBadge.count)} title=${reg.autopilotBadge.title}>
              <span class="mdi mdi-robot-outline" aria-hidden="true"></span>
              <span class="sidebar-workspace-autopilot-label">${reg.autopilotBadge.label}</span>
            </span>
          ` : nothing}
          <button
            type="button"
            class="sidebar-workspace-new-btn"
            title=${translate('sidebar.newChat')}
            aria-label=${translate('sidebar.newChat')}
            data-sidebar-key=${sidebarKey}
            data-workspace-file=${wsFile}
          >
            <span class="mdi mdi-plus" aria-hidden="true"></span>
          </button>
        </div>
        <ul class="sidebar-chat-list" role="listbox" ?hidden="${isCollapsed || !reg.serializeList}">
          ${repeat(
            listEntries,
            (entry) => entry.key,
            (entry) => this.renderListEntry(entry),
          )}
        </ul>
      </li>
    `;
  }
}

if (!customElements.get('cr-sidebar-workspace')) {
  customElements.define('cr-sidebar-workspace', CrSidebarWorkspace);
}

export { CrSidebarWorkspace };
