// Run the pinned CLI in isolation. Never load workspace packages or pass a code in argv.
import { createRequire } from 'node:module';
import { once } from 'node:events';
import path from 'node:path';
import { connectAccount } from './account.js';

import { listApps, listProjects } from './projects.js';

import { runService } from './services.js';

let result;
let projects;
let apps;
let email = '';
async function login() {
  const require = createRequire(path.join(process.cwd(), 'package.json'));
  const root = path.join(process.cwd(), 'node_modules/firebase-tools');
  if (require(path.join(root, 'package.json')).version !== '16.0.1') return 'cli_unavailable';
  const auth = require(path.join(root, 'lib/auth.js'));
  const [, , project, mode] = process.argv;
  if (['inspect', 'projects', 'apps', 'service'].includes(mode)) {
    const input = mode === 'service' ? (await once(process, 'message'))[0] : null;
    const account = auth.getGlobalDefaultAccount();
    email = account?.user?.email || '';
    if (email && mode !== 'inspect') {
      const refresh = account.tokens?.refresh_token;
      const current = refresh && await auth.getAccessToken(refresh, []).catch(() => null);
      if (current?.access_token && current.access_token !== refresh) {
        if (mode === 'service') result = await runService(current.access_token, input);
        else if (mode === 'apps') apps = await listApps(current.access_token, project).catch(() => null);
        else projects = await listProjects(current.access_token).catch(() => null);
      }
    }
    return email ? 'configured' : 'signed_out';
  }
  async function check(token) {
    const response = await fetch(`https://firebase.googleapis.com/v1beta1/projects/${project}`, {
      headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(15000),
    });
    if (response.status === 401 || response.status === 403 || response.status === 404) return false;
    if (!response.ok) throw new Error();
    return (await response.json()).projectId === project;
  }

  const state = await connectAccount(auth, check, async prompt => {
    process.send(prompt);
    const [code] = await once(process, 'message');
    return code;
  }, mode);
  if (state === 'ready') email = auth.getGlobalDefaultAccount()?.user?.email || '';
  return state;
}

process.on('disconnect', () => process.exit(1));
login().catch(error => error?.code === 'MODULE_NOT_FOUND' ? 'cli_unavailable' : 'failed').then(state => process.send({ state, email, projects, apps, result }, () => process.exit(0)));
