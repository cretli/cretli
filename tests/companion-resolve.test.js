import { ISOLATED_DATA_DIR } from './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { budgetMs } from './helpers/time-budget.js';

const { normalizeTriggers, urlMatchesPattern, screenMatchesPattern, canonicalUrlPattern } = await import('../lib/projects/triggers.js');
const { normalizeProjectInput } = await import('../lib/projects/validate.js');
const { resolveCompanionContext } = await import('../lib/companion/companion-resolve.js');
const devices = await import('../lib/companion/companion-devices.js');
const routes = await import('../lib/routes/companion-routes.js');

const invalid = (field) => { throw Object.assign(new Error('invalid'), { field }); };

test('triggers: valid input is normalised', () => {
  const out = normalizeTriggers({
    packages: ['com.acme.app', 'com.acme.app'],
    urls: ['https://Shop.Example.com/admin/', '*.example.com', 'localhost:3000/app/*'],
    screens: [{ pattern: '/cart*', note: 'src/cart/' }, { pattern: 'Checkout' }],
  }, invalid);
  assert.deepEqual(out.packages, ['com.acme.app']);
  assert.deepEqual(out.urls, ['shop.example.com/admin', '*.example.com', 'localhost:3000/app/*']);
  assert.deepEqual(out.screens, [{ pattern: '/cart*', note: 'src/cart/' }, { pattern: 'Checkout', note: '' }]);
  assert.deepEqual(normalizeTriggers(undefined, invalid), { packages: [], urls: [], screens: [] });
});

test('triggers: invalid input names the field', () => {
  assert.throws(() => normalizeTriggers({ packages: ['not a package'] }, invalid), { field: 'triggers.packages[0]' });
  assert.throws(() => normalizeTriggers({ urls: ['exa mple.com'] }, invalid), { field: 'triggers.urls[0]' });
  assert.throws(() => normalizeTriggers({ screens: [{ pattern: '' }] }, invalid), { field: 'triggers.screens[0].pattern' });
  assert.throws(() => normalizeTriggers({ screens: [{ pattern: 'x', extra: 1 }] }, invalid), { field: 'triggers.screens[0].extra' });
  assert.throws(() => normalizeTriggers({ other: [] }, invalid), { field: 'triggers.other' });
  assert.throws(() => normalizeTriggers([], invalid), { field: 'triggers' });
});

test('project registry accepts triggers and keeps them on the record', () => {
  const project = normalizeProjectInput({ name: 'Acme', triggers: { packages: ['com.acme.app'] } });
  assert.deepEqual(project.triggers.packages, ['com.acme.app']);
  assert.deepEqual(normalizeProjectInput({ name: 'Plain' }).triggers, { packages: [], urls: [], screens: [] });
  assert.throws(() => normalizeProjectInput({ name: 'Bad', triggers: { urls: ['%%%'] } }), { code: 'projectInvalid' });
});

test('url patterns: host, wildcard subdomains, ports and paths', () => {
  assert.equal(canonicalUrlPattern('HTTPS://Example.com/Shop/'), 'example.com/Shop');
  assert.equal(urlMatchesPattern('example.com', 'https://example.com/anything?q=1'), true);
  assert.equal(urlMatchesPattern('example.com', 'https://evil-example.com/'), false);
  assert.equal(urlMatchesPattern('example.com', 'https://example.com.evil.net/'), false);
  assert.equal(urlMatchesPattern('*.example.com', 'https://shop.example.com/'), true);
  assert.equal(urlMatchesPattern('*.example.com', 'https://example.com/'), true);
  assert.equal(urlMatchesPattern('*.example.com', 'https://notexample.com/'), false);
  assert.equal(urlMatchesPattern('example.com/admin', 'https://example.com/admin/'), true);
  assert.equal(urlMatchesPattern('example.com/admin', 'https://example.com/admin/users'), false);
  assert.equal(urlMatchesPattern('example.com/admin*', 'https://example.com/admin/users'), true);
  assert.equal(urlMatchesPattern('localhost:3000', 'http://localhost:3000/x'), true);
  assert.equal(urlMatchesPattern('localhost:3000', 'http://localhost:4000/x'), false);
  assert.equal(urlMatchesPattern('example.com', 'javascript:alert(1)'), false);
});

test('screen patterns match the screen name or the URL path', () => {
  assert.equal(screenMatchesPattern('Cart*', { screen: 'CartFragment' }), true);
  assert.equal(screenMatchesPattern('/cart*', { url: 'https://example.com/cart/items' }), true);
  assert.equal(screenMatchesPattern('/cart*', { url: 'https://example.com/checkout' }), false);
});

const settings = {
  workspaces: [{ id: 'cretli:ws:acme', kind: 'folders' }, { id: 'cretli:ws:shop', kind: 'folders' }],
  workspaceSidebarConfig: {
    'cretli:ws:acme': { folders: { '/work/acme': { enabled: true } } },
    'cretli:ws:shop': { folders: { '/work/shop': { enabled: true } } },
  },
};
const projects = [
  { id: 'p-web', name: 'Acme web', workspaceFolders: ['/work/acme'], triggers: { packages: [], urls: ['example.com'], screens: [] } },
  {
    id: 'p-shop', name: 'Shop', workspaceFolders: ['/work/shop'],
    triggers: { packages: ['com.acme.shop'], urls: ['example.com/shop*'], screens: [{ pattern: '/shop/cart*', note: 'src/cart/' }, { pattern: '/shop*', note: 'shop root' }] },
  },
  { id: 'p-none', name: 'No triggers', workspaceFolders: ['/work/none'] },
];

test('resolver: package beats URL, longer URL pattern wins, screen hint is most specific', () => {
  const byPackage = resolveCompanionContext({ projects, settings, context: { packageName: 'com.acme.shop' } });
  assert.equal(byPackage[0].projectId, 'p-shop');
  assert.equal(byPackage[0].match, 'package');
  assert.equal(byPackage[0].workspaceId, 'cretli:ws:shop');

  const byUrl = resolveCompanionContext({ projects, settings, context: { url: 'https://example.com/shop/cart/1' } });
  assert.deepEqual(byUrl.map((m) => m.projectId), ['p-shop', 'p-web']);
  assert.equal(byUrl[0].screenNote, 'src/cart/');

  const generic = resolveCompanionContext({ projects, settings, context: { url: 'https://example.com/about' } });
  assert.deepEqual(generic.map((m) => m.projectId), ['p-web']);
  assert.equal(generic[0].screenNote, '');

  assert.deepEqual(resolveCompanionContext({ projects, settings, context: { url: 'https://other.org/' } }), []);
});

test('resolver: a folder in no registered workspace yields an empty workspace id', () => {
  const lone = [{ id: 'x', name: 'X', workspaceFolders: ['/elsewhere'], triggers: { packages: ['com.x.app'] } }];
  const [match] = resolveCompanionContext({ projects: lone, settings, context: { packageName: 'com.x.app' } });
  assert.equal(match.workspaceId, '');
});

test('routes: resolve endpoint and reports routed by the matched project', async () => {
  const homes = {
    'cretli:ws:acme': fs.mkdtempSync(path.join(ISOLATED_DATA_DIR, 'acme-')),
    'cretli:ws:shop': fs.mkdtempSync(path.join(ISOLATED_DATA_DIR, 'shop-')),
  };
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    const auth = String(req.headers.authorization || '');
    if (auth.startsWith('Bearer ')) req.companionDevice = devices.verifyCompanionDeviceToken(auth.slice(7));
    next();
  });
  routes.registerCompanionRoutes(app, {
    dataDir: ISOLATED_DATA_DIR,
    readSettings: () => settings,
    listProjects: () => projects,
    resolveTodoHome: ({ workspaceId }) => (homes[workspaceId] ? { ok: true, workspaceId, homeFolder: homes[workspaceId] } : { ok: false }),
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const { code } = devices.createCompanionPairingCode();
    const { token } = devices.pairCompanionDevice({ code, name: 'Resolver phone' });
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

    const resolved = await (await fetch(`${base}/api/companion/resolve?url=${encodeURIComponent('https://example.com/shop/cart')}`, { headers })).json();
    assert.equal(resolved.best.projectId, 'p-shop');
    assert.equal(resolved.best.screenNote, 'src/cart/');
    assert.equal(resolved.matches.length, 2);

    // No workspaceId: the best match picks the workspace and the body names the project.
    const routed = await (await fetch(`${base}/api/companion/reports`, {
      method: 'POST', headers,
      body: JSON.stringify({ text: 'Cart total is wrong', context: { url: 'https://example.com/shop/cart' } }),
    })).json();
    assert.equal(routed.ok, true, JSON.stringify(routed));
    assert.equal(routed.workspaceId, 'cretli:ws:shop');
    assert.equal(routed.projectName, 'Shop');

    // An explicit workspace wins over the match.
    const explicit = await (await fetch(`${base}/api/companion/reports`, {
      method: 'POST', headers,
      body: JSON.stringify({ workspaceId: 'cretli:ws:acme', text: 'x', context: { url: 'https://example.com/shop/cart' } }),
    })).json();
    assert.equal(explicit.workspaceId, 'cretli:ws:acme');
    assert.equal(explicit.projectId, 'p-web');

    // Nothing matches and no workspace given.
    const none = await fetch(`${base}/api/companion/reports`, {
      method: 'POST', headers, body: JSON.stringify({ text: 'x', context: { url: 'https://other.org/' } }),
    });
    assert.equal(none.status, 400);
    assert.equal((await none.json()).code, 'workspace-required');

    const body = routes.buildCompanionReportBody('t', { packageName: '', url: 'https://example.com/shop/cart', screen: '', title: '' }, 'P', {
      projectName: 'Shop', match: 'url', pattern: 'example.com/shop*', screenNote: 'src/cart/',
    });
    assert.match(body, /Project: Shop \(matched by url `example\.com\/shop\*`\)/);
    assert.match(body, /Screen hint: src\/cart\//);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('project dialog draft round-trips triggers', async () => {
  const { toDraft, fromDraft, linesToScreens, screensToLines } = await import('../app_front/features/projects/projectDraft.js');
  const project = {
    id: 'p', name: 'Shop', slug: 'shop', notes: '', workspaceFolders: ['/work/shop'], environments: [],
    triggers: { packages: ['com.acme.shop'], urls: ['example.com/shop*'], screens: [{ pattern: '/cart*', note: 'src/cart/' }, { pattern: 'Home', note: '' }] },
  };
  const draft = toDraft(project);
  assert.equal(draft.triggerScreens, '/cart* => src/cart/\nHome');
  assert.deepEqual(fromDraft(draft).triggers, project.triggers);
  assert.deepEqual(toDraft({}).triggerPackages, '');
  assert.deepEqual(linesToScreens('  a => b \n\n => orphan\nplain'), [{ pattern: 'a', note: 'b' }, { pattern: '', note: 'orphan' }, { pattern: 'plain', note: '' }]);
  assert.equal(screensToLines(null), '');
});

// ---- Review round 1 regressions (F1-F7) -------------------------------------

test('F1/F3: ties across workspaces and a best match without a workspace are not routed', async () => {
  const { pickCompanionWinner } = await import('../lib/companion/companion-resolve.js');
  const twins = [
    { id: 'a', name: 'A', workspaceFolders: ['/work/acme'], triggers: { packages: ['com.acme.app'] } },
    { id: 'b', name: 'B', workspaceFolders: ['/work/shop'], triggers: { packages: ['com.acme.app'] } },
  ];
  const tie = resolveCompanionContext({ projects: twins, settings, context: { packageName: 'com.acme.app' } });
  assert.deepEqual(pickCompanionWinner(tie), { winner: null, reason: 'ambiguous' });

  const sameWorkspace = [twins[0], { ...twins[1], workspaceFolders: ['/work/acme'] }];
  const same = resolveCompanionContext({ projects: sameWorkspace, settings, context: { packageName: 'com.acme.app' } });
  assert.equal(pickCompanionWinner(same).winner.projectId, 'a');

  const orphanBest = [
    { id: 'pkg', name: 'Pkg', workspaceFolders: ['/nowhere'], triggers: { packages: ['com.acme.app'] } },
    { id: 'web', name: 'Web', workspaceFolders: ['/work/acme'], triggers: { urls: ['example.com'] } },
  ];
  const ranked = resolveCompanionContext({ projects: orphanBest, settings, context: { packageName: 'com.acme.app', url: 'https://example.com/' } });
  assert.equal(ranked[0].projectId, 'pkg');
  assert.deepEqual(pickCompanionWinner(ranked), { winner: null, reason: 'no-workspace' });
  assert.deepEqual(pickCompanionWinner([]), { winner: null, reason: 'no-match' });
});

test('F2: wildcard matching stays fast on hostile patterns', async () => {
  const { wildcardMatch } = await import('../lib/projects/triggers.js');
  const pattern = `/${'*a'.repeat(8)}b`;
  const text = `/${'a'.repeat(5000)}`;
  const started = process.hrtime.bigint();
  assert.equal(wildcardMatch(pattern, text), false);
  assert.equal(urlMatchesPattern(`example.com${pattern}`, `https://example.com${text}`), false);
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(ms < budgetMs(500), `matching took ${ms} ms`);
  assert.equal(wildcardMatch('/a*b*c', '/axxbyyc'), true);
  assert.equal(wildcardMatch('*', ''), true);
  assert.equal(wildcardMatch('/a*', '/b'), false);
  assert.throws(() => normalizeTriggers({ urls: [`example.com/${'*'.repeat(9)}`] }, invalid), { field: 'triggers.urls[0]' });
  assert.throws(() => normalizeTriggers({ screens: [{ pattern: '*'.repeat(9) }] }, invalid), { field: 'triggers.screens[0].pattern' });
});

test('F4: URL paths are case-sensitive, hosts and screen names are not', () => {
  assert.equal(urlMatchesPattern('example.com/Admin', 'https://example.com/admin'), false);
  assert.equal(urlMatchesPattern('example.com/Admin', 'https://EXAMPLE.com/Admin'), true);
  assert.equal(screenMatchesPattern('cart*', { screen: 'CartFragment' }), true);
  assert.equal(screenMatchesPattern('/Cart*', { url: 'https://example.com/cart' }), false);
});

test('F5: patterns and page URLs share one canonical form', () => {
  assert.equal(canonicalUrlPattern('https://example.com:443/app'), 'example.com/app');
  assert.equal(urlMatchesPattern(canonicalUrlPattern('https://example.com:443/app'), 'https://example.com/app'), true);
  assert.equal(canonicalUrlPattern('http://example.com:80/'), 'example.com');
  assert.equal(canonicalUrlPattern('example.com.'), 'example.com');
  assert.equal(urlMatchesPattern('example.com', 'https://example.com./x'), true);
  assert.equal(canonicalUrlPattern('https://zażółć.pl/x'), 'xn--za-6ja4f8n1l.pl/x');
  assert.equal(urlMatchesPattern('xn--za-6ja4f8n1l.pl', 'https://zażółć.pl/'), true);
  assert.equal(canonicalUrlPattern('example.com/sklep/zażółć'), 'example.com/sklep/za%C5%BC%C3%B3%C5%82%C4%87');
  assert.equal(urlMatchesPattern(canonicalUrlPattern('example.com/sklep/zażółć'), 'https://example.com/sklep/zażółć'), true);
  assert.equal(urlMatchesPattern('localhost:3000', 'http://localhost:3000/'), true);
  assert.equal(urlMatchesPattern('example.com', 'https://example.com:8443/'), false);
  for (const bad of ['example.com/?q=1', 'example.com/#x', 'ftp://example.com', 'u:p@example.com', 'example.com:99999', 'ex*ample.com', 'a..b']) {
    assert.equal(canonicalUrlPattern(bad), '', bad);
  }
});

test('F6: secrets in URL triggers are refused', () => {
  assert.throws(
    () => normalizeProjectInput({ name: 'Leak', triggers: { urls: ['example.com/reset/password=hunter2hunter2'] } }),
    { code: 'projectSecretRejected' },
  );
});

test('F7: screen patterns cannot contain the editor separator', () => {
  assert.throws(() => normalizeTriggers({ screens: [{ pattern: 'A=>B' }] }, invalid), { field: 'triggers.screens[0].pattern' });
});

test('routes: an ambiguous match answers 409 with the candidates', async () => {
  const twins = [
    { id: 'a', name: 'A', workspaceFolders: ['/work/acme'], triggers: { packages: ['com.acme.app'] } },
    { id: 'b', name: 'B', workspaceFolders: ['/work/shop'], triggers: { packages: ['com.acme.app'] } },
  ];
  const home = fs.mkdtempSync(path.join(ISOLATED_DATA_DIR, 'tie-'));
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const auth = String(req.headers.authorization || '');
    if (auth.startsWith('Bearer ')) req.companionDevice = devices.verifyCompanionDeviceToken(auth.slice(7));
    next();
  });
  routes.registerCompanionRoutes(app, {
    dataDir: ISOLATED_DATA_DIR,
    readSettings: () => settings,
    listProjects: () => twins,
    resolveTodoHome: ({ workspaceId }) => ({ ok: true, workspaceId, homeFolder: home }),
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const { code } = devices.createCompanionPairingCode();
    const { token } = devices.pairCompanionDevice({ code, name: 'Tie phone' });
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const resolved = await (await fetch(`${base}/api/companion/resolve?packageName=com.acme.app`, { headers })).json();
    assert.equal(resolved.best, null);
    assert.equal(resolved.reason, 'ambiguous');
    assert.equal(resolved.matches.length, 2);
    const report = await fetch(`${base}/api/companion/reports`, {
      method: 'POST', headers, body: JSON.stringify({ text: 'x', context: { packageName: 'com.acme.app' } }),
    });
    assert.equal(report.status, 409);
    const json = await report.json();
    assert.equal(json.code, 'project-ambiguous');
    assert.deepEqual(json.matches.map((m) => m.projectId), ['a', 'b']);
    // The user picks: an explicit workspace resolves the tie.
    const picked = await (await fetch(`${base}/api/companion/reports`, {
      method: 'POST', headers, body: JSON.stringify({ workspaceId: 'cretli:ws:shop', text: 'x', context: { packageName: 'com.acme.app' } }),
    })).json();
    assert.equal(picked.projectId, 'b');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});


test('scheme-free default ports and exact host tie preference', () => {
  assert.equal(canonicalUrlPattern('localhost:80'), 'localhost');
  assert.equal(urlMatchesPattern(canonicalUrlPattern('localhost:80'), 'http://localhost/'), true);
  assert.equal(canonicalUrlPattern('https://localhost:80'), 'https://localhost:80');
  const matches = resolveCompanionContext({
    projects: [
      { id: 'wild', triggers: { urls: ['*.acme.io'] } },
      { id: 'exact', triggers: { urls: ['a.acme.io'] } },
    ], settings: {}, context: { url: 'https://a.acme.io/' },
  });
  assert.equal(matches[0].projectId, 'exact');
  assert.ok(matches[0].score > matches[1].score);
});

test('empty screen pattern survives the draft and exposes a translated form warning', async () => {
  const { toDraft, fromDraft } = await import('../app_front/features/projects/projectDraft.js');
  const draft = toDraft({});
  draft.triggerScreens = ' => orphan';
  assert.deepEqual(fromDraft(draft).triggers.screens, [{ pattern: '', note: 'orphan' }]);
  assert.throws(() => normalizeTriggers(fromDraft(draft).triggers, invalid), { field: 'triggers.screens[0].pattern' });
  const panel = fs.readFileSync(new URL('../app_front/features/projects/projectsPanel.js', import.meta.url), 'utf8');
  assert.match(panel, /linesToScreens\(d.triggerScreens\)\.some\(\(entry\) => !entry.pattern\)/);
  assert.match(panel, /role="alert">\$\{t\('projects.triggerScreensEmptyPattern'\)\}/);
});


test('URL port normalization survives repeated project saves and draft round trips', async () => {
  const { toDraft, fromDraft } = await import('../app_front/features/projects/projectDraft.js');
  for (const [input, canonical, matches, misses] of [
    ['localhost:80', 'localhost', ['http://localhost/', 'https://localhost/'], ['https://localhost:80/']],
    ['localhost:443', 'localhost', ['http://localhost/', 'https://localhost/'], ['http://localhost:443/']],
    ['http://localhost:80', 'localhost', ['http://localhost/'], ['https://localhost:80/']],
    ['https://localhost:443', 'localhost', ['https://localhost/'], ['http://localhost:443/']],
    ['https://localhost:80/app/', 'https://localhost:80/app', ['https://localhost:80/app'], ['http://localhost/app', 'https://localhost/app']],
    ['http://localhost:443/app', 'http://localhost:443/app', ['http://localhost:443/app'], ['https://localhost/app']],
    ['localhost:3000', 'localhost:3000', ['http://localhost:3000/', 'https://localhost:3000/'], ['http://localhost/']],
    ['https://*.example.com:80/app/*', 'https://*.example.com:80/app/*', ['https://a.example.com:80/app/cart'], ['http://a.example.com/app/cart']],
  ]) {
    assert.equal(canonicalUrlPattern(input), canonical, input);
    assert.equal(canonicalUrlPattern(canonical), canonical, `idempotent: ${input}`);
    let triggers = normalizeTriggers({ urls: [input] }, invalid);
    for (let save = 0; save < 3; save += 1) {
      triggers = normalizeTriggers(fromDraft(toDraft({ triggers })).triggers, invalid);
      assert.deepEqual(triggers.urls, [canonical], `saved: ${input}`);
      for (const url of matches) assert.equal(urlMatchesPattern(triggers.urls[0], url), true, `${input}: ${url}`);
      for (const url of misses) assert.equal(urlMatchesPattern(triggers.urls[0], url), false, `${input}: ${url}`);
    }
  }
});

test('routes: the workspace list carries icons, route keys and sites, and serves icon files', async () => {
  const icon = `${'a'.repeat(24)}.png`;
  fs.mkdirSync(path.join(ISOLATED_DATA_DIR, 'workspace-icons'), { recursive: true });
  fs.writeFileSync(path.join(ISOLATED_DATA_DIR, 'workspace-icons', icon), 'picture');
  const listed = {
    workspaces: ['big', 'fade', 'one', 'two'].map((id) => ({ id: `cretli:ws:${id}`, kind: 'folders', label: `Label ${id}` })),
    workspaceSidebarConfig: {
      'cretli:ws:big': { icon: `img:${icon}`, folders: { '/www/tools': { enabled: true }, '/www/shop.example.com': { enabled: true }, '/www/example.com': { enabled: true } } },
      'cretli:ws:fade': { label: 'Fade', icon: '🧵', color: 'teal', folders: { '/www/shop.example.com': { enabled: true } } },
      'cretli:ws:one': { folders: { '/www/tie.example.com': { enabled: true } } },
      'cretli:ws:two': { folders: { '/work/tie.example.com': { enabled: true }, '/www/example.com': { enabled: false } } },
    },
  };
  const before = structuredClone(listed);
  const app = express();
  app.use((req, _res, next) => {
    req.companionDevice = { deviceId: 'd', name: 'Phone', scopes: ['todo:create'] };
    next();
  });
  routes.registerCompanionRoutes(app, { dataDir: ISOLATED_DATA_DIR, readSettings: () => listed, listProjects: () => [] });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const get = async (url) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${url}`);
    return { status: response.status, json: await response.json() };
  };
  try {
    const { json } = await get('/api/companion/workspaces');
    const [big, fade, one, two] = json.workspaces;
    assert.equal(fade.label, 'Fade');
    assert.equal(fade.icon, '🧵');
    assert.equal(fade.color, 'teal');
    assert.ok(fade.routeKey);
    assert.equal(big.icon, `img:${icon}`);
    // The shared folder belongs to the smaller project, and a tie to nobody.
    assert.deepEqual(fade.sites, ['shop.example.com']);
    assert.deepEqual(big.sites, ['example.com']);
    assert.deepEqual([one.sites, two.sites], [[], []]);
    assert.deepEqual(listed, before);

    const file = await get(`/api/companion/icons/${icon}`);
    assert.equal(file.json.mime, 'image/png');
    assert.equal(Buffer.from(file.json.base64, 'base64').toString(), 'picture');
    assert.equal((await get(`/api/companion/icons/${'b'.repeat(24)}.png`)).status, 404);
    assert.equal((await get('/api/companion/icons/..%2Fauth.json')).status, 400);
  } finally {
    server.close();
  }
});
