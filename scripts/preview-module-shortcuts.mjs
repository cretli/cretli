/** Isolated acceptance preview: no inherited credentials or production runtime. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-module-preview-'));
process.env = {
  PATH: process.env.PATH || '/usr/bin:/bin',
  CRETLI_DATA_DIR: runtime,
  PORT: '5198',
  CRETLI_BIND: '127.0.0.1',
  USE_HTTPS: '0',
};
const repo = path.join(runtime, 'fictional-project');
for (const root of [repo, path.join(runtime, 'work-a'), path.join(runtime, 'work-b')]) {
  for (const module of ['android', 'web', 'shared']) fs.mkdirSync(path.join(root, module), { recursive: true });
}
const { createProjectStore } = await import('../lib/projects/store.js');
const { saveSettings } = await import('../lib/persist/settings.js');
const { addChatAsync } = await import('../lib/persist/chats-persist.js');
const { setPassword } = await import('../lib/auth.js');
saveSettings({ workspaceFolder: repo });
createProjectStore().create({
  name: 'Odbiór skrótów modułów', workspaceId: 'ws-preview', workspaceFolders: [repo],
  moduleManifest: {
    version: 1, defaultModuleId: 'android', dismissedCandidates: [],
    modules: ['android', 'web', 'shared'].map(id => ({ id, name: id, repoFolder: repo, relativePath: id, capabilities: id === 'android' ? ['android'] : id === 'web' ? ['web'] : ['library'], runProfiles: [] })),
  },
});
for (const [index, harness] of ['codex', 'claude', 'opencode', 'openrouter', 'deepseek'].entries()) {
  await addChatAsync(`preview-${harness}`, `Odbiór ${harness}`, '', repo, undefined, {
    id: `preview-${harness}`, agentTransport: harness, credentialProfileId: 'fictional-preview',
    workspaceId: 'ws-preview', moduleId: index % 2 ? 'web' : 'android',
    executionFolder: path.join(runtime, index % 2 ? 'work-b' : 'work-a'),
  });
}
setPassword('module-preview-only');
console.log(`Preview: http://localhost:5198/chat?chat=preview-codex\nHasło wyłącznie tego fikcyjnego preview: module-preview-only\nRuntime: ${runtime}`);
if (process.argv.includes('--prepare-only')) process.exit(0);
await import('../server.js');
