import { listHostDecisionGates } from './host-gates.js';
import { listLessons, updateLesson } from '../review-lessons-service.js';
import { listScoutFindings, acceptScoutFindings, rejectScoutFindings } from '../workspace-watcher-scout.js';
import { createDecision, changeDecision, listPendingDecisions } from './decision-store.js';
import { gateContext } from './decision-context.js';
import { msgLang } from '../messages.js';
import { resolveCommunicationLanguage } from '../communication-language.js';

/** Start of this server process: a live gate card created before it lost its gate to a restart. */
const PROCESS_STARTED_AT = Date.now() - Math.round(process.uptime() * 1000);
const SESSION_GATE_KINDS = new Set(['question', 'permission']);

/**
 * Why a host-gate card lost its gate. Question and permission gates live in a chat session; when the
 * card is older than this process, the session ended with a server restart and the answer has no
 * receiver (the agent asks again after it resumes).
 *
 * @param {Record<string, any>} card
 * @param {number} [startedAt]
 * @returns {'server_restart' | ''}
 */
export function gateStaleReason(card, startedAt = PROCESS_STARTED_AT) {
  if (!SESSION_GATE_KINDS.has(card?.kind)) return '';
  const created = Date.parse(String(card?.createdAt || ''));
  return Number.isFinite(created) && created < startedAt ? 'server_restart' : '';
}

const options = (entries) => entries.map(([id, label, effect]) => ({ id, label, effect }));
async function gates(dataDir, workspaceFolder) {
  const lang = resolveCommunicationLanguage();
  const text = (key) => msgLang(lang, `decisions.triage.${key}`);
  const result = await listHostDecisionGates(workspaceFolder);
  for (const row of listLessons(workspaceFolder, { dataDir }).filter((lesson) => lesson.status === 'candidate')) {
    result.push({
      kind: 'lesson_candidate', key: `lesson:${row.id}`, title: text('lessonTitle'), summary: row.text,
      subject: { findingId: row.id, updatedAt: String(row.revision), expected_revision: row.revision },
      options: options([['activate', text('activateLabel'), text('activateEffect')], ['withdraw', text('withdrawLabel'), text('withdrawEffect')]]),
      resolve: (id) => { updateLesson(workspaceFolder, row.id, id === 'activate' ? { status: 'active' } : { status: 'retired', retiredReason: 'Withdrawn by the operator' }, row.revision, { dataDir }); return true; },
    });
  }
  const scout = /** @type {Record<string, any>[]} */ (listScoutFindings(workspaceFolder, { dataDir, status: 'pending' }));
  for (const row of scout) {
    result.push({
      kind: 'scout_finding', key: `scout:${row.id}`, title: row.title, summary: row.rationale,
      subject: { findingId: row.id, updatedAt: row.updatedAt || row.createdAt },
      options: options([['accept', 'Accept', 'Accept this proposal under the current Scout policy'], ['reject', 'Reject', 'Reject this proposal']]),
      resolve: async (id) => {
        const result = await (id === 'accept' ? acceptScoutFindings : rejectScoutFindings)(workspaceFolder, [row.id], { dataDir });
        return result.ok && result.changed === 1;
      },
    });
  }
  return result;
}
export async function syncGateDecisionCards(dataDir, workspaceFolder) {
  await syncGatesWithSnapshot(dataDir, workspaceFolder);
}

export async function syncGatesWithSnapshot(dataDir, workspaceFolder) {
  const current = await gates(dataDir, workspaceFolder);
  const revisions = new Map(current.map((gate) => [gate.key, gate.subject.updatedAt]));
  const pending = await listPendingDecisions(dataDir, workspaceFolder);
  const open = new Map();
  let changed = false;
  for (const card of pending.items) {
    if (card.producer !== 'host-gate-adapter') continue;
    if (revisions.get(card.subject.gateKey) === card.subject.updatedAt) {
      open.set(card.dedupeKey, card.subject.updatedAt);
    } else {
      changed = true;
      const staleReason = gateStaleReason(card);
      await changeDecision(dataDir, card.id, card.revision, 'stale', staleReason ? { staleReason } : {});
    }
  }
  // Gates without a context of their own get the shared format; option ids (and so their resolvers) are unchanged.
  for (const gate of current) {
    const dedupeKey = `gate:${workspaceFolder}:${gate.key}`;
    if (open.has(dedupeKey) && open.get(dedupeKey) === gate.subject.updatedAt) continue;
    changed = true;
    await createDecision(dataDir, {
      ...gate, ...(gateContext(gate) || {}), workspaceFolder, producer: 'host-gate-adapter',
      subject: { ...gate.subject, gateKey: gate.key }, dedupeKey,
      onTimeout: 'nothing', allowOther: gate.allowOther === true,
    });
  }
  return changed ? null : pending;
}
export async function executeGateDecision(card, optionId, dataDir, request, reason = '') {
  if (card.producer !== 'host-gate-adapter') return null;
  const gate = (await gates(dataDir, card.workspaceFolder)).find((entry) => entry.key === card.subject.gateKey);
  if (!gate || gate.subject.updatedAt !== card.subject.updatedAt) {
    const staleReason = !gate ? gateStaleReason(card) : '';
    return staleReason ? { ok: false, reason: 'stale', staleReason, cardDetails: { staleReason } } : { ok: false, reason: 'stale' };
  }
  if (optionId === '__other__' && gate.allowOther) {
    const answers = gate.parseAnswer(reason);
    if (!answers) return { ok: false, reason: 'invalid_answer' };
    return await gate.resolve(optionId, request, answers) ? { ok: true } : { ok: false, reason: 'stale' };
  }
  if (!gate.options.some((option) => option.id === optionId)) return { ok: false, reason: 'unknown_option' };
  return await gate.resolve(optionId, request) ? { ok: true } : { ok: false, reason: 'stale' };
}
