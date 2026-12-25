// Opt-in physical display test. Run on a Wayland desktop and blank the outputs
// during the wait. The test only reads DPMS state and never controls the display.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createAdvancedController } from '../extensions/cretli-chrome/advanced.js';

function dark() {
  const states = execFileSync('kscreen-doctor', ['--dpms', 'show'], { encoding: 'utf8' })
    .split('\n').filter(line => /dpms mode/i.test(line));
  return states.length > 0 && states.every(line => /: off$/i.test(line));
}

// Playwright's normal launch emulates focus even on inactive tabs. Use its
// noDefaults mode over a private pipe to a disposable test process.
async function launch(t, channel, platform) {
  const profile = await mkdtemp(join(tmpdir(), 'cretli-display-'));
  const child = spawn(channel || chromium.executablePath(), [
    '--user-data-dir=' + profile, '--ozone-platform=' + platform,
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--remote-debugging-pipe', 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const closed = once(child, 'close').catch(() => {});
  t.after(async () => {
    child.kill();
    await closed;
    await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  });
  const input = child.stdio[3];
  const output = child.stdio[4];
  let pending = '';
  const transport = {
    send(message) { input.write(JSON.stringify(message) + '\0'); },
    close() { input.end(); },
  };
  output.setEncoding('utf8').on('data', chunk => {
    const messages = (pending + chunk).split('\0');
    pending = messages.pop();
    for (const message of messages) transport.onmessage(JSON.parse(message));
  });
  output.on('close', () => transport.onclose?.());
  return chromium.connectOverCDP(transport, { noDefaults: true, timeout: 12000 });
}

// Only the test page has a CDP session. Forward the extension's real commands.
function controller(session) {
  const event = { addListener() {} };
  return createAdvancedController({
    advancedAllowed: async () => true,
    validate: async () => ({ domain: 'example.com' }),
    chromeApi: {
      tabs: { onRemoved: event, onUpdated: event },
      permissions: { contains: async () => true },
      storage: { session: { get: async () => ({}), set: async () => {}, remove: async () => {} } },
      debugger: {
        onDetach: event, onEvent: event, attach: async () => {}, detach: async () => session.detach(),
        sendCommand: (_, method, params) => session.send(method, params),
      },
    },
  });
}

for (const platform of ['wayland', 'x11']) test('display sleep: fresh rows on ' + platform, {
  skip: process.env.CRETLI_DISPLAY_TEST !== '1', timeout: 90000,
}, async t => {
  const channel = process.env.CRETLI_DISPLAY_CHROME === '1' ? 'google-chrome' : undefined;
  const browser = await launch(t, channel, platform);
  t.diagnostic((channel || 'chromium') + ' ' + browser.version());
  const [context] = browser.contexts();
  const page = context.pages()[0] || await context.newPage();
  await page.setContent('<table><tbody></tbody></table>');
  await page.addScriptTag({ path: 'extensions/cretli-chrome/page-read.js' });
  await page.addScriptTag({ path: 'extensions/cretli-chrome/content-script.js' });
  const session = await page.context().newCDPSession(page);
  async function sample(name, ms = 2500) {
    await page.evaluate(() => {
      const body = document.querySelector('tbody');
      body.replaceChildren();
      const id = ++window.generation;
      const start = performance.now();
      window.pairMs = null;
      let count = 0;
      function frame() {
        if (id !== window.generation) return;
        body.innerHTML = '<tr><td>Frame ' + (++count) + '</td></tr>';
        if (count === 2) window.pairMs = Math.round(performance.now() - start);
        if (count < 12) requestAnimationFrame(frame);
      }
      requestAnimationFrame(frame);
    });
    await delay(ms);
    const text = await page.evaluate(() => globalThis.__cretliExt.pageRead({ mode: 'text' }).text);
    const pair = await page.evaluate(() => window.pairMs);
    t.diagnostic(name + ' ' + (text || 'no rows') + ' pairMs=' + pair);
    return Number(text.match(/Frame (\d+)/)?.[1] || 0);
  }
  await page.evaluate(() => { window.generation = 0; });
  if (!dark()) assert.ok(await sample('control', 750) >= 2);
  for (let i = 0; i < 80 && !dark(); i++) await delay(500);
  assert.ok(dark(), 'Displays must be asleep');
  await delay(1500);
  async function probe(name) {
    assert.ok(dark());
    const count = await sample(name);
    assert.ok(dark());
    return count;
  }
  await probe('foreground');
  const other = await context.newPage();
  await other.bringToFront();
  await delay(500);
  assert.equal(await page.evaluate(() => document.hidden), true);
  assert.equal(await probe('hidden'), 0, 'Hidden page still producing frames');
  assert.equal(await page.evaluate(() => document.hidden), true);
  const advanced = controller(session);
  try {
    assert.ok(await advanced.keepRendering(1));
    const focused = await probe('focus');
    assert.ok(await advanced.keepRendering(1, true));
    const recovered = await probe('recovery');
    session.on('Page.screencastFrame', ({ sessionId }) =>
      session.send('Page.screencastFrameAck', { sessionId }).catch(() => {}));
    await session.send('Page.startScreencast', { format: 'jpeg', maxWidth: 1, maxHeight: 1 });
    const streamed = await probe('screencast');
    await session.send('Page.stopScreencast');
    await probe('after stream');
    assert.ok(focused >= 2, 'Focus did not restore fresh rows');
    assert.ok(recovered >= 2, 'Recovery did not restore fresh rows');
    assert.ok(streamed >= 2, 'Local capture control failed');
  } finally {
    await advanced.cancelAll();
  }
  assert.equal(await page.evaluate(() => document.hidden), true);
  assert.equal(await probe('detached'), 0);
  await browser.close();
});
