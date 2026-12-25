import { DESKTOP_UNLOCK_PURPOSE, probeUnlock as defaultProbe, unlockCommand } from './linux-session.js';
import { getBuiltinMcpRuntimeDeps } from '../mcp/builtin/runtime-deps.js';

const CHAT_ID = /^[a-zA-Z0-9-]{1,128}$/;
/** The signed command refuses to run after this window, matching the Admin shell card timeout. */
const UNLOCK_WINDOW_MS = 300000;

function failure(code, status) {
  return Object.assign(new Error(code), { code, status });
}

/**
 * Owner-initiated unlock from the Remote desktop panel. The server builds the exact
 * `loginctl unlock-session` command for the verified local locked display; the owner still signs
 * it with a passkey on the Cretli Admin card, which appears in the given chat and in the panel.
 * @param {{ probe?: () => Promise<{ uid: number, id: string } | null>, registry?: any, widgets?: () => any, now?: () => number }} [deps]
 */
export function createDesktopUnlockRequests(deps = {}) {
  const probe = deps.probe || defaultProbe;
  const widgets = deps.widgets || (() => getBuiltinMcpRuntimeDeps().chatWidgetStore);
  const now = deps.now || Date.now;
  /** @type {{ chatId: string, consentId: string, widgetId: string, until: number } | null} */
  let last = null;

  function liveWidget(store, chatId, consentId) {
    try {
      return store?.list(chatId).find((row) => row.type === 'consent' && row.props?.kind === 'admin_run'
        && row.props?.consent_id === consentId) || null;
    } catch { return null; }
  }

  return {
    /** @param {string} chatId */
    async request(chatId) {
      if (typeof chatId !== 'string' || !CHAT_ID.test(chatId)) throw failure('unlock-chat-required', 400);
      const target = await probe();
      if (!target) throw failure('unlock-unavailable', 409);
      const store = widgets();
      // One card at a time: a second tap shows the card that is still waiting for a signature.
      if (last && last.chatId === chatId && last.until > now()) {
        const row = liveWidget(store, chatId, last.consentId);
        if (row?.state === 'live') return { id: last.consentId, widgetId: row.id, chatId, reused: true };
      }
      const { admin } = deps.registry || await import('../mcp/builtin/admin-tools.js');
      const shell = admin.tools.find((tool) => tool.name === 'admin_shell');
      const command = unlockCommand(target, Math.floor((now() + UNLOCK_WINDOW_MS) / 1000));
      const ticket = await shell.handler({ command, cwd: '/' }, { session: { chatId }, purpose: DESKTOP_UNLOCK_PURPOSE });
      const consentId = ticket?.structuredContent?.id;
      if (ticket?.isError || !consentId) throw failure('admin-unavailable', 503);
      const row = liveWidget(store, chatId, consentId);
      last = { chatId, consentId, widgetId: row?.id || '', until: now() + UNLOCK_WINDOW_MS };
      return { id: consentId, widgetId: row?.id || '', chatId };
    },
  };
}

let shared = null;
export function getDesktopUnlockRequests() {
  if (!shared) shared = createDesktopUnlockRequests();
  return shared;
}
