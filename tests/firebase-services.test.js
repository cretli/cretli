import './helpers/isolated-data-dir.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runService } from '../lib/firebase/services.js';
import { registerFirebaseRoutes } from '../lib/firebase/routes.js';

const project = 'my-project';
const message = { project, token: 'example-device-token', title: 'Sample', body: 'Hello' };
const report = { project, action: 'issues', app: '1:123:android:abcdef' };

test('Crashlytics checks the project number and only returns aggregate issue fields', async () => {
  let calls = 0;
  const request = async url => {
    if (++calls === 1) return Response.json({ projectNumber: '123' });
    const parsed = new URL(url);
    assert.equal(parsed.pathname, '/v1alpha/projects/123/apps/1:123:android:abcdef/reports/topIssues');
    const time = part => Date.parse(parsed.searchParams.get('filter.interval.' + part + '_time'));
    assert.equal(time('end') - time('start'), 7 * 86400000);
    return Response.json({ groups: [{ issue: { title: 'Sample', errorType: 'FATAL', sampleEvent: 'private' },
      metrics: [{ eventsCount: 7, impactedUsersCount: 3 }] }] });
  };
  assert.deepEqual(await runService('test', report, request), {
    state: 'report', issues: [{ title: 'Sample', type: 'FATAL', events: 7, users: 3 }],
  });
  assert.equal((await runService('test', report, async () => Response.json({ projectNumber: '456' }))).state, 'invalid_request');
  assert.equal((await runService('test', { ...report, app: '../bad' }, request)).state, 'invalid_request');
  assert.equal(calls, 2);
});

test('FCM validates separately, excludes arbitrary payload fields and suppresses provider errors', async () => {
  for (const action of ['validate', 'send']) {
    const result = await runService('test', { ...message, action, topic: 'all' }, async (url, opts) => {
      assert.equal(url, 'https://fcm.googleapis.com/v1/projects/my-project/messages:send');
      assert.deepEqual(JSON.parse(opts.body), { validate_only: action === 'validate',
        message: { token: message.token, notification: { title: 'Sample', body: 'Hello' } } });
      return Response.json({});
    });
    assert.equal(result.state, action === 'validate' ? 'validated' : 'sent');
  }
  assert.deepEqual(await runService('test', { ...message, action: 'validate' }, async () =>
    Response.json({ error: { message: 'private', details: [{ reason: 'SERVICE_DISABLED' }] } }, { status: 403 })),
  { state: 'apiDisabled' });
});

test('sending requires owner, same chat and validated content, and consumes confirmation once', async () => {
  let route, sends = 0;
  registerFirebaseRoutes({ get() {}, put() {}, post(path, handler) {
    if (path.includes('/service/')) route = handler;
  } }, {
    isOwner: req => req.owner, getChat: () => ({}),
    login: { service: async ({ action }) => {
      if (action === 'validate') return { state: 'validated' };
      sends++;
      return { state: 'sent' };
    } },
  });
  const call = (body, chatId = 'chat', owner = true) => route({ body, owner, params: { chatId } },
    { setHeader() {}, status() { return this; }, json: value => value });
  const { confirmation } = await call({ ...message, action: 'validate' });
  assert.ok(confirmation);
  const input = { ...message, action: 'send', confirmation };
  assert.equal((await call(input, 'chat', false)).state, 'forbidden');
  assert.equal((await call(input, 'other')).state, 'verifyMessage');
  for (const key of ['project', 'token', 'title', 'body']) {
    assert.equal((await call({ ...input, [key]: input[key] + 'x' })).state, 'verifyMessage');
  }
  const results = await Promise.all([call(input), call(input)]);
  assert.deepEqual(results.map(r => r.state).sort(), ['sent', 'verifyMessage']);
  assert.equal(sends, 1);
});
