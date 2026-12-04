/**
 * Light-DOM host of one embedded Settings section in a `settings` chat widget. It lives in the
 * document (slotted into the card), so the section keeps the global Settings styles. The section
 * module mounts itself here and owns every action; this element only mounts and unmounts it.
 */
import { t } from '../../../../i18n/index.js';

/**
 * Embeddable sections: Settings tab id -> loader of `mount(root, { tab }) => unmount`.
 * Keep in step with SETTINGS_WIDGET_SECTIONS in lib/chat-widgets/types/settings.js.
 * @type {Record<string, () => Promise<(root: HTMLElement, options: { tab?: string, chatId?: string }) => () => void>>}
 */
const SECTION_MOUNTS = {
  'connection-network': () => import('../../../settings/networkSettings.js').then((mod) => mod.mountNetworkSettingsEmbed),
  'watcher': () => import('../../../watcher/watcherChatEmbed.js').then((mod) => mod.mountWatcherSettingsEmbed),
};

export class CrSettingsWidgetSection extends HTMLElement {
  static observedAttributes = ['section', 'tab', 'chat-id'];

  constructor() {
    super();
    /** @type {(() => void) | null} */
    this._unmount = null;
    this._seq = 0;
  }

  connectedCallback() { void this._mount(); }

  disconnectedCallback() {
    this._seq += 1;
    this._release();
  }

  attributeChangedCallback(_name, previous, next) {
    if (previous !== next && this.isConnected) void this._mount();
  }

  _release() {
    const unmount = this._unmount;
    this._unmount = null;
    if (unmount) unmount();
  }

  async _mount() {
    const seq = ++this._seq;
    this._release();
    const section = this.getAttribute('section') || '';
    const loader = Object.hasOwn(SECTION_MOUNTS, section) ? SECTION_MOUNTS[section] : null;
    if (!loader) {
      const note = document.createElement('p');
      note.className = 'cr-hint';
      note.textContent = t('chatWidgets.settingsWidget.unsupported');
      this.replaceChildren(note);
      return;
    }
    const root = document.createElement('div');
    this.replaceChildren(root);
    let mount;
    try { mount = await loader(); } catch {
      if (seq === this._seq) root.textContent = t('chatWidgets.unavailable');
      return;
    }
    // A later mount or a disconnect superseded this one while the module loaded.
    if (seq !== this._seq || !this.isConnected) return;
    this._unmount = mount(root, { tab: this.getAttribute('tab') || undefined, chatId: this.getAttribute('chat-id') || undefined });
  }
}

if (!customElements.get('cr-settings-widget-section')) customElements.define('cr-settings-widget-section', CrSettingsWidgetSection);
