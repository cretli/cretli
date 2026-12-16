/** Bind these examples to an explicit repository; no discovery or execution occurs here. */
export function platformProfiles(repoFolder) {
  const profiles = appId => [
    { id: 'build', label: 'Build', kind: 'build', operation: 'task', executionTarget: 'host', taskLabel: `${appId}: build` },
    { id: 'test', label: 'Test', kind: 'test', operation: 'task', executionTarget: 'host', taskLabel: `${appId}: test` },
    { id: 'start', label: 'Start', kind: 'run', operation: 'app', executionTarget: 'host', appId },
    { id: 'logs', label: 'Logs', kind: 'logs', operation: 'logs', executionTarget: 'host', appId },
  ];
  return { version: 1, modules: [
    { id: 'dotnet', name: '.NET service', repoFolder, relativePath: 'services/dotnet', languages: ['csharp'], platforms: ['dotnet', 'linux'], capabilities: ['dotnet', 'backend'], runProfiles: profiles('dotnet-service') },
    { id: 'linux', name: 'Linux worker', repoFolder, relativePath: 'services/linux', languages: ['cpp'], platforms: ['linux'], capabilities: ['linux'], runProfiles: profiles('linux-worker') },
  ] };
}

export const platformTasks = { version: '2.0.0', tasks: [
  { label: 'dotnet-service: build', type: 'process', command: 'dotnet', args: ['build'], options: { cwd: '${workspaceFolder}/services/dotnet' } },
  { label: 'dotnet-service: test', type: 'process', command: 'dotnet', args: ['test', '--no-build'], options: { cwd: '${workspaceFolder}/services/dotnet' } },
  { label: 'linux-worker: build', type: 'process', command: 'cmake', args: ['--build', 'build'], options: { cwd: '${workspaceFolder}/services/linux' } },
  { label: 'linux-worker: test', type: 'process', command: 'ctest', args: ['--test-dir', 'build'], options: { cwd: '${workspaceFolder}/services/linux' } },
] };
export const platformApps = { apps: [
  { id: 'dotnet-service', name: '.NET service', exposure: 'local', start: { command: 'dotnet', args: ['run', '--no-build'], cwd: 'services/dotnet' }, ports: [] },
  { id: 'linux-worker', name: 'Linux worker', exposure: 'local', start: { command: './build/worker', cwd: 'services/linux' }, ports: [] },
] };

export function mixedProject(repoFolder) {
  return { version: 1, modules: [
    { id: 'android', name: 'Android', repoFolder, relativePath: 'apps/android', languages: ['kotlin'], platforms: ['android'], capabilities: ['android'], runProfiles: [
      { id: 'simulation', label: 'Android fixture', kind: 'run', operation: 'app', appId: 'android-fixture', executionTarget: 'host' },
    ] },
    { id: 'web', name: 'Web panel', repoFolder, relativePath: 'apps/web', languages: ['typescript'], platforms: ['web'], capabilities: ['web'], runProfiles: [
      { id: 'start', label: 'Web fixture', kind: 'run', operation: 'app', appId: 'web-fixture', executionTarget: 'host' },
    ], web: { frontendAppId: 'web-fixture', route: '/', serviceAppIds: [], tasks: {} } },
    { id: 'sensor', name: 'ESP32 sensor', repoFolder, relativePath: 'firmware/esp32/sensor', languages: ['cpp'], platforms: ['esp32'], capabilities: ['firmware'], runProfiles: [
      { id: 'validate', label: 'Validate local release', kind: 'test', operation: 'esp32-dry-run', firmwareProject: 'sensor', executionTarget: 'simulation' },
      { id: 'build', label: 'Project firmware build', kind: 'build', operation: 'task', taskLabel: 'Sensor: build', executionTarget: 'host' },
    ] },
  ], scenarios: [{ id: 'mixed-dry-run', steps: [
    { id: 'web', moduleId: 'web', profileId: 'start', dependsOn: [] },
    { id: 'firmware', moduleId: 'sensor', profileId: 'validate', dependsOn: ['web'] },
    { id: 'android', moduleId: 'android', profileId: 'simulation', dependsOn: ['firmware', 'web'] },
  ] }] };
}
