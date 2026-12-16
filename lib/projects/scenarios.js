/** Bounded, ordered scenarios reference profiles; they never contain executable commands. */
export function normalizeScenarios(raw, modules, makeError) {
  const invalid = (field) => { throw makeError('projectInvalid', 400, field); };
  if (!Array.isArray(raw) || raw.length > 16) invalid('scenarios');
  const ids = new Set();
  return raw.map((scenario) => {
    if (!scenario || typeof scenario !== 'object' || Object.keys(scenario).some(k => !['id', 'steps'].includes(k))
      || typeof scenario.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(scenario.id) || ids.has(scenario.id)
      || !Array.isArray(scenario.steps) || !scenario.steps.length || scenario.steps.length > 32) invalid('scenarios');
    ids.add(scenario.id);
    const seen = new Set();
    const steps = scenario.steps.map(step => {
      if (!step || Object.keys(step).some(k => !['id', 'moduleId', 'profileId', 'dependsOn'].includes(k))
        || typeof step.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(step.id) || seen.has(step.id)) invalid('scenarios.steps');
      const module = modules.find(m => m.id === step.moduleId);
      const profile = module?.runProfiles.find(p => p.id === step.profileId);
      if (!profile || !['app', 'esp32-dry-run'].includes(profile.operation)) invalid('scenarios.steps.profileId');
      const dependsOn = step.dependsOn ?? [];
      if (!Array.isArray(dependsOn) || dependsOn.length > 32 || new Set(dependsOn).size !== dependsOn.length
        || dependsOn.some(id => !seen.has(id))) invalid('scenarios.steps.dependsOn');
      seen.add(step.id);
      return { id: step.id, moduleId: module.id, profileId: profile.id, dependsOn };
    });
    return { id: scenario.id, steps };
  });
}
