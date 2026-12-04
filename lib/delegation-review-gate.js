/**
 * Review prompt blocks for fix-loop regression gate and leaf acceptance.
 */

import { parseReviewFindings, stripFindingsBlock } from './review-findings-parse.js';
import { isReviewFindingsBlockEnabled } from './review-findings-taxonomy.js';
import { buildFindingKeysTable } from './persist/review-findings-ledger-persist.js';
import { resolveDelegationRecordVerdict } from './delegation-verdict.js';
import { DELEGATION_ADAPTER_NO_VERDICT_CODE } from './delegation-adapter-error.js';

export const DELEGATION_OPEN_FINDINGS_MAX = 8000;
export const DELEGATION_LEAF_ACCEPTANCE_MAX = 4000;

/**
 * Marker of a finding taken from a review that ended without a verdict
 * (`adapter_no_verdict`). Such findings were never confirmed by a verdict, so
 * the next reviewer must confirm or refute them (ff0e842a).
 */
const UNVERIFIED_FINDING_MARKER_RE = /^\[unverified finding(?: [0-9a-f]+)?\]$/;
const ANY_FINDING_MARKER_RE = /^\[(?:unverified )?finding(?: [0-9a-f]+)?\]$/;

/**
 * Split `openFindingsText` into marker blocks. Text before the first marker
 * (legacy rows) counts as a verified block.
 *
 * @param {unknown} text
 * @returns {{ unverified: boolean, text: string }[]}
 */
function splitOpenFindingsBlocks(text) {
  const lines = String(text || '').split('\n');
  /** @type {{ unverified: boolean, lines: string[] }[]} */
  const blocks = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (ANY_FINDING_MARKER_RE.test(trimmed)) {
      blocks.push({ unverified: UNVERIFIED_FINDING_MARKER_RE.test(trimmed), lines: [line] });
      continue;
    }
    if (blocks.length === 0) blocks.push({ unverified: false, lines: [] });
    blocks[blocks.length - 1].lines.push(line);
  }
  return blocks
    .map((block) => ({ unverified: block.unverified, text: block.lines.join('\n').trim() }))
    .filter((block) => block.text);
}

/**
 * @param {unknown} text
 * @param {boolean} unverified
 * @returns {string}
 */
function selectOpenFindingsBlocks(text, unverified) {
  return splitOpenFindingsBlocks(text)
    .filter((block) => block.unverified === unverified)
    .map((block) => block.text)
    .join('\n\n');
}

/**
 * `openFindingsText` without the unverified (no-verdict) blocks.
 *
 * @param {unknown} text
 * @returns {string}
 */
export function stripUnverifiedOpenFindings(text) {
  return selectOpenFindingsBlocks(text, false);
}

/**
 * Only the unverified (no-verdict) blocks of `openFindingsText`.
 *
 * @param {unknown} text
 * @returns {string}
 */
export function keepUnverifiedOpenFindings(text) {
  return selectOpenFindingsBlocks(text, true);
}

/**
 * @param {unknown} text
 * @returns {boolean}
 */
export function hasUnverifiedOpenFindings(text) {
  return splitOpenFindingsBlocks(text).some((block) => block.unverified);
}

/**
 * Prompt text for parsed findings of a no-verdict review: open findings only
 * (FIXED, OUT_OF_SCOPE and FOLLOW_UP entries are dropped). Empty when nothing
 * actionable was parsed.
 *
 * @param {Array<{ id?: string, status?: string, priority?: string, files?: string[], summary?: string }>} findings
 * @returns {string}
 */
export function formatUnverifiedReviewFindings(findings) {
  const list = Array.isArray(findings) ? findings : [];
  return list
    .filter((finding) => finding && !['FIXED', 'OUT_OF_SCOPE', 'FOLLOW_UP'].includes(String(finding.status || '').toUpperCase()))
    .map((finding) => {
      const head = [finding.priority ? `[${finding.priority}]` : '', String(finding.id || '').trim()]
        .filter(Boolean).join(' ');
      const files = Array.isArray(finding.files) && finding.files.length ? ` (${finding.files.join(', ')})` : '';
      const summary = String(finding.summary || '').trim();
      return `- ${head ? `${head}: ` : ''}${summary}${files}`;
    })
    .filter((line) => line.trim() !== '-')
    .join('\n')
    .slice(0, DELEGATION_OPEN_FINDINGS_MAX);
}

/**
 * Merge findings of a no-verdict review under an `[unverified finding <hash>]`
 * marker (deduplicated by hash, same size cap as verified findings).
 *
 * @param {unknown} existing
 * @param {unknown} findingsText
 * @param {unknown} findingsHash
 * @returns {string}
 */
export function mergeDelegationUnverifiedFindings(existing, findingsText, findingsHash) {
  const hash = String(findingsHash || '').trim();
  const text = stripFindingsBlock(String(findingsText || '')).trim();
  const prior = String(existing || '').trim();
  if (!text) return prior;
  const marker = hash ? `[unverified finding ${hash.slice(0, 12)}]` : '[unverified finding]';
  if (prior.split('\n').some((line) => line.trim() === marker)) return prior;
  const block = `${marker}\n${text}`;
  const merged = prior ? `${prior}\n\n${block}` : block;
  if (merged.length <= DELEGATION_OPEN_FINDINGS_MAX) return merged;
  return merged.slice(merged.length - DELEGATION_OPEN_FINDINGS_MAX);
}

/**
 * Workflow patch for a finished code review (ff0e842a), or null:
 * - a review that failed with `adapter_no_verdict` and whose report has parsed
 *   open findings adds them as unverified findings;
 * - a PASS from a review queued after the unverified findings were added (its
 *   prompt carried them in the regression gate) clears them. A PASS from a
 *   reviewer that never saw them clears nothing.
 * The patch never carries a verdict; the caller applies it with
 * `countReview: false`.
 *
 * @param {Record<string, any> | null | undefined} delegation finished row
 * @param {Record<string, any> | null | undefined} workflow current workflow row
 * @returns {{ unverifiedFindingsText?: string, clearUnverifiedFindings?: true, idempotencyKey: string } | null}
 */
export function buildUnverifiedFindingsWorkflowPatch(delegation, workflow) {
  if (!delegation || typeof delegation !== 'object') return null;
  if (String(delegation.assignment || '').trim().toLowerCase() !== 'review') return null;
  if (String(delegation.reviewSubject || '').trim().toLowerCase() !== 'code') return null;
  const attemptKey = `${String(delegation.id || '').trim()}:${String(delegation.attemptId || '').trim()}`;
  const status = String(delegation.status || '').trim().toLowerCase();
  const noVerdict = new RegExp(`\\b${DELEGATION_ADAPTER_NO_VERDICT_CODE}\\b`, 'i');
  if (status === 'failed' && noVerdict.test(String(delegation.error || '')) && delegation.reportDegraded !== true) {
    const text = formatUnverifiedReviewFindings(parseReviewFindings(delegation.report).findings);
    return text ? { unverifiedFindingsText: text, idempotencyKey: `unverified-findings-${attemptKey}` } : null;
  }
  if (status !== 'completed' || resolveDelegationRecordVerdict(delegation) !== 'PASS') return null;
  if (!hasUnverifiedOpenFindings(workflow?.openFindingsText)) return null;
  const since = Date.parse(String(workflow?.unverifiedFindingsAt || ''));
  const queued = Date.parse(String(delegation.queuedAt || delegation.createdAt || ''));
  if (!Number.isFinite(since) || !Number.isFinite(queued) || queued < since) return null;
  return { clearUnverifiedFindings: true, idempotencyKey: `unverified-findings-clear-${attemptKey}` };
}

/** Return the same durable findings to both the fixer and the reviewer. */
function readPriorFindings(workflow, extraFindingsText) {
  return [
    stripFindingsBlock(String(workflow?.openFindingsText || workflow?.findingsText || '')).trim(),
    stripFindingsBlock(String(extraFindingsText || '')).trim(),
  ].filter(Boolean).join('\n\n');
}

/**
 * Prior findings text with the canonical-key table appended after it. The raw
 * prior text is never rewritten; the table only exists when the findings block
 * flag is on and the ledger holds open entries of the current cycle.
 *
 * @param {Record<string, any> | null | undefined} workflow
 * @param {unknown} extraFindingsText
 * @param {{ env?: Record<string, string | undefined>, ledgerFindings?: Record<string, any>[] }} options
 * @returns {string}
 */
function readPriorFindingsWithKeys(workflow, extraFindingsText, options) {
  const prior = readPriorFindings(workflow, extraFindingsText);
  const env = options?.env || process.env;
  const table = isReviewFindingsBlockEnabled(env) ? buildFindingKeysTable(options?.ledgerFindings) : '';
  if (!table) return prior;
  return prior ? `${prior}\n\n${table}` : table;
}

/** Build the repair checklist without granting the executor a review verdict. */
export function buildFixFindingsPromptBlock(workflow, extraFindingsText = '', options = {}) {
  const open = readPriorFindingsWithKeys(workflow, extraFindingsText, options);
  if (!open) return '';
  return [
    '[FIX CHECKLIST]',
    'Reconcile every prior finding below with the current code and assigned scope before editing. Preserve stable finding IDs.',
    'Fix the root cause through production callers and consumers, not just a helper or test stub. Preserve already-fixed behavior.',
    'Report each finding as FIXED or STILL_OPEN with file/behavior and focused regression-test evidence. Explain any out-of-scope finding instead of silently dropping it.',
    'Do not claim PASS while an in-scope blocking finding remains open. Your completion report is not independent review approval.',
    '[PRIOR FINDINGS]',
    open,
  ].join('\n');
}

/**
 * @param {unknown} existing
 * @param {unknown} findingsText
 * @param {unknown} findingsHash
 * @returns {string}
 */
export function mergeDelegationOpenFindings(existing, findingsText, findingsHash) {
  const hash = String(findingsHash || '').trim();
  const text = stripFindingsBlock(String(findingsText || '')).trim();
  if (!text) return String(existing || '').trim();
  const prior = String(existing || '').trim();
  const marker = hash ? `[finding ${hash.slice(0, 12)}]` : '[finding]';
  if (prior.includes(marker)) return prior;
  const block = `${marker}\n${text}`;
  const merged = prior ? `${prior}\n\n${block}` : block;
  if (merged.length <= DELEGATION_OPEN_FINDINGS_MAX) return merged;
  return merged.slice(merged.length - DELEGATION_OPEN_FINDINGS_MAX);
}

/**
 * @param {Record<string, any> | null | undefined} workflow
 * @param {unknown} [extraFindingsText] Durable per-leaf findings (e.g. the
 *   Workspace Watcher store) that must survive an orchestrator chat change.
 * @returns {string}
 */
export function buildRegressionGatePromptBlock(workflow, extraFindingsText = '', options = {}) {
  const openText = stripFindingsBlock(String(workflow?.openFindingsText || ''));
  const unverified = keepUnverifiedOpenFindings(openText);
  // Unverified (no-verdict) findings get their own section; the verified part
  // keeps the legacy shape, including the `findingsText` fallback when empty.
  const verifiedWorkflow = unverified
    ? { ...workflow, openFindingsText: stripUnverifiedOpenFindings(openText), findingsText: '' }
    : workflow;
  const open = readPriorFindingsWithKeys(verifiedWorkflow, extraFindingsText, options);
  if (!open && !unverified) return '';
  const stop = String(workflow?.stopReason || '').trim();
  const stopLine = stop === 'same_findings'
    ? 'The parent loop is stopped for no progress (same_findings): identical FAIL with unchanged material. Report BLOCKED unless you see new evidence.'
    : '';
  const verifiedLines = open
    ? [
      'This review follows a fix round. You must re-check every prior finding below, not only the latest diff.',
      'For each prior finding line, state FIXED or STILL_OPEN with evidence (file, test, or behavior).',
      'Run regression tests that were added for prior findings when named or discoverable in the diff.',
      'VERDICT must be FAIL if any prior finding regressed or remains STILL_OPEN without justification.',
      stopLine,
      '[PRIOR FINDINGS]',
      open,
    ]
    : [];
  const unverifiedLines = unverified
    ? [
      '[UNVERIFIED PRIOR FINDINGS (previous reviewer gave no verdict)]',
      'An earlier review of this material reported the findings below but ended without a VERDICT line, so they were never confirmed.',
      'Confirm or refute each one with evidence (file, test, or behavior). VERDICT must be FAIL if any of them is still valid.',
      unverified,
    ]
    : [];
  return ['[REGRESSION GATE]', ...verifiedLines, ...unverifiedLines].filter(Boolean).join('\n');
}

/**
 * @param {unknown} body
 * @returns {string}
 */
export function extractLeafAcceptanceCriteria(body) {
  const raw = String(body || '').trim();
  if (!raw) return '';
  const markers = [
    /\*\*Kryteria akceptacji\.?\*\*/i,
    /\*\*Acceptance criteria\.?\*\*/i,
    /##\s*Kryteria akceptacji/i,
    /##\s*Acceptance criteria/i,
  ];
  for (const re of markers) {
    const match = re.exec(raw);
    if (!match) continue;
    const tail = raw.slice(match.index + match[0].length).trim();
    const nextHeading = tail.search(/\n##\s+|\n\*\*[A-Z]/);
    const section = nextHeading >= 0 ? tail.slice(0, nextHeading).trim() : tail;
    if (section) return section.slice(0, DELEGATION_LEAF_ACCEPTANCE_MAX);
  }
  return raw.slice(0, Math.min(1200, DELEGATION_LEAF_ACCEPTANCE_MAX));
}

/**
 * @param {unknown} acceptanceText
 * @returns {string}
 */
export {
  buildAuditReviewPromptBlock,
  buildClosureReviewPromptBlock,
} from './delegation-code-review-phase.js';

export function buildLeafAcceptancePromptBlock(acceptanceText) {
  const text = String(acceptanceText || '').trim();
  if (!text) return '';
  return [
    '[LEAF ACCEPTANCE]',
    'Judge PASS/FAIL against these leaf criteria in addition to code-level checks.',
    text,
  ].join('\n');
}
