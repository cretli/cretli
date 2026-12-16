import { getViewContextRuntimeScope } from '../../app/appShell/viewContextBridge.js';
import '../devices/devices-panel.scss';
import '../devices/playPanel.js';
import '../devices/esp32OtaPanel.js';

const panels = {
  'android-play': 'cr-play-panel',
  esp32: 'cr-esp32-ota',
};

// Only mount the selected platform. Discard credentials and pending dialogs on navigation.
export function mountDevelopmentSettings(tab) {
  const panel = document.getElementById('settings-panel');
  if (panel?.dataset.activeSettingsTab !== tab || !panel.classList.contains('active')) return;
  const host = document.getElementById(`${tab}-settings`);
  if (!host || host.firstElementChild) return;
  const element = document.createElement(panels[tab]);
  element.setAttribute('mode', 'settings');
  element.setAttribute('workspace', getViewContextRuntimeScope().workspaceFolder);
  host.append(element);
}

function syncPanel() {
  const active = document.querySelector('#settings-panel.active')?.getAttribute('data-active-settings-tab');
  for (const tab of Object.keys(panels)) {
    const host = document.getElementById(`${tab}-settings`);
    const mounted = host?.firstElementChild;
    if (!mounted) continue;
    if (active !== tab || mounted.getAttribute('workspace') !== getViewContextRuntimeScope().workspaceFolder) {
      host.replaceChildren();
      if (active === tab) mountDevelopmentSettings(tab);
    }
  }
}

window.addEventListener('cr-settings-tab-changed', syncPanel);
window.addEventListener('cretli:workspace-changed', syncPanel);
window.addEventListener('cr-settings-sidebar-route', syncPanel);
