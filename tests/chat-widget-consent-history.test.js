/**
 * `meta/chatWidget` history records: validation, the real SQLite write + read back, the retry with
 * the same `retryToken` after an uncertain commit (no duplicate), and the client replay that
 * renders one `<cr-chat-widget>` per widget id.
 */
import './helpers/isolated-data-dir.js';
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { bootParts, chatIdOf, makeRoot } from './fixtures/storage-history-adapter-harness.js';
import { isValidSdkHistoryRecord } from '../lib/persist/chat-history-validate.js';
import { subscribeChatHistoryUpdates } from '../lib/sdk/sdk-history-updates.ts';
import {
  appendChatWidgetHistoryRecord,
  buildChatWidgetHistoryRecord,
  parseChatWidgetHistoryPayload,
  CHAT_WIDGET_HISTORY_MAX_RETRIES,
} from '../lib/chat-widgets/history.js';
import { isServerAuthoredHistoryMeta } from '../app_front/features/chat/sdkEventReplayGuard.js';

const WIDGET_ID = '550e8400-e29b-41d4-a716-446655440000';

describe('meta/chatWidget record', () => {
  it('is a valid server-authored meta record', () => {
    const rec = buildChatWidgetHistoryRecord(WIDGET_ID);
    assert.deepEqual(rec, { kind: 'meta', variant: 'chatWidget', payload: JSON.stringify({ widgetId: WIDGET_ID }) });
    assert.equal(isValidSdkHistoryRecord(rec), true);
    assert.equal(isValidSdkHistoryRecord({ kind: 'meta', variant: 'chatWidget', payload: 42 }), false);
    assert.equal(isServerAuthoredHistoryMeta(rec), true);
    assert.equal(parseChatWidgetHistoryPayload(rec.payload), WIDGET_ID);
    assert.equal(parseChatWidgetHistoryPayload('{"widgetId":"../x"}'), '');
    assert.equal(parseChatWidgetHistoryPayload('not json'), '');
    assert.throws(() => buildChatWidgetHistoryRecord('bad id!'), /Invalid widget id/);
  });
});

describe('appendChatWidgetHistoryRecord retry', () => {
  it('re-drives an uncertain commit with the same retryToken and broadcasts once', async () => {
    const calls = [];
    const broadcasts = [];
    const append = async (chatId, cursor, items, options) => {
      calls.push({ chatId, cursor, items, options: { ...options } });
      if (calls.length === 1) {
        throw Object.assign(new Error('commit unknown'), { code: 'history_commit_unknown', details: { retryToken: 'hist.batch.1', resumable: true } });
      }
      return { ok: true, appended: [{ seq: 7, rec: items[0].rec }], identity: { chatEpoch: 'e1' } };
    };
    const result = await appendChatWidgetHistoryRecord('chat-1', WIDGET_ID, { append, broadcast: (...args) => broadcasts.push(args), warn: () => {} });
    assert.deepEqual(result, { ok: true, attempts: 2 });
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].options, {}, 'the first call is a new append');
    assert.deepEqual(calls[1].options, { retryToken: 'hist.batch.1' }, 'the retry reuses the token, not a new append');
    assert.deepEqual(calls[1].items, calls[0].items, 'the same inputs are re-driven');
    assert.equal(calls[0].cursor, '');
    assert.equal(broadcasts.length, 1);
  });

  it('stops after the retry limit and on a non-resumable error, without throwing', async () => {
    let count = 0;
    const warnings = [];
    const always = async () => {
      count += 1;
      throw Object.assign(new Error('incomplete'), { code: 'history_batch_incomplete', details: { retryToken: 'b', resumable: true } });
    };
    const limited = await appendChatWidgetHistoryRecord('chat-1', WIDGET_ID, { append: always, broadcast: () => {}, warn: (m) => warnings.push(m) });
    assert.equal(limited.ok, false);
    assert.equal(count, CHAT_WIDGET_HISTORY_MAX_RETRIES + 1);
    count = 0;
    const final = async () => {
      count += 1;
      throw Object.assign(new Error('stale'), { code: 'history_stale_epoch', details: { resumable: false } });
    };
    const refused = await appendChatWidgetHistoryRecord('chat-1', WIDGET_ID, { append: final, broadcast: () => {}, warn: (m) => warnings.push(m) });
    assert.deepEqual([refused.ok, refused.code, count], [false, 'history_stale_epoch', 1]);
    assert.equal(warnings.length, 2);
  });
});

describe('SQLite history adapter', () => {
  let root;
  let parts;
  beforeEach(async () => {
    root = makeRoot('cretli-chat-widget-history-');
    parts = await bootParts({ root });
  });
  afterEach(async () => {
    await parts?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('persists the record, broadcasts one frame and replays it after reload', async () => {
    const chat = chatIdOf(11);
    const socket = Object.assign(new EventEmitter(), { readyState: 1, sent: [], send(data) { this.sent.push(JSON.parse(data)); } });
    subscribeChatHistoryUpdates(chat, socket);
    const append = (chatId, cursor, items, options) => parts.adapter.appendChatHistoryEvents(chatId, cursor, items, options);
    const result = await appendChatWidgetHistoryRecord(chat, WIDGET_ID, { append, warn: () => {} });
    assert.equal(result.ok, true);
    assert.equal(socket.sent.length, 1);
    assert.equal(socket.sent[0].records[0].variant, 'chatWidget');
    const doc = await parts.adapter.loadChatHistory(chat);
    const stored = doc.events.filter((row) => row.rec.variant === 'chatWidget');
    assert.equal(stored.length, 1);
    assert.equal(parseChatWidgetHistoryPayload(stored[0].rec.payload), WIDGET_ID);
  });
});

describe('client replay', () => {
  it('renders one cr-chat-widget per widget id, also next to an existing marker host', async () => {
    class FakeNode {
      constructor(tag = 'div') {
        this.localName = tag;
        this.children = [];
        this.attributes = new Map();
        this.className = '';
      }
      setAttribute(name, value) { this.attributes.set(name, String(value)); }
      getAttribute(name) { return this.attributes.get(name) ?? null; }
      appendChild(child) { this.children.push(child); return child; }
      /** Supports `.sdk-rich-line__content` and `cr-chat-widget[data-widget-id="…"]`. */
      querySelector(selector) {
        const widget = /^cr-chat-widget\[data-widget-id="([^"]+)"\]$/.exec(selector);
        for (const child of this.children) {
          if (selector === '.sdk-rich-line__content' && child.className === 'sdk-rich-line__content') return child;
          if (widget && child.localName === 'cr-chat-widget' && child.getAttribute('data-widget-id') === widget[1]) return child;
          const nested = child.querySelector?.(selector);
          if (nested) return nested;
        }
        return null;
      }
    }
    const priorDocument = globalThis.document;
    const priorHTMLElement = globalThis.HTMLElement;
    globalThis.document = /** @type {any} */ ({ createElement: (tag) => new FakeNode(tag) });
    globalThis.HTMLElement = /** @type {any} */ (FakeNode);
    try {
      const { installHistoryApply, parseChatWidgetRecordPayload } = await import('../app_front/features/chat/history/services/historyApply.js');
      assert.equal(parseChatWidgetRecordPayload(JSON.stringify({ widgetId: WIDGET_ID })), WIDGET_ID);
      const stream = new FakeNode('div');
      const rv = /** @type {any} */ ({
        chat: { id: 'chat-replay' },
        hooks: { appendPlain() {} },
        stream,
        queuedUserBlocks: [],
        uiMode: 'full',
        compactStatusLines: new Set(),
        lastStreamChild: null,
        appendStreamChild(node) { stream.appendChild(node); },
        lineMeta(cls) {
          const line = new FakeNode('div');
          line.className = cls;
          const content = new FakeNode('div');
          content.className = 'sdk-rich-line__content';
          line.appendChild(content);
          stream.appendChild(line);
          rv.lastStreamChild = line;
        },
        stopTimeoutProgressSeries() {},
        openLiveTurn() {},
        clearSegmentPointers() {},
        scrollToBottom() {},
        persistThisSdkEvent() {},
        applyMessageSourceActions() {},
        stampElementOrderKey() {},
        findStreamChildByOrderKey: () => null,
        findInsertBeforeChild: () => null,
        mountedHistoryRecordRegistry: { isMounted: () => false, has: () => false, note() {} },
        cloneHistoryRecordForParking: (r) => r,
      });
      installHistoryApply(rv);
      const record = { ...buildChatWidgetHistoryRecord(WIDGET_ID), historySeq: 5 };
      rv.applyHistoryRecord(record);
      rv.applyHistoryRecord({ ...record, historySeq: 6 });
      const hosts = () => stream.children.flatMap((line) => line.children.flatMap((content) => content.children))
        .filter((node) => node.localName === 'cr-chat-widget');
      assert.equal(hosts().length, 1, 'a replayed record never adds a second card');
      assert.equal(hosts()[0].getAttribute('data-widget-id'), WIDGET_ID);
      assert.equal(hosts()[0].getAttribute('data-chat-id'), 'chat-replay');

      // A marker host of another instance already in the view: its record adds nothing either.
      const markerHost = new FakeNode('cr-chat-widget');
      markerHost.setAttribute('data-widget-id', 'marker-widget-1');
      stream.appendChild(markerHost);
      rv.applyHistoryRecord({ ...buildChatWidgetHistoryRecord('marker-widget-1'), historySeq: 7 });
      assert.equal(hosts().length, 1);
    } finally {
      globalThis.document = priorDocument;
      globalThis.HTMLElement = priorHTMLElement;
    }
  });
});
