/** The owner's last choices on a desktop agent card, kept in this browser as the next card's defaults. */
const DESKTOP_DEFAULTS_KEY = 'cretli.desktopAgentDefaults';

function readDesktopDefaults() {
  try {
    return JSON.parse(localStorage.getItem(DESKTOP_DEFAULTS_KEY) || '{}') || {};
  } catch { return {}; }
}

export function desktopDefaults(data) {
  const saved = readDesktopDefaults();
  return {
    level: data.requestedLevel === 'control' && saved.controlLevel === 'view' ? 'view' : undefined,
    minutes: (data.minutes || [5, 15, 30]).includes(saved.minutes) ? saved.minutes : undefined,
    actions: (data.actions || [50, 200, 500]).includes(saved.actions) ? saved.actions : undefined,
    keepAwake: saved.keepAwake !== false,
    chooseSource: saved.chooseSource === true,
    allMonitors: saved.allMonitors === true,
    wireframe: saved.wireframe === true,
  };
}

export function saveDesktopDefaults(data, choice) {
  try {
    const saved = readDesktopDefaults();
    // Keep unavailable fields unchanged. Project authorization is never a form default.
    localStorage.setItem(DESKTOP_DEFAULTS_KEY, JSON.stringify({
      controlLevel: data.requestedLevel === 'control' ? choice.level : saved?.controlLevel,
      minutes: choice.minutes,
      actions: choice.level === 'control' ? choice.actions : saved?.actions,
      keepAwake: data.canChooseSource ? choice.keepAwake : saved?.keepAwake,
      chooseSource: data.canChooseSource ? !!choice.chooseSource : saved?.chooseSource,
      allMonitors: data.canChooseSource ? !!choice.allMonitors : saved?.allMonitors,
      wireframe: data.canChooseSource ? !!choice.wireframe : saved?.wireframe,
    }));
  } catch { /* Storage is optional. */ }
}
