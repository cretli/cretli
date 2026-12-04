import { getMobileBridge } from './mobileBridge.js';
import { t } from '../i18n/index.js';

export async function prepareMobileAudio(bridge = getMobileBridge()) {
  if (bridge) await bridge.prepareMedia('audio');
}

/** Only a main-document file input can arm the native chooser; frames have no bridge. */
export function initMobileMediaPermissions(bridge, win = window) {
  const replay = new WeakSet();
  const click = (event) => {
    const input = event.composedPath().find((node) => node instanceof win.HTMLInputElement && node.type === 'file');
    if (!input || input.ownerDocument !== win.document) return;
    if (replay.delete(input)) return;
    event.preventDefault();
    void bridge.prepareMedia('file').then(() => {
      if (!input.isConnected) return;
      replay.add(input); input.click(); replay.delete(input);
    }).catch(() => win.alert(t('mobile.fileDenied')));
  };
  win.document.addEventListener('click', click, true);
  return () => win.document.removeEventListener('click', click, true);
}
