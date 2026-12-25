import { maskSecrets } from '../../decisions/mask-secrets.js';
import { open, realpath, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createConnection } from 'node:net';
import { isAbsolute, posix } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { getConsentWidgetBridge } from '../../chat-widgets/types/consent.js';
import { createRunConsentRegistry } from '../../devices/run-consent.js';
import { getBuiltinMcpRuntimeDeps } from './runtime-deps.js';
import { mcpToolResult } from './result.js';

const actions = ['smart_970', 'swap_16g', 'thermald_restart', 'trim_root', 'apt_clean', 'install_sysbench', 'admin_update'];
const fail = error => mcpToolResult(error, { ok: false, error }, true);
const origin = 'https://cretli-admin.local:9443';
const SHELL_TTL_MS = 300_000;
const SHELL_MAX_COMMAND = 4096;
const SHELL_MAX_CWD = 1024;
const SHELL_COMMAND_RE = /^[\x20-\x7e\n\t]+$/;
const SHELL_CWD_RE = /^[\x20-\x7e]+$/;

function broker(data) {
  return new Promise((resolve, reject) => {
    const socket = createConnection('/run/cretli-admin/broker.sock');
    let body = '';
    socket.setEncoding('utf8');
    socket.setTimeout(3000, () => socket.destroy(new Error('timeout')));
    socket.once('error', reject);
    socket.once('connect', () => socket.write(JSON.stringify(data) + '\n'));
    socket.on('data', chunk => {
      body += chunk;
      if (body.length > 1048576) socket.destroy(new Error('size'));
    });
    socket.once('end', () => {
      try {
        const value = JSON.parse(body);
        if (value.error) throw new Error(value.error);
        resolve(value);
      } catch (error) { reject(error); }
    });
  });
}

async function readRelease() {
  const file = await open(new URL('../../../admin/release.signed', import.meta.url),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 96000) throw new Error('size');
    const buffer = Buffer.alloc(stat.size);
    const { bytesRead } = await file.read(buffer);
    if (bytesRead !== stat.size) throw new Error('size');
    return buffer.toString('latin1');
  } finally { await file.close(); }
}

async function defaultInspectCwd(rawPath) {
  const cwd = await realpath(rawPath);
  const info = await stat(cwd);
  if (!info.isDirectory()) throw new Error('not-directory');
  return { cwd, cwdId: [info.dev, info.ino] };
}

export function createAdminTools(call = broker, release = readRelease, inspectCwd = defaultInspectCwd,
    analyze = async (input, lang, publish) => (await import('../../admin-review.js'))
      .reviewAdminAction(input, lang, undefined, undefined, undefined, publish)) {
  const jobs = new Map();
  let recovery;
  const checks = new Map();
  function save(row) {
    try { recovery?.save(row); }
    catch { console.warn('Admin request recovery unavailable'); }
  }
  // Expose only a small owner-facing projection. Never return broker credentials or stdout.
  function pendingAlerts() {
    const alerts = [];
    for (const [id, job] of jobs) {
      if (job.status !== 'pending' || checks.has(id)) continue;
      const expiresAt = consent.get(id)?.expiresAt;
      if (expiresAt > Date.now()) alerts.push({ id, chatId: job.chatId, expiresAt });
    }
    return alerts;
  }
  function history() {
    return [...jobs.values()].filter(job => job.record)
      .sort((a, b) => b.record.at - a.record.at)
      .map(job => ({
        approvalMethod: job.record.approvalMethod, at: job.record.at, command: job.record.command, ref: job.ref,
        assessments: job.record.assessments, status: job.status,
        code: Number.isInteger(job.result?.code) ? job.result.code : null,
      }));
  }
  function track(prompt, job) {
    job.record = { at: Date.now(), command: maskSecrets(job.input.command || job.input.action), assessments: {} };
    jobs.set(prompt.id, job);
    job.deadline = Date.now() + (job.shell ? 22 : 15) * 60_000;
    save({ id: prompt.id, description: prompt.description, expiresAt: prompt.expiresAt,
      until: job.deadline, job });
    void watch(prompt, job);
  }
  function restore(store) {
    recovery = store;
    getConsentWidgetBridge().attach('admin_run', consent);
    let rows;
    try { rows = store?.load() ?? []; }
    catch { console.warn('Admin request recovery unavailable'); return; }
    for (const row of rows) {
      const { id, description, expiresAt, until, job } = row;
      if (jobs.has(id) || !job?.chatId || !(until > Date.now())) continue;
      if (['done', 'expired', 'denied', 'unknown'].includes(job.status)) {
        jobs.set(id, job);
        setTimeout(() => jobs.delete(id), until - Date.now()).unref();
        continue;
      }
      if (!['pending', 'running'].includes(job.status) || !/^[a-f0-9]{64}$/.test(job.token) ||
          job.deadline !== until || !Number.isFinite(expiresAt)) continue;
      const prompt = { id, chatId: job.chatId, ref: job.ref, description, expiresAt };
      if (job.status === 'pending' && expiresAt > Date.now()) consent.request(prompt, { id, expiresAt });
      jobs.set(id, job);
      // The broker alone knows whether the owner signed while the server was down.
      const ready = Promise.withResolvers();
      checks.set(id, ready.promise);
      void watch(prompt, job, ready.resolve);
    }
  }
  const consent = createRunConsentRegistry({
    singleUse: true, timeoutMs: 120000, text: () => '',
    describe: ({ id, chatId, description, ref, expiresAt, purpose, embedded }) => ({ id, chatId, description, ref, expiresAt, ...(purpose ? { purpose } : {}), ...(embedded ? { embedded } : {}) }),
  });
  async function review(id, chatId, lang, after) {
    const job = jobs.get(id);
    if (checks.has(id)) await checks.get(id);
    const live = () => job?.status === 'pending' && job.chatId === chatId && consent.get(id)?.expiresAt > Date.now();
    if (!live()) return null;
    const language = lang === 'pl' ? 'pl' : 'en';
    job.reviews ??= {};
    // Each client waits for the next snapshot of the same model calls.
    if (!job.reviews[language]) {
      /** @type {{ revision: number, changed: PromiseWithResolvers<void>, analysis?: any, done?: Promise<void>, finished?: boolean }} */
      const run = { revision: 0, changed: Promise.withResolvers() };
      job.reviews[language] = run;
      const publish = analysis => {
        if (analysis && job.record && live()) {
          job.record.assessments[language] = (analysis.reviews || [analysis])
            .filter(row => row.model && row.level)
            .map(({ model, level }) => ({ model: maskSecrets(model), level }));
          // Preserve received verdicts across restarts without serializing promises.
          const { reviews, ...snapshot } = job;
          const prompt = /** @type {Record<string, any>} */ (consent.get(id));
          save({ id, description: prompt.description, expiresAt: prompt.expiresAt,
            until: job.deadline, job: snapshot });
        }
        run.analysis = analysis;
        run.revision++;
        run.changed.resolve();
        run.changed = Promise.withResolvers();
      };
      run.done = Promise.resolve().then(() => analyze(job.input, language, publish))
        .catch(() => null).then(analysis => {
          run.finished = true;
          publish(analysis);
          if (!analysis && job.reviews?.[language] === run) delete job.reviews[language];
        });
    }
    const run = job.reviews[language];
    const progressive = Number.isInteger(after) && after >= 0;
    if (!progressive) await run.done;
    else if (!run.finished && run.revision <= after) await run.changed.promise;
    if (!live()) return null;
    return { ref: job.ref, sha256: job.sha256, analysis: run.analysis,
      ...(progressive && { revision: run.revision, lang: language, pending: !run.finished }) };
  }
  async function answer(id, chatId, decision) {
    const job = jobs.get(id);
    if (checks.has(id)) await checks.get(id);
    if (job?.status !== 'pending' || !(consent.get(id)?.expiresAt > Date.now()) || job.chatId !== chatId) return { ok: false, status: 404 };
    if (decision === 'once') return { ok: true, url: origin + '/#' + job.token };
    if (decision !== 'deny') return { ok: false, status: 400 };
    try {
      await call({ op: 'cancel', token: job.token });
      job.status = 'denied';
      save({ id, until: Date.now() + 600000, job: { chatId, ref: job.ref, record: job.record, status: 'denied' } });
      return consent.resolve(id, 'deny', { chatId });
    } catch { return { ok: false, status: 409 }; }
  }
  async function watch(prompt, job, ready = null) {
    const { id, chatId } = prompt;
    let failures = 0;
    const deadline = job.deadline;
    try {
      while (Date.now() < deadline) {
        if (!ready || failures) await sleep(job.fast ? 250 : 1000, undefined, { ref: false });
        if (job.status === 'denied') return;
        let state;
        try {
          state = await call({ op: 'status', token: job.token });
          failures = 0;
        } catch (error) {
          if (job.update && error.message !== 'refused' && ++failures <= 45) continue;
          throw error;
        }
        if (ready) {
          ready();
          ready = null;
          checks.delete(id);
        }
        if (job.status === 'denied') return;
        if (state.status === 'pending') {
          if (Date.now() >= prompt.expiresAt) { job.status = 'expired'; return; }
          continue;
        }
        if (!['running', 'done'].includes(state.status)) break;
        if (job.record && ['phone', 'passkey'].includes(state.approvalMethod)) {
          job.record.approvalMethod = state.approvalMethod;
        }
        if (state.status === 'running' && job.status === 'pending') {
          job.status = 'running';
          delete job.input;
          delete job.reviews;
          save({ id, expiresAt: prompt.expiresAt, until: deadline, job });
        }
        job.status = state.status;
        consent.resolve(id, 'once', { chatId });
        if (state.status === 'done') {
          job.result = state.result;
          return;
        }
      }
      job.status = 'unknown';
    } catch {
      if (job.status !== 'denied') job.status = Date.now() >= prompt.expiresAt && job.status === 'pending' ? 'expired' : 'unknown';
    } finally {
      // Never send cancel on a lost status response: it could stop a running shell.
      ready?.();
      checks.delete(id);
      consent.expire(id);
      delete job.token;
      delete job.input;
      delete job.reviews;
      save({ id, until: Date.now() + 600000, job });
      setTimeout(() => jobs.delete(id), 600000).unref();
    }
  }
  const tools = [{
    name: 'admin_request', readOnly: false,
    description: 'Request one predefined Kubuntu operation. admin_update requires a signed admin/release.signed file. Creates an owner-only passkey consent card. Never ask for a password or pairing code. Wait with admin_status using the returned id. Do not retry denied, expired or unknown operations.',
    inputSchema: { type: 'object', properties: { action: { type: 'string', enum: actions } }, required: ['action'], additionalProperties: false },
    async handler(args, { session }) {
      const chatId = session?.chatId;
      if (!getBuiltinMcpRuntimeDeps().chatWidgetStore || !/^[a-zA-Z0-9-]{1,128}$/.test(chatId || '') ||
          !actions.includes(args.action) || Object.keys(args).length !== 1) return fail('invalid-admin-request');
      getConsentWidgetBridge().attach('admin_run', consent);
      let ticket;
      const input = { op: 'request', action: args.action, chat: chatId };
      const update = args.action === 'admin_update';
      if (update) {
        try { input.bundle = await release(); }
        catch { return fail('admin-release-unavailable'); }
        if (input.bundle.length > 96000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(input.bundle)) {
          return fail('invalid-admin-release');
        }
      }
      try { ticket = await call(input); }
      catch { return fail('admin-unavailable-or-not-paired'); }
      if (ticket.origin !== origin || !/^[a-f0-9]{64}$/.test(ticket.token)) return fail('invalid-admin-ticket');
      const prompt = consent.request({ chatId, description: ticket.description, ref: ticket.id });
      const job = { chatId, update, ref: ticket.id, input: { action: args.action, description: ticket.description }, token: ticket.token, status: 'pending' };
      track(prompt, job);
      const data = { id: prompt.id, status: 'pending', ref: ticket.id };
      return mcpToolResult(JSON.stringify(data), data);
    },
  }, {
    name: 'admin_status', readOnly: false,
    description: 'Wait up to 10 seconds for a Cretli Admin result in this chat. Repeat only while pending or running.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
    async handler({ id }, { session, signal }) {
      const job = jobs.get(id);
      if (!job || job.chatId !== session?.chatId) return fail('admin-request-not-found');
      for (let i = 0; i < 40 && ['pending', 'running'].includes(job.status); i++) await sleep(250, undefined, { signal });
      const data = { status: job.status, result: job.result };
      if (job.record?.approvalMethod) data.approvalMethod = job.record.approvalMethod;
      return mcpToolResult(JSON.stringify(data), data, job.status === 'done' && job.result?.code !== 0);
    },
  }, {
    name: 'admin_shell', readOnly: false,
    description: 'Request one non-interactive root shell command (bash) on Kubuntu when no predefined admin_request action fits. Creates an owner-only passkey consent widget in chat (5-minute timeout, full command, cwd and SHA-256 shown inside the Admin frame before signing). Printable ASCII, tab and newline only (max 4096 chars). Never ask for a password or pairing code. Wait with admin_status using the returned id. Do not retry denied, expired or unknown operations.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', minLength: 1, maxLength: SHELL_MAX_COMMAND },
        cwd: { type: 'string', minLength: 1, maxLength: SHELL_MAX_CWD },
      },
      required: ['command'],
      additionalProperties: false,
    },
    // `purpose` and `embedded` (another card shows the signing step) come only from Cretli's own callers;
    // MCP calls pass a session and a signal.
    async handler(args, { session, purpose = '', embedded = false }) {
      const chatId = session?.chatId;
      const keys = Object.keys(args || {});
      if (!getBuiltinMcpRuntimeDeps().chatWidgetStore || !/^[a-zA-Z0-9-]{1,128}$/.test(chatId || '') ||
          !keys.every(k => k === 'command' || k === 'cwd')) return fail('invalid-admin-shell');
      const command = args.command;
      if (typeof command !== 'string' || command.length < 1 || command.length > SHELL_MAX_COMMAND ||
          !SHELL_COMMAND_RE.test(command)) return fail('invalid-admin-shell-command');
      const rawCwd = args.cwd !== undefined ? args.cwd : (session?.workspaceFolder || '/');
      if (typeof rawCwd !== 'string' || !isAbsolute(rawCwd)) return fail('invalid-admin-shell-cwd');
      let resolved;
      try { resolved = await inspectCwd(rawCwd); }
      catch { return fail('invalid-admin-shell-cwd'); }
      const { cwd, cwdId } = resolved;
      if (typeof cwd !== 'string' || cwd.length < 1 || cwd.length > SHELL_MAX_CWD ||
          !SHELL_CWD_RE.test(cwd) || !cwd.startsWith('/') || cwd.includes('//') || posix.normalize(cwd) !== cwd ||
          !Array.isArray(cwdId) || cwdId.length !== 2 ||
          cwdId.some(n => !Number.isSafeInteger(n) || n < 0)) return fail('invalid-admin-shell-cwd');
      getConsentWidgetBridge().attach('admin_run', consent);
      let ticket;
      try {
        ticket = await call({ op: 'request', action: 'shell', chat: chatId, cwd, cwd_id: cwdId, command });
      } catch {
        return fail('admin-unavailable-or-not-paired');
      }
      if (ticket.origin !== origin || !/^[a-f0-9]{64}$/.test(ticket.token) ||
          typeof ticket.id !== 'string' || typeof ticket.sha256 !== 'string') return fail('invalid-admin-ticket');
      const prompt = consent.request({ chatId, description: ticket.description, ref: ticket.id, timeoutMs: SHELL_TTL_MS, purpose, embedded });
      const job = { chatId, update: false, shell: true, ...(purpose ? { fast: true } : {}), ref: ticket.id, sha256: ticket.sha256,
        input: { action: 'shell', command, cwd }, token: ticket.token, status: 'pending' };
      track(prompt, job);
      const data = { id: prompt.id, status: 'pending', ref: ticket.id, cwd, sha256: ticket.sha256 };
      return mcpToolResult(JSON.stringify(data), data);
    },
  }];
  return { tools, answer, review, restore, history, pendingAlerts };
}

export const admin = createAdminTools();
