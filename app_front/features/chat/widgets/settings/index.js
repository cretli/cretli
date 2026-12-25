/**
 * Renderer of the built-in `settings` chat widget type, plugged into cr-chat-widget's type dispatch.
 *
 * The card header (section name and "Open in Settings") renders in the widget's shadow root; the
 * section itself renders into the host's light DOM (`renderSettingsWidgetLight`, slotted as
 * `light`), because Settings sections are styled by the global stylesheet.
 */
import { html } from 'lit';
import { t } from '../../../../i18n/index.js';
import { navigateSpa } from '../../../../app/appShell/spaNavigationBridge.js';
import '../../../../components/ui/cr-bar-button.js';
import './cr-settings-widget-section.js';
import { SETTINGS_WIDGET_SECTIONS, readPlayAutoProposal, readSettingsWidgetProps } from '../../../../../lib/chat-widgets/types/settings.js';

/** @param {string} section */
function sectionLabel(section) {
  const spec = Object.hasOwn(SETTINGS_WIDGET_SECTIONS, section) ? SETTINGS_WIDGET_SECTIONS[/** @type {keyof typeof SETTINGS_WIDGET_SECTIONS} */ (section)] : null;
  return spec ? t(spec.labelKey) : section;
}

/**
 * @param {{ props?: Record<string, any> }} item widget instance
 */
export function renderSettingsWidget(item) {
  const { section } = readSettingsWidgetProps(item?.props);
  return html`<div class="head" data-settings-section=${section}>
      <strong class="title">${t('chatWidgets.settingsWidget.title', { section: sectionLabel(section) })}</strong>
      <cr-bar-button size="small" data-settings-open @click=${() => navigateSpa({ panel: 'settings', settingsTab: section }, { explicit: true })}>${t('chatWidgets.settingsWidget.open')}</cr-bar-button>
    </div>
    <slot name="light"></slot>`;
}

/**
 * Light-DOM part: the embedded section (see cr-settings-widget-section). `chat-id` scopes
 * workspace-bound sections (Watcher) to the chat that shows the card.
 * @param {{ props?: Record<string, any>, chatId?: string }} item widget instance
 */
export function renderSettingsWidgetLight(item) {
  const { section, tab, supported } = readSettingsWidgetProps(item?.props);
  const proposal = readPlayAutoProposal(item?.props);
  return html`<cr-settings-widget-section section=${supported ? section : ''} tab=${tab} chat-id=${String(item?.chatId || '')} package-name=${proposal?.packageName || ''} mode=${proposal?.mode || ''} build-folder=${proposal?.buildFolder || ''}></cr-settings-widget-section>`;
}
