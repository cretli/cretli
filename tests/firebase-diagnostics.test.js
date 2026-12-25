import './helpers/isolated-data-dir.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detectFirebase } from '../lib/firebase/detect.js';
import { listApps } from '../lib/firebase/projects.js';
import { configStatus } from '../app_front/features/settings/firebaseDiagnostics.js';
import { registerFirebaseRoutes } from '../lib/firebase/routes.js';

const project = 'my-project';
const client = { id: '1:123:android:abc123', namespace: 'com.example.sample' };
const app = { ...client, platform: 'ANDROID' };
function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'firebase-detect-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  function write(file, value) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), typeof value === 'string' ? value : JSON.stringify(value));
  }
  write('app/src/debug/google-services.json', {
    project_info: { project_id: project },
    client: [{ client_info: { mobilesdk_app_id: client.id, android_client_info: { package_name: client.namespace } },
      api_key: [{ current_key: 'private-test-value' }] }],
  });
  return { root, write };
}

test('detects an Android variant and Gradle ID, omits keys and skips links and dependencies', async t => {
  const { root, write } = setup(t);
  write('.firebaserc', { projects: { default: project, staging: 'other-project' } });
  write('app/build.gradle.kts', 'applicationId = "com.example.sample"');
  write('node_modules/.firebaserc', { projects: { default: 'ignored-project' } });
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(root, 'linked'), 'junction');
  const data = await detectFirebase(root);
  assert.equal(data.suggestion, project);
  assert.equal(data.configs.length, 2);
  assert.doesNotMatch(JSON.stringify(data), /private-test-value|ignored-project/);
  const local = data.configs.find(c => c.clients.length);
  assert.equal(local.applicationId, client.namespace);
  assert.equal(configStatus(local, project, [app]), 'matched');
  assert.equal(configStatus(local, project, null), '');
  assert.equal(configStatus(local, project, []), 'missingApp');
  assert.equal(configStatus(local, project, [{ ...app, namespace: 'com.example.other' }]), 'packageMismatch');
  assert.equal(configStatus(local, 'other-project', [app]), 'otherProject');
  assert.equal(configStatus({ ...local, applicationId: 'com.example.other' }, project, [app]), 'gradleMismatch');
});

test('conflicting or unreadable configuration leaves selection to the owner', async t => {
  const { root, write } = setup(t);
  write('.firebaserc', { projects: { default: 'other-project' } });
  assert.equal((await detectFirebase(root)).suggestion, '');
  write('.firebaserc', '{');
  const result = await detectFirebase(root);
  assert.equal(result.suggestion, '');
  assert.deepEqual(result.errors, ['.firebaserc']);
});

test('Firebase lists all three platforms across pages without exposing key metadata', async () => {
  const platforms = ['ANDROID', 'IOS', 'WEB'];
  let i = 0;
  const apps = await listApps('test', project, async url => {
    assert.equal(new URL(url).pathname, '/v1beta1/projects/my-project:searchApps');
    const platform = platforms[i++];
    return { ok: true, json: async () => ({
      apps: [{ platform, appId: String(i), apiKeyId: 'private-test-value' }],
      nextPageToken: i < platforms.length ? String(i) : '',
    }) };
  });
  assert.deepEqual(apps.map(a => a.platform), platforms);
  assert.doesNotMatch(JSON.stringify(apps), /private-test-value/);
});

test('diagnostics use only the owner chat folder and reject malformed app requests', async t => {
  const { root } = setup(t);
  const routes = {};
  registerFirebaseRoutes({ get: (url, fn) => { routes[url] = fn; }, post() {}, put() {} }, {
    getChat: () => ({ workspaceFolder: root, workspaceId: 'test' }), isOwner: req => req.owner,
    login: { status: () => ({ state: 'idle' }), apps: async id => { assert.equal(id, project); return [app]; } },
  });
  const call = (query, owner = true) => routes['/api/firebase/login/:chatId']({
    method: 'GET', owner, params: { chatId: 'chat' }, query,
  }, { setHeader() {}, status(code) { return { json: () => code }; }, json: data => data });
  assert.equal(await call({ detect: '1' }, false), 403);
  assert.equal((await call({})).services, true);
  assert.equal(await call({ apps: '../bad' }), 400);
  assert.equal((await call({ detect: '1', workspaceFolder: '/' })).local.suggestion, project);
  assert.deepEqual((await call({ apps: project })).apps, [app]);
});
