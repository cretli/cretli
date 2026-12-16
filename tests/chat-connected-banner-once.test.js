/**
 * The "Connected." banner row appears at most once per view session: repeated appendBannerConnected
 * calls (socket opens that are not counted as a reconnect) and replayed `banner` history records add
 * no further rows.
 */
import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};

const { installViewApiHead } = await import('../app_front/features/chat/history/services/viewApiHead.js');
const { installHistoryApply } = await import('../app_front/features/chat/history/services/historyApply.js');

function makeRv() {
  const lines = [];
  const rv = {
    chat: { id: 'banner-once' },
    hooks: { appendPlain() {} },
    stream: { children: [] },
    stopCalls: 0,
    stopTimeoutProgressSeries() { rv.stopCalls += 1; },
    lineMeta(...args) { lines.push(args); },
    stampElementOrderKey() {},
    scrollToBottom() {},
    persistThisSdkEvent() {},
    applyMessageSourceActions() {},
    findStreamChildByOrderKey: () => null,
    findInsertBeforeChild: () => null,
    compactStatusLines: new Set(),
    mountedHistoryRecordRegistry: { isMounted: () => false, has: () => false, note() {} },
    cloneHistoryRecordForParking: (r) => r,
  };
  installViewApiHead(rv);
  installHistoryApply(rv);
  return { rv, lines };
}

// Live path: first connect, further opens without `reconnected`, then opens after a reconnect.
{
  const { rv, lines } = makeRv();
  for (let i = 0; i < 5; i += 1) rv.viewPublicApi.appendBannerConnected({ transport: 'sdk' });
  assert.equal(lines.length, 1, 'repeated socket opens add a single banner row');
}

// Replay path: several stored `banner` records render one row.
{
  const { rv, lines } = makeRv();
  for (let i = 0; i < 4; i += 1) rv.applyHistoryRecord({ kind: 'meta', variant: 'banner', payload: '', historySeq: i + 1 });
  assert.equal(lines.length, 1, 'replayed banner records collapse to one row');
}

// Live banner first, then replay: still one row.
{
  const { rv, lines } = makeRv();
  rv.viewPublicApi.appendBannerConnected({ transport: 'sdk' });
  rv.applyHistoryRecord({ kind: 'meta', variant: 'banner', payload: '', historySeq: 9 });
  assert.equal(lines.length, 1, 'live banner plus replayed record stay one row');
}

// Every socket open closes the timeout series, even when the banner is already shown.
{
  const { rv } = makeRv();
  for (let i = 0; i < 3; i += 1) rv.viewPublicApi.appendBannerConnected({ transport: 'sdk' });
  assert.equal(rv.stopCalls, 3, 'timeout series stopped on each open');
}

// A replay that clears the stream resets the flag, so the next open renders one row again.
{
  const { rv, lines } = makeRv();
  rv.viewPublicApi.appendBannerConnected({ transport: 'sdk' });
  rv.connectedBannerShown = false; // what replayHistoryRecords / applyAgentMessagesHistory do after replaceChildren()
  rv.viewPublicApi.appendBannerConnected({ transport: 'sdk' });
  rv.viewPublicApi.appendBannerConnected({ transport: 'sdk' });
  assert.equal(lines.length, 2, 'one row before the clear, one after');
}
console.log('chat-connected-banner-once: ok');
