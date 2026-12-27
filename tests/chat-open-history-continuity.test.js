/**
 * Opening a chat and scrolling to its first message through the production path: local cache,
 * server tail, then older pages. Every record must be reachable, with no hole between the parts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { runRichViewScenario } from './helpers/rich-view-chromium.js';

const SCENARIO = async ({ viewUrl, args }) => {
  const root = viewUrl.replace('/app_front/lib/sdk-rich-view.js', '');
  const TOTAL = args.total;
  const chatId = `open-${args.name}`;
  const session = 'session-1';
  // Turns of `turnLength` rows; one stream, as in a chat that keeps its room.
  const rec = (seq) => {
    const base = { createdAt: new Date(1_700_000_000_000 + seq * 1000).toISOString(), roomEventSeq: seq, eventStreamId: 'room-1' };
    if ((seq - 1) % args.turnLength === 0) return { ...base, kind: 'localUser', text: `mark-${seq}.` };
    return { ...base, kind: 'meta', variant: 'notice', payload: `mark-${seq}.` };
  };
  const run = (seq) => (args.run && (seq - 1) % args.turnLength !== 0
    ? { ...rec(seq), kind: 'sdk', variant: undefined, payload: undefined, event: seq % 2
      ? { type: 'assistant', message: { content: [{ type: 'text', text: `mark-${seq}.` }] } }
      : { type: 'tool_call', call_id: `c${seq}`, name: 'shell', status: 'completed', args: { command: 'ls' } } }
    : rec(seq));
  const rows = Array.from({ length: TOTAL }, (_, i) => ({ seq: i + 1, rec: JSON.parse(JSON.stringify(run(i + 1))) }));
  const turnMod = await import(`${root}/lib/sdk/sdk-history-turn-window.ts`);
  const requests = [];
  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.url, location.href);
    if (!url.pathname.startsWith('/api/')) return realFetch(input, init);
    const reply = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    if (!url.pathname.endsWith('/history') || (init?.method || 'GET') !== 'GET') return reply({ ok: true });
    requests.push(url.search);
    const before = Number(url.searchParams.get('before')) || 0;
    const tail = Number(url.searchParams.get('tail')) || 80;
    const pool = before ? rows.filter((row) => row.seq < before) : rows;
    const events = turnMod.extendHistorySliceToTurnStart(pool, pool.slice(-tail), 2000);
    return reply({ ok: true, chatId, cursorSessionId: session, headSeq: TOTAL, events, oldestSeq: events[0]?.seq || 0, hasOlder: events.length < pool.length });
  };
  const { chatHost } = await import(`${root}/app_front/features/chat/services/chatHost.js`);
  Object.assign(chatHost, {
    chatTransport: { completeSdkHistoryHydration(chat) { chat._sdkHistoryHydrating = false; } },
    ensureChatConnection() {},
  });
  const store = await import(`${root}/app_front/lib/sdk-chat-history-store.js`);
  if (args.cached) {
    await store.replaceSdkChatHistoryRecords(chatId, session, rows.slice(args.cached[0], args.cached[1]).map((row) => ({ ...row.rec, historySeq: row.seq })));
  }
  const { hydrateOpenedChat } = await import(`${root}/app_front/features/chat/services/chatOpenHydration.js`);
  const { loadOlderSdkHistoryPage } = await import(`${root}/app_front/features/chat/services/sdkHistoryQueue.js`);
  const viewMod = await import(viewUrl);
  const mount = document.getElementById('mount');
  const chat = { id: chatId, cursorSessionId: session, agentTransport: 'claude', sdkUiMode: 'compact', _sdkHistoryHydrating: true };
  chat._sdkRichView = viewMod.createSdkRichView(chat, mount, { appendPlain() {}, loadOlderHistory: () => loadOlderSdkHistoryPage(chat) });
  const frame = () => new Promise((resolve) => requestAnimationFrame(() => resolve()));
  await hydrateOpenedChat(chat);
  for (let i = 0; i < 8; i += 1) await frame();
  const stream = chat._sdkRichView.mountedWindowHarness.getRealStream();
  const seen = new Set();
  let unordered = 0;
  const note = () => {
    let previous = 0;
    for (const el of stream.children) {
      for (const found of `${el.copyText || ''} ${el.textContent || ''}`.matchAll(/mark-(\d+)\./g)) seen.add(Number(found[1]));
      const seq = Number(el.dataset.historySeq) || 0;
      if (seq && seq < previous) unordered += 1;
      previous = seq || previous;
    }
  };
  note();
  const out = { newestAtOpen: Math.max(...seen), endDistance: mount.scrollHeight - mount.clientHeight - mount.scrollTop };
  const top = mount.querySelector('.sdk-rich-history-top');
  for (let i = 0; i < 1500 && !(top.dataset.state === 'start' && mount.scrollTop === 0); i += 1) {
    mount.scrollTop = Math.max(0, mount.scrollTop - 180);
    await frame();
    note();
  }
  const expected = rows.filter((row) => JSON.stringify(row.rec).includes('mark-')).map((row) => row.seq);
  out.missing = expected.filter((seq) => !seen.has(seq));
  out.unordered = unordered;
  out.state = top.dataset.state;
  out.requests = requests;
  return out;
};

const CASES = [
  { name: 'fresh-long-run', total: 500, turnLength: 500, run: true },
  { name: 'fresh-turns', total: 400, turnLength: 30, run: true },
  { name: 'cached-current', total: 400, turnLength: 30, run: true, cached: [320, 400] },
  { name: 'cached-long-run', total: 500, turnLength: 500, run: true, cached: [420, 500] },
  { name: 'cached-a-little-behind', total: 400, turnLength: 30, run: true, cached: [300, 380] },
  { name: 'cached-far-behind', total: 400, turnLength: 30, run: true, cached: [40, 120] },
];

for (const args of CASES) {
  test(`every message is reachable after opening: ${args.name} (Chromium)`, { timeout: 60_000 }, async () => {
    const { result, pageErrors } = await runRichViewScenario(SCENARIO, { args });
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(result.missing, [], JSON.stringify(result));
    assert.equal(result.newestAtOpen >= args.total - 1, true, JSON.stringify(result));
    assert.ok(result.endDistance <= 2, `opens at the newest message: ${JSON.stringify(result)}`);
    assert.equal(result.unordered, 0, JSON.stringify(result));
    assert.equal(result.state, 'start');
  });
}
