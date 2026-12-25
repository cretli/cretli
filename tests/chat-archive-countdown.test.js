import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runRichViewScenario } from './helpers/rich-view-chromium.js';

test('the archive countdown elapses, archives now, cancels, yields to typing and never doubles', { timeout: 180_000 }, async () => {
  const { result, pageErrors } = await runRichViewScenario(async ({ viewUrl }) => {
    const { runChatArchiveCountdown } = await import(new URL('../features/chat/chatArchiveCountdown.js', viewUrl));
    const pane = document.createElement('div');
    const root = document.createElement('div');
    const input = document.createElement('textarea');
    input.className = 'send-keys-input';
    root.append(input);
    pane.append(root);
    pane._sendBar = { root };
    document.body.append(pane);
    const t = (key, vars) => (vars ? `${key}:${vars.title}:${vars.subchats}` : key);
    const start = (durationMs, subchats = 0) => runChatArchiveCountdown({ pane, title: 'Demo', subchats, t, durationMs });
    const bar = () => pane.querySelector('cr-countdown-bar');
    const out = {};

    const elapsed = start(150, 2);
    await bar().updateComplete;
    out.summary = bar().shadowRoot.querySelector('.summary').textContent;
    out.aboveComposer = root.previousElementSibling === bar().parentElement;
    out.second = await start(150);
    out.bars = pane.querySelectorAll('cr-countdown-bar').length;
    out.elapsed = await elapsed;
    out.removed = !bar();

    const now = start(60_000);
    await bar().updateComplete;
    bar().shadowRoot.querySelector('[part="secondary-action"]').click();
    out.now = await now;

    const cancelled = start(60_000);
    await bar().updateComplete;
    bar().shadowRoot.querySelector('button').click();
    out.cancelled = await cancelled;

    const typed = start(60_000);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    out.typed = await typed;
    out.clean = !bar();
    return out;
  }, {});
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(result, {
    summary: 'chat.archiveCountdownFamily:Demo:2',
    aboveComposer: true,
    second: false,
    bars: 1,
    elapsed: true,
    removed: true,
    now: true,
    cancelled: false,
    typed: false,
    clean: true,
  });
});

test('drawer and chat menu archive actions use the countdown and skip the undo toast', () => {
  const read = (path) => readFileSync(new URL(`../app_front/features/chat/${path}`, import.meta.url), 'utf8');
  assert.equal(read('views/chatMobileActions.js').match(/requestArchiveChatConfirmed\([^)]*countdownPane: pane/g)?.length, 2);
  assert.match(read('views/chatPanelToolbar.js'), /requestArchiveChatConfirmed\(id, \{ countdownPane: chat\?\.pane \}\)/);
  const service = read('services/chatDeleteArchive.js');
  assert.match(service, /requestArchiveChat\(id, \{ \.\.\.archiveOptions, undoToast: false \}\)/);
  assert.match(service, /options\.undoToast !== false/);
});
