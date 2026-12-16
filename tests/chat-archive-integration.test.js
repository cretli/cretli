import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { removeIsolatedDataDir } from './helpers/isolated-data-dir.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test.after(removeIsolatedDataDir);
import { validateChatWidget } from '../lib/chat-widgets/registry.js';
import {
  buildArchiveWidgetModel,
  describeArchiveWidgetLine,
  readArchiveWidgetProps,
} from '../lib/chat-widgets/types/archive.js';
import { createChatArchivist } from '../lib/chat-archivist.js';
import {
  computeQuickReplyChangeSignals,
  parseQuickReplySuggestions,
  resolveAutoQuickReplyActionTypes,
  validateQuickReplyAction,
} from '../lib/chat-quick-reply-suggestions.js';
import { renderChatArchiveNoticeHtml } from '../app_front/features/chat/chatArchiveNotice.js';

const sdk = (event) => ({ kind: 'sdk', event });
const assistant = (text, extra = []) => sdk({
  type: 'assistant',
  message: { content: [...(text ? [{ type: 'text', text }] : []), ...extra] },
});

test('archive widget: registry validation and pure view model', () => {
  assert.equal(validateChatWidget('archive', {}).ok, true);
  assert.equal(validateChatWidget('archive', { chat_id: 'chat-1', reason: 'All changes merged.', auto_archive: true }).ok, true);
  assert.equal(validateChatWidget('archive', { chat_id: '   ' }).code, 'invalid_widget_props');
  assert.equal(validateChatWidget('archive', { reason: 'x'.repeat(301) }).code, 'invalid_widget_props');
  assert.equal(validateChatWidget('archive', { auto_archive: 'yes' }).code, 'invalid_widget_props');
  assert.equal(validateChatWidget('archive', { unknown: 1 }).code, 'invalid_widget_props');

  assert.deepEqual(readArchiveWidgetProps({ reason: 'Done!' }, 'chat-self'), {
    chatId: 'chat-self',
    reason: 'Done!',
    autoArchive: false,
  });

  const active = buildArchiveWidgetModel(
    { id: 'c1', title: 'Feature work', archived: false },
    { reason: 'Merged to main', countdownLabel: '2h' },
  );
  assert.equal(active.canArchive, true);
  assert.equal(active.canAssess, true);
  assert.equal(active.canRestore, false);
  assert.equal(active.countdownLabel, '2h');

  const archived = buildArchiveWidgetModel({ id: 'c1', title: 'Feature work', archivedAt: '2026-11-29T10:00:00Z' });
  assert.equal(archived.archived, true);
  assert.equal(archived.canArchive, false);
  assert.equal(archived.canRestore, true);

  const pinned = buildArchiveWidgetModel({ id: 'c1', title: 'Operator', operatorChat: true });
  assert.equal(pinned.pinned, true);
  assert.equal(pinned.canArchive, false);
  assert.equal(pinned.canAssess, false);

  assert.equal(
    describeArchiveWidgetLine({ id: 'c1', title: 'Feature work' }, { reason: 'Integrated' }),
    'Archive chat "Feature work" — active: Integrated',
  );
  assert.equal(
    describeArchiveWidgetLine(null, { reason: 'Done' }, 'chat-12345678'),
    'Archive chat (chat-123) — Done',
  );
});

test('chat archivist: immediate mode assesses a just-finished chat without waiting 15 minutes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-archivist-immediate-'));
  try {
    const now = Date.parse('2026-11-29T12:00:00.000Z');
    const justFinished = new Date(now - 5_000).toISOString();
    const chats = [{ id: 'root', title: 'Integrated task', workspaceFolder: '/ws', updatedAt: justFinished }];
    const pages = {
      root: {
        headSeq: 2,
        events: [
          { seq: 1, rec: { kind: 'localUser', text: 'Integrate the branch' } },
          { seq: 2, rec: assistant('Merged and verified. All done.') },
        ],
      },
    };
    const service = createChatArchivist({
      now: () => now,
      storePath: path.join(dir, 'chat-archivist.json'),
      loadChats: async () => structuredClone(chats),
      updateChat: async (id, patch) => {
        const chat = chats.find((c) => c.id === id);
        if (!chat) return null;
        if (patch.archived) chat.archivedAt = new Date(now).toISOString();
        return structuredClone(chat);
      },
      history: async (id) => pages[id],
      isChatRunConfirmedIdle: () => true,
      listChildren: () => [],
      listForChat: () => [],
      loadLayout: () => ({ favoriteChatIds: [] }),
      listTodos: async () => ({ items: [] }),
      generate: async () => ({
        text: JSON.stringify({
          verdict: 'completed',
          reason: 'Task merged and confirmed complete.',
          evidence: [{ chatId: 'root', seq: 2 }],
          openItems: [],
        }),
        provider: 'test',
        model: 'test-model',
      }),
    });

    await assert.rejects(() => service.assess('root', { mode: 'manual' }), { code: 'family_recent' });
    const assessment = await service.assess('root', { mode: 'immediate' });
    assert.equal(assessment.verdict, 'completed');
    assert.equal(assessment.graceMs, 0);

    const archived = await service.archive(assessment.id);
    assert.equal(archived.status, 'archived');
    assert.ok(chats[0].archivedAt);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('quick replies: archive_chat signal, auto heuristic and action validation', () => {
  const rows = (recs) => recs.map((rec, i) => ({ seq: i + 1, rec }));

  const integrated = computeQuickReplyChangeSignals(rows([
    { kind: 'localUser', text: 'Zintegruj zmiany' },
    sdk({ type: 'tool_call', name: 'mcp__cretli_bridge__smart_merge_report', args: { outcome: 'merged' } }),
    assistant('Zmiany zostały zintegrowane.'),
  ]), { id: 'c1' });
  assert.equal(integrated.taskCompleted, true);
  assert.equal(integrated.archivable, true);
  assert.deepEqual(resolveAutoQuickReplyActionTypes(integrated), ['archive_chat']);

  const asking = computeQuickReplyChangeSignals(rows([
    { kind: 'localUser', text: 'Zintegruj zmiany' },
    assistant('Zmiany zostały zintegrowane. Czy mam też zaktualizować dokumentację?'),
  ]), { id: 'c1' });
  assert.equal(asking.taskCompleted, false);

  const pinned = computeQuickReplyChangeSignals(rows([
    { kind: 'localUser', text: 'Done' },
    assistant('All done and merged.'),
  ]), { id: 'c1', operatorChat: true });
  assert.equal(pinned.archivable, false);
  assert.equal(pinned.taskCompleted, false);

  const ctx = { types: ['archive_chat'], skills: [] };
  assert.deepEqual(validateQuickReplyAction({ type: 'archive_chat' }, ctx), { type: 'archive_chat', mode: 'archive' });
  assert.deepEqual(validateQuickReplyAction({ type: 'archive_chat', mode: 'verify' }, ctx), { type: 'archive_chat', mode: 'verify' });
  assert.deepEqual(validateQuickReplyAction({ type: 'archive_chat', mode: 'archivist' }, ctx), { type: 'archive_chat', mode: 'archivist' });

  const parsed = parseQuickReplySuggestions(JSON.stringify([
    {
      mode: 'action',
      label: 'Zweryfikuj i zarchiwizuj',
      text: 'Zweryfikuj, czy zadanie jest zakończone, i wyświetl widget archiwizacji.',
      basis: 'zadanie zostało zintegrowane',
      action: { type: 'archive_chat', mode: 'verify' },
    },
    {
      mode: 'action',
      label: 'Sprawdź archiwizację',
      text: '',
      basis: 'można zamknąć czat',
      action: { type: 'archive_chat', mode: 'archivist' },
    },
  ]), { actions: ctx });
  assert.equal(parsed.length, 2);

  // Without a mode the click archives the chat itself; the label stands in for the empty text.
  const direct = parseQuickReplySuggestions(JSON.stringify([
    { mode: 'action', label: 'Archiwizuj czat', text: '', basis: 'zadanie zintegrowane', action: { type: 'archive_chat' } },
  ]), { actions: ctx });
  assert.equal(direct.length, 1);
  assert.deepEqual(direct[0].action, { type: 'archive_chat', mode: 'archive' });
  assert.equal(direct[0].text, 'Archiwizuj czat');
  assert.deepEqual(parsed[0].action, { type: 'archive_chat', mode: 'verify' });
  assert.deepEqual(parsed[1].action, { type: 'archive_chat', mode: 'archivist' });
});

test('chatArchiveNotice: renders optional check completion and archive now buttons', () => {
  const html = renderChatArchiveNoticeHtml(
    { remainingMs: 60_000, warnMs: 120_000, label: '1m', tone: 'warn' },
    (key) => key,
    { canCheckCompletion: true, canArchiveNow: true },
  );
  assert.match(html, /data-archive-notice-action="postpone"/);
  assert.match(html, /data-archive-notice-action="check"/);
  assert.match(html, /data-archive-notice-action="archive"/);
});

test('quick replies: restart_server signal, auto heuristic and label-only action', () => {
  const ev = (text) => [{ seq: 1, rec: assistant(text) }];
  const chat = { workspaceFolder: '/tmp/w' };
  assert.equal(computeQuickReplyChangeSignals(ev('Funkcja zadziała po następnym restarcie serwera.'), chat).restartNeeded, true);
  assert.equal(computeQuickReplyChangeSignals(ev('The change is live.'), chat).restartNeeded, false);
  assert.deepEqual(resolveAutoQuickReplyActionTypes({ restartNeeded: true }), ['restart_server']);
  const ctx = { types: ['restart_server'], skills: [] };
  const parsed = parseQuickReplySuggestions(JSON.stringify([
    { mode: 'action', label: 'Zrestartuj serwer', text: '', basis: 'zmiana w lib/', action: { type: 'restart_server' } },
  ]), { actions: ctx });
  assert.equal(parsed.length, 1);
  assert.deepEqual(parsed[0].action, { type: 'restart_server' });
  assert.equal(parsed[0].text, 'Zrestartuj serwer');
});

test('quick replies: integrate_todo needs a linked todo and a pending integration', () => {
  const ev = (text) => [{ seq: 1, rec: assistant(text) }];
  const linked = { workspaceFolder: '/tmp/w', todoId: 'todo-1' };
  const pending = computeQuickReplyChangeSignals(ev('Wynik czeka na integrację z workspace.'), linked);
  assert.equal(pending.integrationPending, true);
  assert.deepEqual(resolveAutoQuickReplyActionTypes(pending), ['integrate_todo']);
  assert.equal(computeQuickReplyChangeSignals(ev('Wynik czeka na integrację z workspace.'), { workspaceFolder: '/tmp/w' }).integrationPending, false);
  assert.equal(computeQuickReplyChangeSignals(ev('Czy zintegrować wynik?'), linked).integrationPending, false);

  const ctx = { types: ['integrate_todo'], skills: [] };
  assert.deepEqual(validateQuickReplyAction({ type: 'integrate_todo' }, ctx), { type: 'integrate_todo', mode: 'smart_merge' });
  assert.deepEqual(validateQuickReplyAction({ type: 'integrate_todo', mode: 'verify' }, ctx), { type: 'integrate_todo', mode: 'verify' });
  const parsed = parseQuickReplySuggestions(JSON.stringify([
    { mode: 'action', label: 'Zintegruj todo', text: '', basis: 'czeka na integrację', action: { type: 'integrate_todo' } },
  ]), { actions: ctx });
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].text, 'Zintegruj todo');
});
