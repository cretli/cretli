import './helpers/isolated-data-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ISOLATED_DATA_DIR as dataDir } from './helpers/isolated-data-dir.js';
import { addTodo, getTodo, updateTodo, getActiveTodosBackend, setTodosBackend } from '../lib/persist/todos-store.js';
import { closeDecisionStores, createDecision } from '../lib/decisions/decision-store.js';
import { executeDecision, syncDecisionCards } from '../lib/decisions/decision-adapters.js';
import { integrationContext } from '../lib/decisions/decision-context.js';
import { ensureWorktree, updateWorktreeState } from '../lib/worktree-manager.js';
import { prepareManualTodoIntegration, reportSmartMergeOutcome } from '../lib/workspace-watcher-integration.js';
import { startSmartMergeFromDecision } from '../lib/decisions/integration-smart-merge.js';
import { checkIntegrationUnlocked } from '../lib/integration-lock.js';
import { commitFile, createTempRepo, tempDir, worktreeConfig } from './helpers/temp-git-repo.js';

after(closeDecisionStores);

test('a done todo with changes left in its worktree gets a card that does not recommend confirm', async () => {
  const repo = createTempRepo();
  const base = tempDir('cretli-card-worktree-');
  try {
    const todo = (await addTodo(dataDir, repo.dir, { title: 'Worktree card', status: 'doing' })).item;
    const registryOptions = { dataDir };
    const created = ensureWorktree({ todoId: todo.id, workspaceFolder: repo.dir, mode: 'worktree', config: worktreeConfig(base), registryOptions });
    updateWorktreeState({ todoId: todo.id, registryOptions, executionState: 'active' });
    fs.writeFileSync(path.join(created.record.worktreePath, 'README.md'), 'changed by the task\n');
    await updateTodo(dataDir, repo.dir, todo.id, { status: 'done' });
    const prepared = await prepareManualTodoIntegration({ todoId: todo.id, workspaceFolder: repo.dir, dataDir });
    assert.equal(prepared.ok, true, prepared.reason);
    const done = await getTodo(dataDir, repo.dir, todo.id);
    assert.ok(done);
    // The card an older server left behind: same todo revision, "confirm" recommended.
    const old = await createDecision(dataDir, {
      ...integrationContext(done), kind: 'integration', workspaceFolder: repo.dir,
      subject: { todoId: done.id, updatedAt: done.updatedAt },
      dedupeKey: `integration:${repo.dir}:${done.id}`, recommended: 'confirm',
    });

    const backend = getActiveTodosBackend();
    let listReads = 0;
    setTodosBackend({ ...backend, listTodos(...args) {
      listReads++;
      return backend.listTodos(...args);
    } });
    try {
      await syncDecisionCards(dataDir, repo.dir);
      assert.equal(listReads, 0, 'advisory checks must reuse the read-only todo snapshot');
    } finally {
      setTodosBackend(backend);
    }

    for (let pass = 0; pass < 2; pass += 1) {
      const cards = (await syncDecisionCards(dataDir, repo.dir)).items.filter((card) => card.kind === 'integration');
      assert.equal(cards.length, 1);
      assert.notEqual(cards[0].id, old.id);
      assert.equal(cards[0].recommended, 'smart_merge');
      assert.deepEqual(cards[0].options.map((option) => option.id), ['smart_merge', 'confirm', 'reject', 'no_code']);
      assert.match(cards[0].summary, /still in its worktree/);
    }

    // Without a chat to take the harness from, nothing starts and the card stays answerable.
    const [card] = (await syncDecisionCards(dataDir, repo.dir)).items;
    assert.deepEqual(await executeDecision(card, 'smart_merge', dataDir), { ok: false, reason: 'smart_merge_no_chat' });

    const todoRow = { ...done, chatId: 'source-chat' };
    const getChat = async () => ({ id: 'source-chat', agentTransport: 'claude', model: 'test-model' });
    const start = (startChatRun) => startSmartMergeFromDecision({ dataDir, workspaceFolder: repo.dir, todo: todoRow, deps: { getChat, startChatRun } });
    const refused = await start(async () => { throw Object.assign(new Error('no adapter'), { code: 'adapter_unavailable' }); });
    assert.deepEqual(refused, { ok: false, reason: 'smart_merge_failed', detail: 'adapter_unavailable' });
    // A failed start leaves no lock behind, so the same card can be answered again.
    assert.equal(checkIntegrationUnlocked({ dataDir, workspaceFolder: repo.dir }).ok, true);

    const started = [];
    const result = await start(async (input) => { started.push(input); return { accepted: true }; });
    assert.equal(result.ok, true, result.detail);
    assert.equal(started[0].chatId, result.chatId);
    assert.match(started[0].prompt, /mode smart-merge/);
    assert.equal(checkIntegrationUnlocked({ dataDir, workspaceFolder: repo.dir }).lock.todoId, todo.id);
    // While the merge runs no new card asks the human about this todo.
    const during = (await syncDecisionCards(dataDir, repo.dir)).items.filter((row) => row.kind === 'integration');
    assert.deepEqual(during, []);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(repo.dir, { recursive: true, force: true });
  }
});

test('after an applied merge the card offers the branch commit and confirms through it', async () => {
  const repo = createTempRepo();
  const base = tempDir('cretli-card-merged-');
  try {
    const todo = (await addTodo(dataDir, repo.dir, { title: 'Merged card', status: 'doing' })).item;
    const registryOptions = { dataDir };
    const created = ensureWorktree({ todoId: todo.id, workspaceFolder: repo.dir, mode: 'worktree', config: worktreeConfig(base), registryOptions });
    updateWorktreeState({ todoId: todo.id, registryOptions, executionState: 'active' });
    // The worktree commit never reaches the branch; the same content is committed there by hand.
    commitFile(created.record.worktreePath, 'task.txt', 'task\n');
    await updateTodo(dataDir, repo.dir, todo.id, { status: 'done' });
    const prepared = await prepareManualTodoIntegration({ todoId: todo.id, workspaceFolder: repo.dir, dataDir });
    assert.equal(prepared.ok, true, prepared.reason);
    const before = (await syncDecisionCards(dataDir, repo.dir)).items.find((card) => card.kind === 'integration');
    assert.equal(before.recommended, 'smart_merge');

    commitFile(repo.dir, 'other.txt', 'other\n');
    const head = commitFile(repo.dir, 'task.txt', 'task\n');
    const reported = await reportSmartMergeOutcome({ todoId: todo.id, workspaceFolder: repo.dir, dataDir, outcome: 'merged' });
    assert.equal(reported.ok, true, reported.reason);
    const cards = (await syncDecisionCards(dataDir, repo.dir)).items.filter((card) => card.kind === 'integration');
    assert.equal(cards.length, 1);
    assert.equal(cards[0].recommended, `confirm_commit_${head}`);
    assert.deepEqual(cards[0].options.map((option) => option.id), ['smart_merge', `confirm_commit_${head}`, 'reject', 'no_code']);

    assert.deepEqual(await executeDecision(cards[0], `confirm_commit_${'0'.repeat(40)}`, dataDir), { ok: false, reason: 'unknown_option' });
    const confirmed = await executeDecision(cards[0], `confirm_commit_${head}`, dataDir);
    assert.equal(confirmed.ok, true, confirmed.reason);
    assert.equal(confirmed.item.integration.evidence.targetCommit, head);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(repo.dir, { recursive: true, force: true });
  }
});

test('the card offers confirm once the worktree changes reach the branch, without a todo change', async () => {
  const repo = createTempRepo();
  const base = tempDir('cretli-card-unblocked-');
  const realNow = Date.now;
  try {
    const todo = (await addTodo(dataDir, repo.dir, { title: 'Unblocked card', status: 'doing' })).item;
    const registryOptions = { dataDir };
    const created = ensureWorktree({ todoId: todo.id, workspaceFolder: repo.dir, mode: 'worktree', config: worktreeConfig(base), registryOptions });
    updateWorktreeState({ todoId: todo.id, registryOptions, executionState: 'active' });
    fs.writeFileSync(path.join(created.record.worktreePath, 'README.md'), 'changed by the task\n');
    await updateTodo(dataDir, repo.dir, todo.id, { status: 'done' });
    const prepared = await prepareManualTodoIntegration({ todoId: todo.id, workspaceFolder: repo.dir, dataDir });
    assert.equal(prepared.ok, true, prepared.reason);
    const cards = async () => (await syncDecisionCards(dataDir, repo.dir)).items.filter((card) => card.kind === 'integration');
    const [blocked] = await cards();
    assert.equal(blocked.recommended, 'smart_merge');

    // The blocker answer is reused for a minute, so each check below moves the clock past it.
    let offset = 0;
    const later = () => { offset += 120_000; Date.now = () => realNow() + offset; };
    commitFile(repo.dir, 'README.md', 'changed by the task\n');
    later();
    const [unblocked, ...rest] = await cards();
    assert.deepEqual(rest, []);
    assert.notEqual(unblocked.id, blocked.id);
    assert.equal(unblocked.recommended, 'confirm');

    // Reverted on the branch: the same todo revision gets a blocked card again.
    commitFile(repo.dir, 'README.md', 'reverted\n');
    later();
    const [again] = await cards();
    assert.equal(again.recommended, 'smart_merge');
    assert.notEqual(again.id, blocked.id);
  } finally {
    Date.now = realNow;
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(repo.dir, { recursive: true, force: true });
  }
});

/** A done todo awaiting integration whose result still sits in its worktree. */
async function blockedTodo(repo, base, title) {
  const todo = (await addTodo(dataDir, repo.dir, { title, status: 'doing' })).item;
  const registryOptions = { dataDir };
  const created = ensureWorktree({ todoId: todo.id, workspaceFolder: repo.dir, mode: 'worktree', config: worktreeConfig(base), registryOptions });
  updateWorktreeState({ todoId: todo.id, registryOptions, executionState: 'active' });
  fs.writeFileSync(path.join(created.record.worktreePath, 'README.md'), 'changed by the task\n');
  await updateTodo(dataDir, repo.dir, todo.id, { status: 'done' });
  const prepared = await prepareManualTodoIntegration({ todoId: todo.id, workspaceFolder: repo.dir, dataDir });
  assert.equal(prepared.ok, true, prepared.reason);
  return todo;
}

test('a list sync leaves Git checks to the full sync and reuses its fresh answer', async () => {
  const repo = createTempRepo();
  const base = tempDir('cretli-card-deferred-');
  try {
    await blockedTodo(repo, base, 'Deferred card');
    const timing = /** @type {Record<string, number>} */ ({});
    const listed = await syncDecisionCards(dataDir, repo.dir, timing, { deferGit: true });
    assert.equal(timing.deferredIntegration, 1);
    assert.equal(timing.integration, undefined, 'no Git check may run in a list sync');
    assert.equal(listed.items.some((card) => card.kind === 'integration'), false);

    const [full] = (await syncDecisionCards(dataDir, repo.dir)).items.filter((card) => card.kind === 'integration');
    assert.equal(full.recommended, 'smart_merge');
    const again = /** @type {Record<string, number>} */ ({});
    const cards = (await syncDecisionCards(dataDir, repo.dir, again, { deferGit: true })).items.filter((card) => card.kind === 'integration');
    assert.deepEqual(cards.map((card) => card.id), [full.id]);
    assert.equal(again.deferredIntegration, undefined, 'a fresh answer needs no further background sync');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(repo.dir, { recursive: true, force: true });
  }
});

test('a todo changed while Git runs gets no card for its old revision', async () => {
  const repo = createTempRepo();
  const base = tempDir('cretli-card-changed-');
  const backend = getActiveTodosBackend();
  try {
    const todo = await blockedTodo(repo, base, 'Changed during check');
    let reads = 0;
    // The first read is the snapshot of the sync; every later one sees the todo with a newer revision.
    setTodosBackend({ ...backend, async peekTodos(...args) {
      const doc = await backend.peekTodos(...args);
      reads += 1;
      if (reads === 1) return doc;
      return { ...doc, items: doc.items.map((row) => (row.id === todo.id ? { ...row, updatedAt: '2099-01-01T00:00:00.000Z' } : row)) };
    } });
    const cards = (await syncDecisionCards(dataDir, repo.dir)).items.filter((card) => card.kind === 'integration');
    assert.ok(reads > 1, 'the revision is read again after the Git check');
    assert.deepEqual(cards, []);
  } finally {
    setTodosBackend(backend);
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(repo.dir, { recursive: true, force: true });
  }
});
