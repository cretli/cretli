/**
 * `delegation_start` / `delegation_ack` retry a storage refusal that never
 * committed (`busy` + `not_committed` + `retryable`), never an
 * `unknown_commit`, and surface an infra cause once every attempt expired.
 *
 * The queue-pressure test drives the real MCP tool handlers with a fake client
 * whose start/ack each write one row through a real storage worker host that is
 * kept busy by protected-class work, so `normal` writes expire in its queue.
 * It only imports `DELEGATION_MCP_TOOLS`, so the same file also runs against
 * the pre-change code (the numbers it prints then show the expirations).
 */
import './helpers/isolated-data-dir.js';
import './fixtures/fake-transport.js';
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createStorageWorkerHost } from '../lib/storage/worker-host.js';
import { StorageError, STORAGE_ERROR_CODES } from '../lib/storage/errors.js';
import { DEFAULT_STORAGE_DB_FILENAME } from '../lib/storage/db-lifecycle.js';
import * as delegationTools from '../lib/mcp/builtin/delegation-tools.js';
import * as classify from '../lib/delegation-cycle-classify.js';
import { addChat } from '../lib/persist/chats-legacy-store.js';
import { legacyChatsBackend } from '../lib/persist/chats-persist.js';
import { createChatsRuntime, getActiveChatsRuntime, setActiveChatsRuntime } from '../lib/persist/chats-runtime.js';
import { writeChatPlanFile, readChatPlanDocument } from '../lib/chat-plan-persist.js';
import { createDelegationService } from '../lib/delegation-service.js';
import { getDelegationById } from '../lib/persist/delegations-persist.js';
import { registerMockChatRunAdapter, resetMockChatRuns } from '../lib/chat-run/mock-adapter.ts';

const { DELEGATION_MCP_TOOLS } = delegationTools;
const HANDLERS_PATH = fileURLToPath(new URL('./fixtures/storage-worker-handlers.js', import.meta.url));
const PARENT_CHAT_ID = 'parent-chat-storage-retry';

const startTool = DELEGATION_MCP_TOOLS.find((tool) => tool.name === 'delegation_start');
const ackTool = DELEGATION_MCP_TOOLS.find((tool) => tool.name === 'delegation_ack');

/** @type {string} */
let workspace;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-deleg-retry-ws-'));
  delegationTools.resetDelegationStorageRetryStats?.();
  classify.resetDelegationToolFailures?.();
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

function expiredInQueue() {
  return new StorageError(STORAGE_ERROR_CODES.BUSY, 'Storage request expired in queue', {
    retryable: true,
    details: { operation: 'deadline', commitState: 'not_committed' },
  });
}

function unknownCommit() {
  return new StorageError(STORAGE_ERROR_CODES.UNKNOWN_COMMIT, 'Storage worker lost the in-flight command', {
    details: { operation: 'worker_lost', commitState: 'unknown' },
  });
}

/** @param {number} [ms] */
const noSleep = async (ms) => { void ms; };

/**
 * Fake parent client: chat lookup, a start that may run a storage write and an
 * ack that may run a storage write.
 *
 * @param {{ start?: (args: any) => Promise<void>, ack?: (args: any) => Promise<void> }} hooks
 */
function fakeClient(hooks) {
  const calls = { start: 0, ack: 0 };
  const chat = { id: PARENT_CHAT_ID, workspaceFolder: workspace, title: 'Parent' };
  return {
    calls,
    client: {
      async getChat() { return chat; },
      async startDelegation(args) {
        calls.start += 1;
        if (hooks.start) await hooks.start(args);
        return {
          ok: true,
          status: 202,
          replayed: false,
          delegation: {
            id: `deleg-${args.idempotencyKey}`,
            parentChatId: PARENT_CHAT_ID,
            childChatId: `child-${args.idempotencyKey}`,
            status: 'starting',
            executor: { transport: args.harness, model: args.model },
          },
        };
      },
      async getDelegation({ delegationId }) {
        return { id: delegationId, parentChatId: PARENT_CHAT_ID, status: 'completed', executor: { transport: 'claude', model: 'm' } };
      },
      async acknowledgeDelegation(args) {
        calls.ack += 1;
        if (hooks.ack) await hooks.ack(args);
        return {
          ok: true,
          delegation: {
            id: args.delegationId,
            parentChatId: PARENT_CHAT_ID,
            status: 'completed',
            acknowledgedReason: args.reason,
            acknowledgedAt: new Date().toISOString(),
            unverified: false,
            executor: { transport: 'claude', model: 'm' },
          },
        };
      },
    },
  };
}

function session() {
  return { chatId: PARENT_CHAT_ID, workspaceFolder: workspace };
}

/** @param {string} key */
function startArgs(key) {
  return { harness: 'claude', model: 'claude-sonnet-5-5', idempotency_key: key, task_text: `task ${key}` };
}

describe('runWithDelegationStorageRetry', () => {
  it('retries a not_committed queue expiry and succeeds', async () => {
    let calls = 0;
    const value = await delegationTools.runWithDelegationStorageRetry('delegation_start', session(), async () => {
      calls += 1;
      if (calls < 3) throw expiredInQueue();
      return 'ok';
    }, { sleep: noSleep });
    assert.equal(value, 'ok');
    assert.equal(calls, 3);
    const stats = delegationTools.readDelegationStorageRetryStats();
    assert.equal(stats.retried, 2);
    assert.equal(stats.recovered, 1);
    assert.equal(stats.exhausted, 0);
    assert.deepEqual(classify.listDelegationToolFailures(PARENT_CHAT_ID), []);
  });

  it('waits with growing backoff between attempts', async () => {
    /** @type {number[]} */
    const waits = [];
    await assert.rejects(delegationTools.runWithDelegationStorageRetry('delegation_ack', session(), async () => {
      throw expiredInQueue();
    }, { sleep: async (ms) => { waits.push(ms); }, random: () => 0 }));
    assert.deepEqual(waits, [...delegationTools.DELEGATION_STORAGE_RETRY_DELAYS_MS]);
    assert.equal(delegationTools.DELEGATION_STORAGE_RETRY_ATTEMPTS, 3);
  });

  it('never retries commitState unknown', async () => {
    let calls = 0;
    const err = unknownCommit();
    await assert.rejects(
      delegationTools.runWithDelegationStorageRetry('delegation_start', session(), async () => {
        calls += 1;
        throw err;
      }, { sleep: noSleep }),
      (thrown) => thrown === err,
    );
    assert.equal(calls, 1);
    assert.equal(delegationTools.readDelegationStorageRetryStats().retried, 0);
    const failures = classify.listDelegationToolFailures(PARENT_CHAT_ID);
    assert.equal(failures.length, 1);
    assert.equal(failures[0].storageExpiry, false);
  });

  it('never retries a busy error that is not retryable or lacks not_committed', async () => {
    for (const err of [
      new StorageError(STORAGE_ERROR_CODES.BUSY, 'Storage request expired in queue', { retryable: false, details: { commitState: 'not_committed' } }),
      new StorageError(STORAGE_ERROR_CODES.BUSY, 'Storage request expired in queue', { retryable: true, details: { commitState: 'unknown' } }),
      new Error('Storage request expired in queue'),
    ]) {
      let calls = 0;
      await assert.rejects(delegationTools.runWithDelegationStorageRetry('delegation_start', session(), async () => {
        calls += 1;
        throw err;
      }, { sleep: noSleep }));
      assert.equal(calls, 1, err.message);
    }
  });

  it('after the last attempt throws an error with an infra cause', async () => {
    let calls = 0;
    const err = await delegationTools.runWithDelegationStorageRetry('delegation_ack', session(), async () => {
      calls += 1;
      throw expiredInQueue();
    }, { sleep: noSleep }).then(() => null, (e) => e);
    assert.ok(err, 'expected a rejection');
    assert.equal(calls, 3);
    assert.equal(err.code, delegationTools.DELEGATION_STORAGE_EXPIRED_CODE);
    assert.equal(err.infraCause, 'storage_queue_expired');
    assert.equal(err.reason, 'infra:storage_queue_expired');
    assert.equal(err.details.commitState, 'not_committed');
    assert.ok(classify.isRetryableStorageQueueRefusal(err.cause));
    // The same text the cycle metrics classify as infra.
    assert.ok(classify.isStorageQueueExpiryText(err.message));
    assert.equal(classify.isStructuredInfraDelegationOutcome({ status: 'failed', error: err.message }), true);
    const stats = delegationTools.readDelegationStorageRetryStats();
    assert.equal(stats.exhausted, 1);
    const failures = classify.listDelegationToolFailures(PARENT_CHAT_ID);
    assert.equal(failures.length, 1);
    assert.equal(failures[0].tool, 'delegation_ack');
    assert.equal(failures[0].storageExpiry, true);
  });

  it('a later successful call forgets the earlier failures of the chat', async () => {
    await assert.rejects(delegationTools.runWithDelegationStorageRetry('delegation_ack', session(), async () => {
      throw expiredInQueue();
    }, { sleep: noSleep }));
    await assert.rejects(delegationTools.runWithDelegationStorageRetry('delegation_start', session(), async () => {
      throw new Error('review recheck refused');
    }, { sleep: noSleep }));
    assert.equal(classify.listDelegationToolFailures(PARENT_CHAT_ID).length, 2);
    await delegationTools.runWithDelegationStorageRetry('delegation_start', session(), async () => 'ok', { sleep: noSleep });
    assert.deepEqual(classify.listDelegationToolFailures(PARENT_CHAT_ID), []);
  });

  it('follows the cause chain of a wrapped refusal', () => {
    const wrapped = new Error('start failed', { cause: expiredInQueue() });
    assert.equal(classify.isRetryableStorageQueueRefusal(wrapped), true);
    assert.equal(classify.isRetryableStorageQueueRefusal(new Error('x', { cause: unknownCommit() })), false);
  });
});

describe('delegation_start / delegation_ack MCP handlers', () => {
  it('delegation_start succeeds after a simulated queue expiry', async () => {
    let failOnce = true;
    const { client, calls } = fakeClient({
      start: async () => {
        if (failOnce) {
          failOnce = false;
          throw expiredInQueue();
        }
      },
    });
    const result = await startTool.handler(startArgs('k-start-1'), { client, session: session() });
    assert.equal(calls.start, 2);
    assert.notEqual(result.isError, true);
    assert.match(JSON.stringify(result), /deleg-k-start-1/);
  });

  it('delegation_ack succeeds after a simulated queue expiry', async () => {
    let failures = 2;
    const { client, calls } = fakeClient({
      ack: async () => {
        if (failures > 0) {
          failures -= 1;
          throw expiredInQueue();
        }
      },
    });
    const result = await ackTool.handler({ delegation_id: 'deleg-ack-1' }, { client, session: session() });
    assert.equal(calls.ack, 3);
    assert.match(JSON.stringify(result), /Acknowledged delegation deleg-ack-1/);
  });

  it('delegation_ack does not retry an unknown_commit', async () => {
    const { client, calls } = fakeClient({ ack: async () => { throw unknownCommit(); } });
    await assert.rejects(ackTool.handler({ delegation_id: 'deleg-ack-2' }, { client, session: session() }), /lost the in-flight/);
    assert.equal(calls.ack, 1);
  });
});

describe('queue pressure: 200 delegation_start + 200 delegation_ack', () => {
  /** @type {string} */
  let dbDir;
  beforeEach(() => {
    dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-deleg-retry-db-'));
  });
  afterEach(() => {
    fs.rmSync(dbDir, { recursive: true, force: true });
  });

  it('every write lands exactly once with a slowed storage worker', { timeout: 120_000 }, async (t) => {
    const OPS = 200;
    // Parallel tool calls in flight (like many orchestrators sharing one server).
    const CONCURRENCY = 16;
    // The worker stalls (one protected `claim` handler holding the single
    // worker thread) for longer than the queue age, a few times during the run:
    // every `normal` write queued behind a stall expires, as on an overloaded
    // server. A stall is shorter than the retry window, so the retried call
    // finds a drained queue. Stall length > queue age is what makes the test
    // independent of the machine's fsync speed.
    const QUEUE_AGE_MS = 1000;
    const STALL_MS = 2000;
    const STALL_AT = [0, 130, 260];
    const host = createStorageWorkerHost({ dbDir, handlersPath: HANDLERS_PATH, maxQueueAgeMs: QUEUE_AGE_MS });
    await host.start();
    await host.command('setup', {});
    let expirations = 0;
    let otherErrors = 0;
    /**
     * @param {string} k
     */
    async function write(k) {
      try {
        await host.command('put', { k, v: '1' });
      } catch (err) {
        if (classify.isRetryableStorageQueueRefusal?.(err) ?? /expired in queue/.test(String(err?.message))) expirations += 1;
        else otherErrors += 1;
        throw err;
      }
    }
    const { client, calls } = fakeClient({
      start: (args) => write(`start:${args.idempotencyKey}`),
      ack: (args) => write(`ack:${args.delegationId}`),
    });
    /** @type {Array<() => Promise<any>>} */
    const jobs = [];
    for (let i = 0; i < OPS; i += 1) {
      jobs.push(() => startTool.handler(startArgs(`p-${i}`), { client, session: session() }));
      jobs.push(() => ackTool.handler({ delegation_id: `p-ack-${i}` }, { client, session: session() }));
    }
    /** @type {PromiseSettledResult<any>[]} */
    const settled = new Array(jobs.length);
    /** @type {Promise<unknown>[]} */
    const pressure = [];
    let next = 0;
    async function lane() {
      while (next < jobs.length) {
        const index = next;
        next += 1;
        if (STALL_AT.includes(index)) {
          pressure.push(host.command('spin', { ms: STALL_MS }, { priority: 'claim' }));
        }
        try {
          settled[index] = { status: 'fulfilled', value: await jobs[index]() };
        } catch (reason) {
          settled[index] = { status: 'rejected', reason };
        }
      }
    }
    await Promise.all(Array.from({ length: CONCURRENCY }, () => lane()));
    await Promise.allSettled(pressure);
    await host.close({ timeoutMs: 5000 });
    const rejected = settled.filter((s) => s.status === 'rejected');
    const retries = (calls.start + calls.ack) - 2 * OPS;
    const db = new DatabaseSync(path.join(dbDir, DEFAULT_STORAGE_DB_FILENAME));
    const rows = db.prepare('SELECT k, count(*) AS n FROM test_kv GROUP BY k').all();
    db.close();
    const numbers = {
      operations: 2 * OPS,
      storageExpirations: expirations,
      otherStorageErrors: otherErrors,
      retriedCalls: retries,
      failedToolCalls: rejected.length,
      distinctRows: rows.length,
      duplicateRows: rows.filter((r) => Number(r.n) !== 1).length,
      retryStats: delegationTools.readDelegationStorageRetryStats?.() ?? null,
    };
    t.diagnostic(`queue-pressure ${JSON.stringify(numbers)}`);
    // Pressure took effect: writes expired and were retried.
    assert.ok(expirations > 0, 'the slowed worker must expire some writes');
    assert.ok(retries > 0, 'expired writes must be retried');
    // No tool call failed and every record exists exactly once.
    assert.equal(rejected.length, 0, rejected.slice(0, 3).map((r) => String(r.reason?.message)).join(' | '));
    assert.equal(otherErrors, 0);
    assert.equal(rows.length, 2 * OPS);
    assert.equal(numbers.duplicateRows, 0);
    const keys = new Set(rows.map((r) => r.k));
    for (let i = 0; i < OPS; i += 1) {
      assert.ok(keys.has(`start:p-${i}`));
      assert.ok(keys.has(`ack:p-ack-${i}`));
    }
  });
});

describe('delegation service: executor chat creation under storage pressure', () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-deleg-retry-svc-'));
  const service = createDelegationService({
    workspaceDirForAgent: () => project,
    isModelAvailable: () => true,
  });
  /** @type {ReturnType<typeof getActiveChatsRuntime> | null} */
  let previousRuntime = null;

  /**
   * Install a chats runtime whose `addChat` refuses the first `failures`
   * calls the way an expired queued storage write does.
   *
   * @param {number} failures
   * @param {() => Error} [makeError]
   */
  function failAddChat(failures, makeError = expiredInQueue) {
    let left = failures;
    const counter = { calls: 0 };
    const backend = {
      ...legacyChatsBackend,
      addChat: async (/** @type {any[]} */ ...args) => {
        counter.calls += 1;
        if (left > 0) {
          left -= 1;
          throw makeError();
        }
        return legacyChatsBackend.addChat(...args);
      },
    };
    previousRuntime = setActiveChatsRuntime(createChatsRuntime({ backend, backendKind: 'legacy' }));
    return counter;
  }

  beforeEach(() => {
    resetMockChatRuns();
    registerMockChatRunAdapter('testfake');
  });
  afterEach(() => {
    if (previousRuntime) setActiveChatsRuntime(previousRuntime);
    previousRuntime = null;
  });

  /** @param {string} title */
  function planChat(title) {
    const chat = addChat(`sess-${title}`, title, null, project, 'planner-model', { agentTransport: 'testfake', sdkMode: 'plan' });
    writeChatPlanFile({ cwd: project, chatId: chat.id, title: 'Plan', markdown: '# Plan\n\n- step', sourceTurnId: 'turn-1' });
    return chat;
  }

  /** @param {any} chat @param {string} key */
  const request = (chat, key) => ({
    parentChatId: chat.id,
    executor: { transport: 'testfake', model: 'testfake/test' },
    planRevision: readChatPlanDocument({ cwd: project, chatId: chat.id }).revision,
    idempotencyKey: key,
  });

  it('retries a not_committed queue expiry of the child chat write and starts the job', async () => {
    const parent = planChat('svc-retry-ok');
    const counter = failAddChat(2);
    const result = await service.createAndStart(request(parent, 'svc-retry-ok'));
    assert.equal(result.ok, true, result.error || '');
    assert.equal(counter.calls, 3);
    assert.ok(result.delegation?.childChatId);
    assert.notEqual(getDelegationById(result.delegation.id).status, 'failed');
  });

  it('after 3 expiries fails the job with the storage cause in the error', async () => {
    const parent = planChat('svc-retry-exhausted');
    const counter = failAddChat(5);
    const result = await service.createAndStart(request(parent, 'svc-retry-exhausted'));
    assert.equal(result.ok, false);
    assert.equal(result.code, 'child_create_failed');
    assert.equal(counter.calls, 3);
    assert.ok(classify.isStorageQueueExpiryText(result.error), result.error);
    const row = getDelegationById(result.delegation.id);
    assert.equal(row.status, 'failed');
    assert.equal(classify.isStorageQueueExpiryDelegation(row), true);
  });

  it('never repeats an unknown_commit of the child chat write', async () => {
    const parent = planChat('svc-retry-unknown');
    const counter = failAddChat(5, unknownCommit);
    const result = await service.createAndStart(request(parent, 'svc-retry-unknown'));
    assert.equal(result.ok, false);
    assert.equal(result.code, 'child_create_failed');
    assert.equal(counter.calls, 1);
    assert.equal(result.error, 'Could not create the executor chat.');
  });

  it('an MCP retry after a partial write resumes the job through the real createAndStart', async () => {
    const parent = planChat('svc-mcp-resume');
    const key = 'svc-mcp-resume';
    /** @type {any[]} */
    const results = [];
    let calls = 0;
    const client = {
      async getChat() { return parent; },
      async startDelegation() {
        calls += 1;
        const result = await service.createAndStart(request(parent, key));
        results.push(result);
        // The first call committed the job and its executor chat, then a
        // trailing write of the same call expired in the storage queue.
        if (calls === 1) throw expiredInQueue();
        return result;
      },
    };
    const toolResult = await startTool.handler(
      { harness: 'testfake', model: 'testfake/test', idempotency_key: key, task_text: 'resume after partial write' },
      { client, session: { chatId: parent.id, workspaceFolder: project } },
    );
    assert.notEqual(toolResult.isError, true, JSON.stringify(toolResult));
    assert.equal(calls, 2, 'the MCP layer repeated the refused call once');
    assert.equal(results[0].ok, true, results[0].error || '');
    assert.equal(results[0].replayed, false);
    // The repeat hit the idempotency key and resumed the stored job.
    assert.equal(results[1].ok, true, results[1].error || '');
    assert.equal(results[1].replayed, true, 'resumeExistingDelegation replayed the stored job');
    assert.equal(results[1].delegation.id, results[0].delegation.id);
    assert.equal(results[1].delegation.childChatId, results[0].delegation.childChatId);
    assert.match(JSON.stringify(toolResult), new RegExp(results[0].delegation.id));
    const row = getDelegationById(results[0].delegation.id);
    assert.notEqual(row.status, 'failed');
    // A recovered call leaves no failure evidence for the Watcher close.
    assert.deepEqual(classify.listDelegationToolFailures(parent.id), []);
  });

  it('the MCP tool remembers a storage-caused child_create_failed as a storage expiry', async () => {
    const client = {
      async getChat() { return { id: PARENT_CHAT_ID, workspaceFolder: workspace, title: 'Parent' }; },
      async startDelegation() {
        return { ok: false, status: 500, code: 'child_create_failed', error: 'Could not create the executor chat (Storage request expired in queue).' };
      },
    };
    await assert.rejects(startTool.handler(startArgs('k-child-fail'), { client, session: session() }));
    const failures = classify.listDelegationToolFailures(PARENT_CHAT_ID);
    assert.equal(failures.length, 1);
    assert.equal(failures[0].storageExpiry, true);
  });
});
