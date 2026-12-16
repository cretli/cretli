import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createWindow } from '@mixmark-io/domino';

test('GitHub lives as the third subtab inside #git-panel, not in .tabs or a standalone panel', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const tabsBar = html.split('<div class="tabs">')[1].split('</div>')[0];
  assert.doesNotMatch(tabsBar, /data-panel="github"/);
  assert.doesNotMatch(html, /id="github-panel"/);
  const gitSection = html.split('<div id="git-panel"')[1].split('<div id="instances-panel"')[0];
  assert.match(gitSection, /data-git-view="main"/);
  assert.match(gitSection, /data-git-view="worktrees"/);
  assert.match(gitSection, /class="git-view-tab[^"]*"[^>]*data-git-view="github"[^>]*hidden/);
  assert.match(gitSection, /id="git-github-toolbar"[^>]*hidden/);
  assert.match(gitSection, /id="git-github-view"[^>]*hidden/);
});

test('GitHub subtab visibility toggles inside Git and falls back to git main when repo is not GitHub', async () => {
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  const previousFetch = globalThis.fetch;
  const window = createWindow(`
    <div id="git-panel" class="panel active">
      <button type="button" class="git-view-tab" data-git-view="main"></button>
      <button type="button" class="git-view-tab" data-git-view="worktrees"></button>
      <button type="button" class="git-view-tab" data-git-view="github" hidden></button>
      <div id="git-github-toolbar"></div>
      <span id="github-status-badge"></span>
      <span id="github-info-repo"></span>
      <span id="github-info-remote"></span>
      <span id="github-info-token"></span>
      <section id="git-github-view"></section>
    </div>
  `);
  globalThis.window = window;
  globalThis.document = window.document;
  let infoResponse = { ok: true, isRepo: true, isGithub: true, owner: 'cretli', repo: 'app', remoteUrl: 'https://github.com/cretli/app', githubTokenEffective: true };
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    json: async () => infoResponse,
    text: async () => JSON.stringify(infoResponse),
  });
  try {
    const { setGitScope } = await import('../app_front/features/git/gitScope.js');
    const { updateGithubTabVisibility, setGithubPanelRouter, isGithubTabVisible } = await import('../app_front/features/git/githubPanel.js');
    const fallbacks = [];
    setGithubPanelRouter((panelId) => fallbacks.push(panelId));

    setGitScope({ workspaceFolder: '/repo-with-github' });
    await updateGithubTabVisibility();
    const githubTab = window.document.querySelector('.git-view-tab[data-git-view="github"]');
    assert.equal(isGithubTabVisible(), true);
    assert.equal(githubTab.hidden, false);
    assert.equal(window.document.getElementById('github-info-repo').textContent, 'cretli/app');
    assert.deepEqual(fallbacks, []);

    infoResponse = { ok: true, isRepo: true, isGithub: false };
    setGitScope({ workspaceFolder: '/repo-without-github' });
    await updateGithubTabVisibility();
    assert.equal(isGithubTabVisible(), false);
    assert.equal(githubTab.hidden, true);
    assert.deepEqual(fallbacks, ['git']);
    setGithubPanelRouter(null);
    setGitScope(null);
  } finally {
    if (previousFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = previousFetch;
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
});

test('paintGitSubviewDom switches between main, worktrees and github toolbars and panels', async () => {
  const window = createWindow(`
    <div id="git-panel" class="panel active">
      <button type="button" class="git-view-tab active" data-git-view="main" aria-selected="true"></button>
      <button type="button" class="git-view-tab" data-git-view="worktrees" aria-selected="false"></button>
      <button type="button" class="git-view-tab" data-git-view="github" aria-selected="false"></button>
      <div id="git-main-toolbar-actions"></div>
      <div id="git-worktrees-toolbar" hidden></div>
      <div id="git-github-toolbar" hidden></div>
      <div id="git-worktrees-search-row" hidden></div>
      <div id="git-main-view"></div>
      <section id="git-worktrees" hidden></section>
      <section id="git-github-view" hidden></section>
    </div>
  `);
  const { normalizeGitSubview, paintGitSubviewDom } = await import('../app_front/features/git/gitSubviewView.js');
  assert.equal(normalizeGitSubview('github'), 'github');
  assert.equal(normalizeGitSubview('worktrees'), 'worktrees');
  assert.equal(normalizeGitSubview('other'), 'main');

  paintGitSubviewDom('github', window.document);
  const [mainTab, wtTab, ghTab] = [...window.document.querySelectorAll('[data-git-view]')];
  assert.equal(ghTab.classList.contains('active'), true);
  assert.equal(ghTab.getAttribute('aria-selected'), 'true');
  assert.equal(mainTab.classList.contains('active'), false);
  assert.equal(wtTab.classList.contains('active'), false);
  assert.equal(window.document.getElementById('git-main-view').hidden, true);
  assert.equal(window.document.getElementById('git-worktrees').hidden, true);
  assert.equal(window.document.getElementById('git-github-view').hidden, false);
  assert.equal(window.document.getElementById('git-main-toolbar-actions').hidden, true);
  assert.equal(window.document.getElementById('git-worktrees-toolbar').hidden, true);
  assert.equal(window.document.getElementById('git-github-toolbar').hidden, false);

  paintGitSubviewDom('worktrees', window.document);
  assert.equal(wtTab.classList.contains('active'), true);
  assert.equal(window.document.getElementById('git-worktrees').hidden, false);
  assert.equal(window.document.getElementById('git-github-view').hidden, true);
  assert.equal(window.document.getElementById('git-worktrees-toolbar').hidden, false);

  paintGitSubviewDom('main', window.document);
  assert.equal(mainTab.classList.contains('active'), true);
  assert.equal(window.document.getElementById('git-main-view').hidden, false);
  assert.equal(window.document.getElementById('git-github-view').hidden, true);
  assert.equal(window.document.getElementById('git-github-toolbar').hidden, true);
});

test('GitHub run errors render as text, not markup', async () => {
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  const window = createWindow('<div id="github-runs-list"></div>');
  globalThis.window = window;
  globalThis.document = window.document;
  try {
    const { renderRunsError } = await import('../app_front/features/git/githubPanel.js');
    renderRunsError('<b>x</b>');
    const list = window.document.getElementById('github-runs-list');
    assert.ok(!list.querySelector('b'));
    assert.equal(list.textContent, '<b>x</b>');
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
});
