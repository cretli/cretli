/**
 * Light-DOM host of one embedded Settings section in a `settings` chat widget. It lives in the
 * document (slotted into the card), so the section keeps the global Settings styles. The section
 * module mounts itself here and owns every action; this element only mounts and unmounts it.
 */
import { t } from '../../../../i18n/index.js';

/**
 * Embeddable sections: Settings tab id -> loader of `mount(root, { tab }) => unmount`.
 * Keep in step with SETTINGS_WIDGET_SECTIONS in lib/chat-widgets/types/settings.js.
 * @type {Record<string, () => Promise<(root: HTMLElement, options: { tab?: string, chatId?: string, packageName?: string, mode?: string, buildFolder?: string }) => () => void>>}
 */
const SECTION_MOUNTS = {
  'connection-network': () => import('../../../settings/networkSettings.js').then((mod) => mod.mountNetworkSettingsEmbed),
  'harness-claude-keys': () => import('../../../settings/apiAccessEmbed.js').then(mod => mod.mountApiAccess),
  'interface-voice-engines': () => import('../../../settings/apiAccessEmbed.js').then(mod => mod.mountApiAccess),
  'watcher': () => import('../../../watcher/watcherChatEmbed.js').then((mod) => mod.mountWatcherSettingsEmbed),
  'connection-devices': () => import('../../../devices/androidDevicesEmbed.js').then((mod) => mod.mountAndroidDevicesEmbed),
  'connection-companion': () => import('../../../settings/devicePairEmbed.js').then((mod) => mod.mountDevicePairEmbed),
  'android-play': () => import('../../../devices/playImportEmbed.js').then((mod) => mod.mountPlayImportEmbed),
};

/**
 * Sections whose tabs mount different modules: tab id -> loader, tried before `SECTION_MOUNTS`.
 * @type {Record<string, Record<string, () => Promise<(root: HTMLElement, options: Record<string, any>) => () => void>>>}
 */
const TAB_MOUNTS = {
  'android-play': {
    auto: () => import('../../../devices/playAutoEmbed.js').then((mod) => mod.mountPlayAutoEmbed),
  },
};

export class CrSettingsWidgetSection extends HTMLElement {
  static observedAttributes = ['section', 'tab', 'chat-id', 'package-name', 'mode', 'build-folder'];

  constructor() {
    super();
    /** @type {(() => void) | null} */
    this._unmount = null;
    this._seq = 0;
  }

  connectedCallback() {
    // Loaded with the card, not with the module: node tests import this file without a bundler.
    void import('./settings-widget.scss');
    void this._mount();
  }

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
    const tab = this.getAttribute('tab') || '';
    const tabLoader = Object.hasOwn(TAB_MOUNTS, section) && Object.hasOwn(TAB_MOUNTS[section], tab) ? TAB_MOUNTS[section][tab] : null;
    const loader = tabLoader || (Object.hasOwn(SECTION_MOUNTS, section) ? SECTION_MOUNTS[section] : null);
    if (!loader) {
      const note = document.createElement('p');
      note.className = 'cr-hint';
      note.textContent = t('chatWidgets.settingsWidget.unsupported');
      // The server only shows listed sections, so an unknown one usually means a stale page.
      const reload = document.createElement('cr-bar-button');
      reload.dataset.settingsReload = '';
      reload.textContent = t('chatWidgets.settingsWidget.reload');
      reload.addEventListener('click', () => window.location.reload());
      this.replaceChildren(note, reload);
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
    this._unmount = mount(root, {
      tab: tab || undefined,
      chatId: this.getAttribute('chat-id') || undefined,
      // Agent proposal of the Play `auto` tab; ignored by every other section.
      packageName: this.getAttribute('package-name') || undefined,
      mode: this.getAttribute('mode') || undefined,
      buildFolder: this.getAttribute('build-folder') || undefined,
    });
  }
}

if (!customElements.get('cr-settings-widget-section')) customElements.define('cr-settings-widget-section', CrSettingsWidgetSection);
