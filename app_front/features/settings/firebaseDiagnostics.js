export function configStatus(config, project, apps) {
  if (!project) return '';
  if (config.project !== project) return 'otherProject';
  if (!config.clients.length) return 'sameProject';
  if (config.applicationId && !config.clients.some(c => c.namespace === config.applicationId)) return 'gradleMismatch';
  if (!Array.isArray(apps)) return '';
  for (const client of config.clients) {
    const app = apps.find(a => a.platform === 'ANDROID' && a.id === client.id);
    if (!app) return 'missingApp';
    if (app.namespace !== client.namespace) return 'packageMismatch';
  }
  return 'matched';
}
