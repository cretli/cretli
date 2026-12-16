import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ISOLATED_DATA_DIR as dataDir } from './helpers/isolated-data-dir.js';
import { registerSettingsRoutes } from '../lib/routes/settings-routes.js';
import { resolveCommunicationLanguage, invalidateCommunicationLanguageCache } from '../lib/communication-language.js';

const handlers = new Map();
const app = {
  get(route, fn) { handlers.set(`GET ${route}`, fn); },
  put(route, fn) { handlers.set(`PUT ${route}`, fn); },
  patch(route, fn) { handlers.set(`PATCH ${route}`, fn); },
  post(route, fn) { handlers.set(`POST ${route}`, fn); },
};
registerSettingsRoutes(app, {
  port: 0, useHttps: false, serverInstanceToken: 'test', frontHotFallbackEnabled: false,
  getLanHost: () => null, getConfiguredWorkspaceSelection: () => ({ workspaceFile: '', workspaceFolder: '' }),
  isSessionSyncEnabled: () => false,
});
function callPut(body) {
  return new Promise((resolve) => handlers.get('PUT /api/settings/language')({ body }, {
    status(code) { this.statusCode = code; return this; },
    json(value) { resolve({ status: this.statusCode || 200, body: value }); },
  }));
}

test('PUT /api/settings/language invalidates cached communication language', async () => {
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ uiLanguage: 'en' }));
  invalidateCommunicationLanguageCache();
  assert.equal(resolveCommunicationLanguage(), 'en');
  const response = await callPut({ uiLanguage: 'pl' });
  assert.equal(response.status, 200);
  assert.equal(resolveCommunicationLanguage(), 'pl');
});
