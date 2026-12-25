/**
 * DOM-free model of the desktop agent banner: which controls the owner sees for a state snapshot of
 * `GET /api/desktop/agent/state`, and how the time left is shown.
 */

/**
 * @param {{ active?: boolean, lock?: string, consent?: Record<string, any> | null, otherChat?: boolean } | null | undefined} state
 * @returns {{ visible: boolean, mode: 'view' | 'control', paused: boolean, suspended: boolean, releasing: boolean, other: boolean, canPause: boolean, canResume: boolean, canStop: boolean, canObserve: boolean, canTakeover: boolean, lockNote: boolean }}
 */
export function desktopAgentBannerView(state) {
  const consent = state?.consent && typeof state.consent === 'object' ? state.consent : null;
  const lock = typeof state?.lock === 'string' ? state.lock : 'inactive';
  if (!state?.active || !consent) {
    // Only the release phase can outlive the consent; nothing to control then.
    return { visible: false, mode: 'view', paused: false, suspended: false, releasing: false, other: state?.otherChat === true, canPause: false, canResume: false, canStop: false, canObserve: false, canTakeover: false, lockNote: false };
  }
  const paused = consent.paused === true;
  const ending = consent.ending === true;
  // The agent paused itself to use another tool and comes back on its own; the owner can still hold it.
  const suspended = paused && consent.pausedBy === 'agent';
  return {
    visible: true,
    mode: consent.level === 'control' ? 'control' : 'view',
    paused,
    suspended,
    releasing: lock === 'releasing' || ending,
    other: false,
    canPause: (!paused || suspended) && !ending,
    canResume: paused && !suspended && !ending,
    canStop: !ending,
    // Watching is read only and works while paused too; taking over ends the consent, so not while it already ends.
    canObserve: !ending,
    canTakeover: !ending,
    // The lock note tells the owner why approvals fail, shown while the lock is on.
    lockNote: lock !== 'inactive',
  };
}

/** @param {number} ms @returns {string} m:ss */
export function formatRemaining(ms) {
  const total = Math.max(0, Math.ceil(Number(ms) / 1000) || 0);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}
