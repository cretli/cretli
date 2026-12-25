/**
 * Process-wide desktop agent: the manager of agent-session.js wired to the real service, the audit
 * directory, the workspace Browser policy, the owner login and the chat lifecycle signals.
 */

import { probeUnlock, requestUnlock } from './linux-session.js';
import { getDesktopService } from './service.js';
import { createDesktopAgent, DESKTOP_AGENT_CONSENT_KIND } from './agent-session.js';
import { createDesktopAgentAudit } from './agent-audit.js';
import { getAccessibilitySwitch } from './accessibility.js';
import { cleanupShotDir, createShotStore, instanceShotDir } from './agent-shots.js';
import { resolveBrowserPolicy, setWorkspacePolicy } from '../browser/policy-store.js';
import { loadSettings } from '../persist/settings.js';
import { resolveDataPath } from '../runtime-paths.js';
import { isBrowserOwnerSessionActive, onSessionRevoked } from '../auth.js';
import { onChatArchived, onChatDeleted } from '../persist/chats-persist.js';
import { getConsentWidgetBridge } from '../chat-widgets/types/consent.js';
import { wakeChatAfterDesktopGrant } from './grant-wake.js';

/** @type {ReturnType<typeof createDesktopAgent> | null} */
let shared = null;

/** Workspace flag `allowDesktopControl`; the env switch is checked by the manager through the service. */
export function desktopControlAllowed(workspaceKey) {
  try {
    return resolveBrowserPolicy(resolveDataPath(), workspaceKey, loadSettings()).allowDesktopControl === true;
  } catch {
    return false;
  }
}

/** Windows executable names an agent may type into for this workspace (empty = unrestricted). */
export function desktopAllowedApps(workspaceKey) {
  try {
    return resolveBrowserPolicy(resolveDataPath(), workspaceKey, loadSettings()).desktopAllowedApps || [];
  } catch {
    // Fail closed: an unreadable policy must not widen access, so nothing matches the list.
    return ['<unreadable-policy>'];
  }
}

/** Private temp directory of THIS instance for agent screenshots (see agent-shots.js). */
export function desktopShotDir() {
  return instanceShotDir({ dataDir: resolveDataPath() });
}

/**
 * Server start: removes the screenshot files a crash left behind. Only this instance's directory is swept,
 * only files with a generated name, and no link is followed. Also turns desktop accessibility back off when a
 * crash left it on.
 * @returns {number} files removed
 */
export function cleanupDesktopShotsAtStart() {
  void getAccessibilitySwitch().restore();
  try { return cleanupShotDir(desktopShotDir()); } catch { return 0; }
}

export function getDesktopAgent() {
  if (!shared) {
    shared = createDesktopAgent({
      service: getDesktopService(),
      audit: createDesktopAgentAudit(),
      policy: desktopControlAllowed,
      probeUnlock, requestUnlock,
      canAsk(key) {
        try {
          const policy = resolveBrowserPolicy(resolveDataPath(), key, loadSettings());
          return !policy.desktopBlocked && !policy.allowDesktopControl;
        } catch { return false; }
      },
      remember(key) {
        setWorkspacePolicy(resolveDataPath(), key, { allowDesktopControl: true });
      },
      apps: desktopAllowedApps,
      shots: createShotStore({ dir: desktopShotDir() }),
      isOwnerActive: isBrowserOwnerSessionActive,
    });
    getConsentWidgetBridge().attach(DESKTOP_AGENT_CONSENT_KIND, shared);
    shared.observe((event) => { if (event.type === 'settle' && event.outcome === 'grant') void wakeChatAfterDesktopGrant(event.chatId, event.id); });
    onSessionRevoked((sessionId) => { void shared?.sessionRevoked(sessionId); });
    onChatArchived((chatId) => { void shared?.chatArchived(chatId); });
    onChatDeleted((chatId) => { void shared?.chatDeleted(chatId); });
  }
  return shared;
}

/** Test hook. */
export function setDesktopAgent(agent) { shared = agent || null; }
