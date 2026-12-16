/** UI destinations suggested by a module's declared capabilities. */
const PANELS = Object.freeze({
  android: ['devices', 'terminal'],
  web: ['browser', 'files'],
  firmware: ['devices', 'terminal'],
  backend: ['apps', 'terminal'],
  dotnet: ['terminal', 'files'],
  linux: ['terminal', 'files'],
  library: ['files', 'terminal'],
});

export function moduleShortcutPanels(module) {
  return [...new Set((Array.isArray(module?.capabilities) ? module.capabilities : [])
    .flatMap((capability) => PANELS[String(capability).toLowerCase()] || []))];
}
