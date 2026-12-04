/**
 * Shared card context format (docs/decision-cards.md, "Card context format").
 *
 * The decision store persists only `summary`, `evidence[]` and option `label`/`effect`, so the common format lives in
 * those fields, exactly like triage cards produced by the Scout (`lib/workspace-scout-triage.js`):
 * - `summary`: four markdown sections with the same headings ("What it is", "What was done", "What remains", "Risk");
 *   the UI translates them by section key, and cards stored before the English headings (Polish markers) still parse;
 * - `evidence[]`: `{ kind, ref, note }` entries (domain objects such as the integration summary stay first);
 * - option `effect`: the consequence of choosing that option.
 *
 * This module only formats text. It never resolves a card and never routes an option to the triage executor:
 * dispatch stays in `executeDecision` by card kind.
 */
import { summarizeTodoIntegration } from '../todo-integration-read.js';
import { normalizeTodoAttachments, todoAttachmentUrl } from '../todo-attachments.js';
import { msgLang } from '../messages.js';
import { resolveCommunicationLanguage } from '../communication-language.js';

/** Section text follows the communication language; headings stay English and the UI translates them. */
const tr = (lang, key, vars = null) => msgLang(lang, `decisions.${key}`, vars);

export const DECISION_CONTEXT_HEADINGS = Object.freeze({
  what: '## What it is',
  done: '## What was done',
  remaining: '## What remains',
  risk: '## Risk',
});
/** Polish markers written before the headings became English; read-only, so stored cards keep parsing. */
export const DECISION_CONTEXT_LEGACY_HEADINGS = Object.freeze({
  what: '## Co to jest',
  done: '## Co zrobione',
  remaining: '## Co zostało',
  risk: '## Ryzyko',
});
export const DECISION_CONTEXT_SECTIONS = Object.freeze(['what', 'done', 'remaining', 'risk']);
/** Same budget as the Scout triage format: 4 × 420 + headings stays below the 2000-character card summary limit. */
export const DECISION_CONTEXT_SECTION_MAX = 420;
const EVIDENCE_NOTE_MAX = 300;
const EXCERPT_MAX = 600;

const clip = (value, max) => {
  const source = String(value ?? '').replace(/\s+\n/g, '\n').trim();
  return source.length > max ? `${source.slice(0, max - 1)}…` : source;
};

/** Composes the four sections into the card summary (byte-identical layout to Scout triage summaries). */
export function composeDecisionContext(sections) {
  return DECISION_CONTEXT_SECTIONS.flatMap((key, index) => [
    ...(index ? [''] : []), DECISION_CONTEXT_HEADINGS[key], clip(sections?.[key], DECISION_CONTEXT_SECTION_MAX) || '—',
  ]).join('\n');
}

/** Parses a composed summary back into its sections (current or legacy headings); `null` when a heading is missing. */
export function parseDecisionContext(summary) {
  const source = String(summary ?? '');
  for (const headings of [DECISION_CONTEXT_HEADINGS, DECISION_CONTEXT_LEGACY_HEADINGS]) {
    const positions = DECISION_CONTEXT_SECTIONS.map((key) => source.indexOf(headings[key]));
    if (positions.some((pos) => pos < 0) || positions.some((pos, i) => i && pos < positions[i - 1])) continue;
    const out = {};
    DECISION_CONTEXT_SECTIONS.forEach((key, i) => {
      const start = positions[i] + headings[key].length;
      out[key] = source.slice(start, i + 1 < positions.length ? positions[i + 1] : undefined).trim();
    });
    return out;
  }
  return null;
}

/** One `{ kind, ref, note }` evidence entry (the Scout triage evidence shape). */
export function contextEvidence(kind, ref, note = '') {
  return { kind: String(kind), ref: clip(ref, 300), note: clip(note, EVIDENCE_NOTE_MAX) };
}

const todoRef = (row) => `todo:${row.id}`;
const lastChangelog = (row, count = 3) => (Array.isArray(row?.changelog) ? row.changelog.slice(-count) : [])
  .map((entry) => clip(`${entry?.kind || 'note'}: ${entry?.text || ''}`, 160)).filter(Boolean);
const todoScreenshotEvidence = (row) => (row?.id ? normalizeTodoAttachments(row.attachments).map((att) => ({
  kind: 'screenshot',
  label: att.filename,
  ...(row.title ? { note: clip(row.title, 160) } : {}),
  screenshotUrl: todoAttachmentUrl(row.id, att.id),
  mime: att.mime,
  width: att.width,
  height: att.height,
})) : []);

/** Context, evidence and option consequences for a `plan_approval` card (human-only, high risk). */
export function planApprovalContext(row, planRevision = '', lang = resolveCommunicationLanguage()) {
  const plan = row?.plan || {};
  const reviewState = String(row?.review?.plan?.state || 'none');
  const summary = composeDecisionContext({
    what: tr(lang, 'plan.what', { title: row?.title || row?.id }),
    done: tr(lang, 'plan.done', { revision: planRevision || 'unknown', chars: String(plan.markdown || '').length, review: reviewState }),
    remaining: tr(lang, 'plan.remaining'),
    risk: tr(lang, 'plan.risk'),
  });
  const evidence = [
    ...todoScreenshotEvidence(row),
    contextEvidence('plan', todoRef(row), `revision ${planRevision || 'unknown'}: ${clip(plan.markdown, EXCERPT_MAX)}`),
    contextEvidence('review', `plan:${reviewState}`, tr(lang, reviewState === 'passed' ? 'plan.reviewPassed' : 'plan.reviewMissing')),
    ...lastChangelog(row).map((line) => contextEvidence('changelog', todoRef(row), line)),
  ];
  const options = [
    { id: 'approve', label: tr(lang, 'plan.approveLabel'), effect: tr(lang, 'plan.approveEffect') },
    { id: 'reject', label: tr(lang, 'plan.rejectLabel'), effect: tr(lang, 'plan.rejectEffect') },
  ];
  return { summary, evidence, options, title: tr(lang, 'plan.title', { title: row?.title || '' }) };
}

/** Context, evidence and option consequences for an `integration` card (human-only, high risk). */
export function integrationContext(row, lang = resolveCommunicationLanguage()) {
  const integration = summarizeTodoIntegration(row);
  const codeReview = String(row?.review?.code?.state || 'none');
  const target = integration.targetBranch || tr(lang, 'integration.defaultTarget');
  const summary = composeDecisionContext({
    what: tr(lang, 'integration.what', {
      title: row?.title || row?.id,
      state: `${integration.state}${integration.detail ? `, ${integration.detail}` : ''}`,
    }),
    done: [
      integration.sourceCommit ? tr(lang, 'integration.sourceCommit', { commit: integration.sourceCommit }) : tr(lang, 'integration.noSourceCommit'),
      integration.appliedAt ? tr(lang, 'integration.applied', { at: integration.appliedAt }) : '',
      tr(lang, 'integration.codeReview', { review: codeReview }),
    ].filter(Boolean).join(' '),
    remaining: tr(lang, 'integration.remaining', { target }),
    risk: tr(lang, 'integration.risk'),
  });
  const evidence = [
    integration,
    ...todoScreenshotEvidence(row),
    contextEvidence('review', `code:${codeReview}`, tr(lang, codeReview === 'passed' ? 'integration.reviewPassed' : 'integration.reviewMissing')),
    ...(integration.sourceCommit ? [contextEvidence('commit', integration.sourceCommit, `target ${target}`)] : []),
    ...lastChangelog(row).map((line) => contextEvidence('changelog', todoRef(row), line)),
  ];
  const options = [
    { id: 'confirm', label: tr(lang, 'integration.confirmLabel'), effect: tr(lang, 'integration.confirmEffect') },
    { id: 'reject', label: tr(lang, 'integration.rejectLabel'), effect: tr(lang, 'integration.rejectEffect') },
    { id: 'no_code', label: tr(lang, 'integration.noCodeLabel'), effect: tr(lang, 'integration.noCodeEffect') },
  ];
  return { summary, evidence, options, title: tr(lang, 'integration.title', { title: row?.title || '' }) };
}

/** Harness usage-limit signals in a report text (quota, usage / rate limit, HTTP 429). */
const LIMIT_PATTERN = /\b(quota|usage[ _-]?limit|rate[ _-]?limit(?:ed)?|limit[ _-]?(?:hit|reached|exceeded)|429|resource[ _-]?exhausted)\b/i;
const HARNESSES = ['antigravity', 'codex', 'claude', 'opencode', 'openrouter', 'deepseek', 'qwen', 'cursor', 'codebuddy', 'mistral'];

/** Harness-limit classification of a free-text report, or `null`. */
export function detectHarnessLimit(message) {
  const source = String(message ?? '');
  const match = source.match(LIMIT_PATTERN);
  if (!match) return null;
  const harness = HARNESSES.find((name) => new RegExp(`\\b${name}\\b`, 'i').test(source)) || '';
  return { harness, signal: match[0] };
}

/**
 * Context and evidence for a Watcher `needs_human` card built from a blocked report. Options stay the producer's
 * (or the fallback ones): their `effect` is already the consequence, written by the orchestrator.
 *
 * @param {Record<string, any>} report stored Watcher report entry
 * @param {Array<Record<string, any>>} todos rows of `report.todoIds` that still exist
 */
export function watcherHumanContext(report, todos = [], lang = resolveCommunicationLanguage()) {
  const message = String(report?.message || '').trim() || tr(lang, 'watcher.noMessage');
  const limit = detectHarnessLimit(message);
  const titles = todos.map((row) => `"${row.title || row.id}" (${row.status || 'unknown'})`);
  const summary = composeDecisionContext({
    what: limit
      ? tr(lang, 'watcher.whatLimit', { harness: limit.harness ? ` (${limit.harness})` : '', message })
      : tr(lang, 'watcher.what', { message }),
    done: tr(lang, 'watcher.done', { todos: titles.length ? tr(lang, 'watcher.doneTodos', { titles: titles.join(', ') }) : '' }),
    remaining: tr(lang, 'watcher.remaining'),
    risk: tr(lang, limit ? 'watcher.riskLimit' : 'watcher.risk'),
  });
  const evidence = [
    ...todos.flatMap((row) => todoScreenshotEvidence(row)),
    contextEvidence('report', `watcher:${report?.cycleId || ''}`, `${report?.outcome || 'blocked'} / ${report?.reasonCode || 'needs_human'}${report?.at ? ` at ${report.at}` : ''}`),
    ...(limit ? [contextEvidence('harness_limit', limit.harness || 'unknown', `signal "${limit.signal}" in the report`)] : []),
    ...todos.map((row) => contextEvidence('todo', todoRef(row), `${row.status || 'unknown'}: ${row.title || ''}`)),
    ...todos.flatMap((row) => lastChangelog(row, 2).map((line) => contextEvidence('changelog', todoRef(row), line))),
  ];
  return { summary, evidence, harnessLimit: limit };
}

/** Context per host-gate kind that has no context of its own (currently `rescope` slot confirmation). */
export function gateContext(gate, lang = resolveCommunicationLanguage()) {
  if (gate?.kind !== 'rescope' || !gate.subject?.delegationId) return null;
  const { delegationId, updatedAt } = gate.subject;
  const summary = composeDecisionContext({
    what: tr(lang, 'rescope.what', { id: delegationId }),
    done: tr(lang, 'rescope.done', { revision: updatedAt }),
    remaining: tr(lang, 'rescope.remaining'),
    risk: tr(lang, 'rescope.risk'),
  });
  const consequences = {
    confirm: tr(lang, 'rescope.confirmEffect'),
    wait: tr(lang, 'rescope.waitEffect'),
  };
  return {
    summary,
    evidence: [contextEvidence('delegation', delegationId, `revision ${updatedAt}, slot cancel_unconfirmed`)],
    options: (gate.options || []).map((option) => (consequences[option.id] ? { ...option, effect: consequences[option.id] } : option)),
  };
}
