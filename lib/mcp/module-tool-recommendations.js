/** Advisory matches from a module's capabilities to already listed MCP tools. */
const TERMS = Object.freeze({
  android: ['android', 'emulator', 'adb', 'device'],
  web: ['browser', 'web', 'page'],
  backend: ['http', 'api', 'request', 'server'],
  dotnet: ['dotnet', 'csharp', 'build'],
  linux: ['linux', 'shell', 'terminal'],
  library: ['package', 'test', 'build'],
  firmware: ['serial', 'firmware', 'device'],
});

export function recommendModuleTools(module, catalog = []) {
  const terms = new Set((Array.isArray(module?.capabilities) ? module.capabilities : [])
    .flatMap((capability) => TERMS[String(capability).toLowerCase()] || []));
  if (!terms.size) return [];
  return (Array.isArray(catalog) ? catalog : [])
    .filter((tool) => {
      const description = `${tool?.name || ''} ${tool?.description || ''}`.toLowerCase();
      return [...terms].some((term) => description.includes(term));
    })
    .map((tool) => ({
      name: tool.name,
      deferred: tool?._meta?.['anthropic/alwaysLoad'] === false,
    }));
}
