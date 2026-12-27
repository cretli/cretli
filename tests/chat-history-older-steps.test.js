/**
 * Scrolling up into older history: a long page is mounted in steps, nothing is lost on the way
 * up and back down, the mounted window stays bounded and the reader keeps their place.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { takeNewestHistoryRenderStep } from '../lib/sdk/sdk-history-turn-window.ts';
import { runRichViewScenario } from './helpers/rich-view-chromium.js';

const user = (n) => ({ kind: 'localUser', text: `q${n}` });
const userEvent = (n) => ({ kind: 'sdk', event: { type: 'user', message: { content: [{ type: 'text', text: `q${n}` }] } } });
const answer = (n) => ({ kind: 'sdk', event: { type: 'assistant', message: { content: [{ type: 'text', text: `a${n}` }] } } });
const tool = (id, status = 'completed') => ({ kind: 'sdk', event: { type: 'tool_call', call_id: id, name: 'shell', status } });

test('a render step keeps every record and prefers whole groups', () => {
  const short = Array.from({ length: 60 }, (_, i) => tool(`t${i}`));
  assert.deepEqual(takeNewestHistoryRenderStep(short, 40), { rest: [], render: short });

  const turns = [];
  for (let i = 0; i < 60; i += 1) turns.push(...(i % 15 === 0 ? [user(i), userEvent(i)] : []), tool(`t${i}`), answer(i));
  const turnStep = takeNewestHistoryRenderStep(turns, 40);
  assert.deepEqual([...turnStep.rest, ...turnStep.render], turns);
  assert.equal(turnStep.render[0].kind, 'localUser', 'cut at the user turn, before its event row');

  const run = Array.from({ length: 400 }, (_, i) => (i % 25 === 0 ? answer(i) : tool(`t${i}`)));
  const runStep = takeNewestHistoryRenderStep(run, 40);
  assert.deepEqual([...runStep.rest, ...runStep.render], run);
  assert.equal(runStep.render[0].event.type, 'assistant', 'cut at the start of an answer');
  assert.ok(runStep.render.length <= 80);

  // Started/completed rows: an exact cut at 40 would separate a pair.
  const pairs = [tool('first')];
  for (let i = 0; i < 200; i += 1) pairs.push(tool(`p${i}`, 'running'), tool(`p${i}`));
  pairs.push(tool('last'));
  const pairStep = takeNewestHistoryRenderStep(pairs, 40);
  assert.deepEqual([...pairStep.rest, ...pairStep.render], pairs);
  assert.equal(pairStep.render[0].event.status, 'running');
});

const LONG_RUN_SCENARIO = async ({ viewUrl, parkingUrl }) => {
  const viewMod = await import(viewUrl);
  const parking = await import(parkingUrl);
  const mount = document.getElementById('mount');
  const style = document.createElement('style');
  // The app hides the full tool blocks in the default compact mode.
  style.textContent = '.sdk-full-tool-block[hidden], .sdk-full-tool-block { display: none; }';
  document.head.appendChild(style);
  const TOTAL = 700;
  const TAIL = 80;
  const record = (seq) => {
    const base = { historySeq: seq, createdAt: new Date(1_700_000_000_000 + seq * 1000).toISOString() };
    if (seq === 1) return { ...base, kind: 'localUser', text: 'the only question' };
    if (seq % 10 === 0) return { ...base, kind: 'sdk', event: { type: 'assistant', message: { content: [{ type: 'text', text: `answer-${seq} ` + 'text '.repeat(40) }] } } };
    return { ...base, kind: 'sdk', event: { type: 'tool_call', call_id: `c${seq}`, name: 'shell', status: 'completed', args: { command: `ls ${seq}` } } };
  };
  const all = Array.from({ length: TOTAL }, (_, i) => record(i + 1));
  const chat = { id: 'older-steps', sdkUiMode: 'compact' };
  let served = false;
  const rich = viewMod.createSdkRichView(chat, mount, {
    appendPlain() {},
    // Same contract as loadOlderSdkHistoryPage: local cache first, then one server page that
    // was extended to the opening user turn.
    async loadOlderHistory() {
      const cached = parking.takeOlderHistoryPageFromLocalCache(chat, 80);
      if (cached.records.length > 0) return { records: cached.records, hasOlder: cached.hasOlder || !served };
      if (served) return { records: [], hasOlder: false };
      served = true;
      return { records: all.slice(0, TOTAL - TAIL), hasOlder: false };
    },
  });
  const stream = rich.mountedWindowHarness.getRealStream();
  const frame = () => new Promise((resolve) => requestAnimationFrame(() => resolve()));
  const out = { maxStep: 0, maxMounted: 0, up: [], down: [], unordered: 0 };
  let lastAdded = 0;
  new MutationObserver((list) => {
    lastAdded = list.reduce((sum, m) => sum + m.addedNodes.length, 0);
    out.maxStep = Math.max(out.maxStep, lastAdded);
  }).observe(stream, { childList: true });
  const note = (target) => {
    let previous = 0;
    for (const el of stream.children) {
      const seq = Number(el.dataset.historySeq) || 0;
      if (seq && seq < previous) out.unordered += 1;
      previous = seq || previous;
      const found = /answer-(\d+)/.exec(el.textContent || '');
      if (found) target.add(Number(found[1]));
    }
    out.maxMounted = Math.max(out.maxMounted, [...stream.children].filter((el) => el.getClientRects().length > 0).length);
  };
  await rich.replayHistoryRecords(all.slice(-TAIL), { instant: true, source: 'test' });
  rich.scrollToBottom({ force: true });
  for (let i = 0; i < 6; i += 1) await frame();
  out.maxStep = 0;
  rich.setOlderHistoryAvailable(true);
  const up = new Set();
  const top = mount.querySelector('.sdk-rich-history-top');
  for (let i = 0; i < 1500 && !(top.dataset.state === 'start' && mount.scrollTop === 0); i += 1) {
    mount.scrollTop = Math.max(0, mount.scrollTop - 150);
    await frame();
    note(up);
  }
  out.topState = top.dataset.state;
  out.opening = (stream.textContent || '').includes('the only question') || [...stream.children].some((el) => el.copyText === 'the only question');
  out.up = [...up].sort((a, b) => a - b);
  const down = new Set();
  for (let i = 0; i < 2500; i += 1) {
    mount.scrollTop += 150;
    await frame();
    note(down);
    const end = mount.scrollHeight - mount.clientHeight - mount.scrollTop <= 2;
    if (end && parking.getHistoryParkedNewerLocal(chat).length === 0) break;
  }
  out.down = [...down].sort((a, b) => a - b);
  out.parkedLeft = parking.getHistoryParkedNewerLocal(chat).length;
  rich.destroy();
  return out;
};

test('a 700-record run pages in small steps and survives the way up and back (Chromium)', { timeout: 180_000 }, async () => {
  const { result, pageErrors } = await runRichViewScenario(LONG_RUN_SCENARIO);
  assert.deepEqual(pageErrors, []);
  const answers = Array.from({ length: 70 }, (_, i) => (i + 1) * 10);
  assert.equal(result.topState, 'start');
  assert.equal(result.opening, true, 'the opening question is reachable');
  assert.deepEqual(result.up, answers, 'every answer shows up on the way up');
  assert.deepEqual(result.down, answers, 'and again on the way down');
  assert.equal(result.parkedLeft, 0);
  assert.equal(result.unordered, 0);
  assert.ok(result.maxStep <= 110, `one step mounts a bounded number of cards: ${result.maxStep}`);
  assert.ok(result.maxMounted <= 90, `visible cards stay bounded: ${result.maxMounted}`);
});

test('content growing above during a flick does not move the text being read (Chromium)', { timeout: 180_000 }, async () => {
  const { result, pageErrors } = await runRichViewScenario(async ({ viewUrl }) => {
    const viewMod = await import(viewUrl);
    const mount = document.getElementById('mount');
    const rich = viewMod.createSdkRichView({ id: 'flick' }, mount, { appendPlain() {} });
    const frame = () => new Promise((resolve) => requestAnimationFrame(() => resolve()));
    const settle = async () => { for (let i = 0; i < 4; i += 1) await frame(); };
    const records = Array.from({ length: 60 }, (_, i) => ({ kind: 'meta', variant: 'notice', historySeq: i + 1, payload: `notice ${i + 1}` }));
    await rich.replayHistoryRecords(records, { instant: true, source: 'test' });
    await settle();
    mount.scrollTop = 900;
    await settle();
    const stream = rich.mountedWindowHarness.getRealStream();
    const line = mount.getBoundingClientRect().top;
    const reading = [...stream.children].find((el) => el.getBoundingClientRect().top > line + 60);
    const before = reading.getBoundingClientRect().top;
    // The finger moved 40px and a card above got 300px taller before the same frame.
    mount.scrollTop -= 40;
    stream.firstElementChild.style.minHeight = `${stream.firstElementChild.offsetHeight + 300}px`;
    await settle();
    const moved = reading.getBoundingClientRect().top - before;
    rich.destroy();
    return { moved };
  });
  assert.deepEqual(pageErrors, []);
  assert.ok(Math.abs(result.moved - 40) <= 1, `only the finger moves the text: ${JSON.stringify(result)}`);
});

test('a chunked replay is shown only once complete and at its end; a reader is not blanked (Chromium)', { timeout: 180_000 }, async () => {
  const { result, pageErrors } = await runRichViewScenario(async ({ viewUrl }) => {
    const viewMod = await import(viewUrl);
    const mount = document.getElementById('mount');
    const style = document.createElement('style');
    style.textContent = '.sdk-rich-chat-mount--filling > .sdk-rich-stream { visibility: hidden; }';
    document.head.appendChild(style);
    const rich = viewMod.createSdkRichView({ id: 'conceal' }, mount, { appendPlain() {} });
    const stream = rich.mountedWindowHarness.getRealStream();
    const records = Array.from({ length: 80 }, (_, i) => ({ kind: 'meta', variant: 'notice', historySeq: i + 1, payload: `notice ${i + 1}` }));
    let hidden = 0;
    const shown = [];
    let running = true;
    const sample = () => {
      if (getComputedStyle(stream).visibility === 'hidden') hidden += 1;
      else if (stream.childElementCount > 0) {
        shown.push([Number(stream.lastElementChild.dataset.historySeq), Math.round(mount.scrollHeight - mount.clientHeight - mount.scrollTop)]);
      }
      if (running) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    await rich.replayHistoryRecords(records, { instant: true, source: 'test' });
    await wait(200);
    const open = { hidden, shown: shown.splice(0) };
    mount.scrollTop = 300;
    await wait(100);
    hidden = 0;
    await rich.replayHistoryRecords(records, { instant: true, source: 'test' });
    await wait(200);
    running = false;
    rich.destroy();
    return { open, hiddenWhileReading: hidden };
  });
  assert.deepEqual(pageErrors, []);
  assert.ok(result.open.hidden > 0, 'slices are not shown');
  assert.ok(result.open.shown.length > 0, 'the stream is revealed');
  assert.ok(result.open.shown.every(([seq, distance]) => seq === 80 && distance <= 2), JSON.stringify(result.open.shown.slice(0, 5)));
  assert.equal(result.hiddenWhileReading, 0);
});
