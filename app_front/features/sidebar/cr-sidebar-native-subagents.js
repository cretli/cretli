import { LitElement, html } from 'lit';
import { t } from '../../i18n/index.js';
import { describeSubagent, orderSubagentTree, parseSubagentRoute } from '../native-subagents/nativeSubagentModel.js';
import { subscribeNativeSubagentDiscovery } from '../native-subagents/nativeSubagentDiscovery.js';
import { navigateNativeSubagent } from '../native-subagents/nativeSubagentNavigation.js';
import { resolveSidebarHarnessIcon } from './views/sidebarHarnessIcon.js';
import { MAX_SIDEBAR_NEST_INDENT } from './sidebarChatDragBlock.js';

/** Passive navigation rows share the subchat layout without inheriting chat actions. */
class CrSidebarNativeSubagents extends LitElement {
  static properties = {
    chatId: { type: String, attribute: 'chat-id' },
    agents: { state: true },
    level: { type: Number },
    hasSubchats: { type: Boolean },
  };

  constructor() {
    super();
    this.chatId = '';
    this.agents = [];
    this.level = 0;
    this.hasSubchats = false;
    this._onRouteChange = () => this.requestUpdate();
  }

  createRenderRoot() { return this; }

  connectedCallback() {
    super.connectedCallback();
    window.addEventListener('popstate', this._onRouteChange);
    window.addEventListener('cr-lang-changed', this._onRouteChange);
    this._subscribeDiscovery();
  }

  disconnectedCallback() {
    this._unsubscribeDiscovery?.();
    window.removeEventListener('popstate', this._onRouteChange);
    window.removeEventListener('cr-lang-changed', this._onRouteChange);
    super.disconnectedCallback();
  }

  _subscribeDiscovery() {
    this._unsubscribeDiscovery?.();
    this.agents = [];
    this._discoveryParent = this.chatId;
    this._unsubscribeDiscovery = subscribeNativeSubagentDiscovery(this.chatId, (agents) => {
      if (this.isConnected) this.agents = agents;
    });
  }

  updated() {
    if (this._discoveryParent !== this.chatId) this._subscribeDiscovery();
  }

  render() {
    if (!this.agents.length) return html``;
    const route = parseSubagentRoute(window.location.search);
    const tree = orderSubagentTree(this.agents);
    return html`<li class="sidebar-native-subagents" data-parent-id=${this.chatId}>
      <ul class="native-subagents-list" data-native-subagents-group aria-label=${t('nativeSubagents.groupTitle')}>
        ${tree.map(({ agent, depth }, index) => {
          const info = describeSubagent(agent, t);
          const selected = route.parentId === this.chatId && route.subagentId === agent.id;
          const level = Math.min(MAX_SIDEBAR_NEST_INDENT, this.level + depth + 1);
          const lastChild = !this.hasSubchats && (index === tree.length - 1 || tree[index + 1].depth < depth);
          const icon = resolveSidebarHarnessIcon({ agentTransport: agent.harness });
          const statusIcon = ({ running: 'cog-outline mdi-spin', waiting: 'timer-sand', completed: 'check-circle', failed: 'alert-circle-outline', stopped: 'pause-circle-outline' })[agent.status] || 'help-circle-outline';
          const tone = agent.status === 'running' ? 'active' : agent.status === 'waiting' ? 'awaiting' : 'idle';
          return html`<li>
            <button type="button" class="native-subagent-row is-child${selected ? ' is-selected' : ''}${lastChild ? ' is-last-child' : ''}"
              style=${`--sidebar-nest-level:${level}`} data-subagent-id=${agent.id} aria-label=${info.ariaLabel}
              aria-current=${selected ? 'page' : 'false'} title=${info.title} @click=${() => navigateNativeSubagent(this.chatId, agent.id)}>
              <span class="sidebar-chat-item-state sidebar-chat-item-state--${tone}" aria-hidden="true"></span>
              <span class="sidebar-chat-item-harness sidebar-chat-item-harness--${agent.harness}" aria-hidden="true">
                <img src=${`/harness-icons/${icon}`} alt="" loading="lazy" decoding="async">
              </span>
              <span class="sidebar-chat-item-main">
                <span class="sidebar-chat-item-title"><span class="sidebar-chat-item-title-text native-subagent-row-task">${info.title}</span></span>
                <span class="native-subagent-row-meta">${t('nativeSubagents.shortLabel')}${info.meta ? html` · ${info.meta}` : ''}</span>
              </span>
              <span class="native-subagent-row-status mdi mdi-${statusIcon}" data-status=${agent.status} role="img" aria-label=${info.statusText} title=${info.statusText}></span>
            </button>
          </li>`;
        })}
      </ul>
    </li>`;
  }
}
if (!customElements.get('cr-sidebar-native-subagents')) customElements.define('cr-sidebar-native-subagents', CrSidebarNativeSubagents);
export { CrSidebarNativeSubagents };
