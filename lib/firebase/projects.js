async function* pages(token, resource, request) {
  const url = new URL(`https://firebase.googleapis.com/v1beta1/${resource}?pageSize=100`);
  const signal = AbortSignal.timeout(12000);
  const seen = new Set();
  for (;;) {
    const response = await request(url.href, {
      headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal,
    });
    if (!response.ok) throw new Error('Firebase project listing failed');
    const page = await response.json();
    yield page;
    if (!page.nextPageToken) break;
    if (seen.has(page.nextPageToken)) throw new Error('Repeated Firebase page');
    seen.add(page.nextPageToken);
    url.searchParams.set('pageToken', page.nextPageToken);
  }
}

// Expose only the two fields needed by the settings picker.
export async function listProjects(token, request = fetch) {
  const projects = new Map();
  for await (const page of pages(token, 'projects', request)) {
    for (const { projectId, displayName } of page.results || []) {
      if (/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(projectId) && typeof projectId === 'string') {
        projects.set(projectId, { id: projectId, name: String(displayName || projectId) });
      }
    }
  }
  return [...projects.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export async function listApps(token, project, request = fetch) {
  const apps = [];
  for await (const page of pages(token, `projects/${project}:searchApps`, request)) {
    for (const app of page.apps || []) {
      if (!app.appId || app.state === 'DELETED') continue;
      apps.push({ id: app.appId, name: app.displayName || '', platform: app.platform, namespace: app.namespace || '' });
    }
  }
  return apps;
}
