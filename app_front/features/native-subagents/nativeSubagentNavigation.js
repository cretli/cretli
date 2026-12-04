/** One route owner selects the parent; mounted viewers never subscribe to global navigation. */
import { buildSubagentHref, parseSubagentRoute } from './nativeSubagentModel.js';
const panels = new Set();

export function syncNativeSubagentPanels(parentId, subagentId) {
  const selected = [...panels].find((panel) => panel.chatId === parentId && panel.closest('.chat-tab-pane')?.classList.contains('active'));
  for (const panel of panels) {
    if (panel === selected && subagentId) {
      if (panel.openId !== subagentId) void panel._open(subagentId, { push: false });
    } else panel._close({ push: false });
  }
}
export function registerNativeSubagentPanel(panel) {
  panels.add(panel);
  return () => panels.delete(panel);
}
export function syncNativeSubagentLocation() {
  const route = parseSubagentRoute(window.location.search);
  syncNativeSubagentPanels(route.parentId, route.subagentId);
}
export function navigateNativeSubagent(parentId, subagentId = '') {
  window.history.pushState({}, '', buildSubagentHref(window.location.href, parentId, subagentId));
  window.dispatchEvent(new PopStateEvent('popstate'));
}
