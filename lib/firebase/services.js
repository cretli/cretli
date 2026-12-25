import { validProjectId } from './project-id.js';

export function validServiceInput(input) {
  if (!validProjectId(input?.project)) return false;
  if (input.action === 'issues') {
    return typeof input.app === 'string' && /^1:\d{1,20}:(android|ios|web):[a-f0-9]{1,64}$/i.test(input.app);
  }
  return ['validate', 'send'].includes(input.action)
    && typeof input.token === 'string' && /^[A-Za-z0-9_:.-]{10,4096}$/.test(input.token)
    && typeof input.title === 'string' && !!input.title.trim() && input.title.length <= 100
    && typeof input.body === 'string' && !!input.body.trim() && input.body.length <= 500;
}

async function failure(response) {
  const error = (await response.json().catch(() => null))?.error;
  if (error?.details?.some(d => ['SERVICE_DISABLED', 'SERVICE_NOT_ACTIVATED'].includes(d.reason))) {
    return { state: 'apiDisabled' };
  }
  if ([401, 403].includes(response.status)) return { state: 'serviceDenied' };
  return { state: 'serviceFailed' };
}

export async function runService(access, input, request = fetch) {
  if (!validServiceInput(input)) return { state: 'invalid_request' };
  const { project, app, action, token, title, body } = input;
  const headers = { Authorization: `Bearer ${access}` };
  /** @type {RequestInit} */
  const options = { headers, redirect: 'error', signal: AbortSignal.timeout(15000) };
  if (action === 'issues') {
    const number = app.split(':')[1];
    const metadata = await request(`https://firebase.googleapis.com/v1beta1/projects/${project}`, options);
    if (!metadata.ok) return failure(metadata);
    if (String((await metadata.json()).projectNumber) !== number) return { state: 'invalid_request' };
    const url = new URL(`https://firebasecrashlytics.googleapis.com/v1alpha/projects/${number}/apps/${app}/reports/topIssues`);
    const now = Date.now();
    url.searchParams.set('filter.interval.start_time', new Date(now - 7 * 86400000).toISOString());
    url.searchParams.set('filter.interval.end_time', new Date(now).toISOString());
    url.searchParams.set('page_size', '10');
    const response = await request(url.href, { ...options, headers: { ...headers, 'x-goog-user-project': number } });
    if (!response.ok) return failure(response);
    const { groups = [] } = await response.json();
    return { state: 'report', issues: groups.slice(0, 10).map(({ issue, metrics }) => ({
      title: String(issue?.title || issue?.id || '—').slice(0, 240),
      type: String(issue?.errorType || '').slice(0, 32),
      events: metrics?.[0]?.eventsCount ?? 0, users: metrics?.[0]?.impactedUsersCount ?? 0,
    })) };
  }
  const response = await request(`https://fcm.googleapis.com/v1/projects/${project}/messages:send`, {
    ...options, method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ validate_only: action === 'validate', message: { token, notification: { title, body } } }),
  });
  if (!response.ok) return failure(response);
  return { state: action === 'validate' ? 'validated' : 'sent' };
}
