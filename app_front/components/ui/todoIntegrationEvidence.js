/**
 * Integration evidence lines of the todo card. A proof is either one target
 * (targetBranch / targetCommit) or repository-scoped (repo_folder / proofs[]),
 * which lists one target per repository in `summary.repositories`.
 */
import { html, nothing } from 'lit';
import { t } from '../../i18n/index.js';

/** @param {any} summary integrationSummary of a todo */
function repositoriesOf(summary) {
  return Array.isArray(summary?.repositories) ? summary.repositories : [];
}

/** @param {any} repo */
function repoLabel(repo) {
  return String(repo?.folder || repo?.name || '');
}

/**
 * Short "branch · commit" line next to the integration state, one entry per repository.
 *
 * @param {any} summary
 */
export function renderIntegrationEvidenceSub(summary) {
  if (summary?.hasCurrentEvidence !== true) return nothing;
  const repos = repositoriesOf(summary);
  if (!repos.length) {
    return html`<span class="todo-overview-card-sub">${summary.targetBranch} · ${String(summary.targetCommit || '').slice(0, 8)}</span>`;
  }
  return html`<span class="todo-overview-card-sub todo-integration-repos">${repos.map((repo) => `${repoLabel(repo)}: ${repo.targetBranch} · ${String(repo.targetCommit || '').slice(0, 8)}`).join(' | ')}</span>`;
}

/**
 * Target lines inside the integration details, one per repository.
 *
 * @param {any} summary
 */
export function renderIntegrationEvidenceTargets(summary) {
  if (summary?.hasCurrentEvidence !== true) return nothing;
  const repos = repositoriesOf(summary);
  if (!repos.length) {
    return html`
      <p class="cr-hint">${t('todo.integrationTargetBranch')}: ${summary.targetBranch}</p>
      <p class="cr-hint">${t('todo.integrationTargetCommit')}: ${summary.targetCommit}</p>`;
  }
  return repos.map((repo) => html`
    <p class="cr-hint todo-integration-repo">${t('todo.integrationRepository')}: ${repoLabel(repo)}${repo.path && repo.path !== repoLabel(repo) ? ` (${repo.path})` : ''} · ${t('todo.integrationTargetBranch')}: ${repo.targetBranch} · ${t('todo.integrationTargetCommit')}: ${repo.targetCommit}</p>`);
}

/**
 * Full integration overview card: summary line, collapsible evidence and grouped actions.
 *
 * @param {any} item
 * @param {string} id
 * @param {{ label: string, onDecision: (action: string) => void }} options
 */
export function renderTodoIntegrationCard(item, id, { label, onDecision }) {
  const summary = item.integrationSummary || {};
  const detail = String(summary.detail || '');
  const reason = String(summary.reason || '');
  const hasEvidence = summary.hasCurrentEvidence === true;
  const hasDetails = hasEvidence || !!detail || !!summary.aggregate;
  return html`
    <section class="todo-overview-card todo-integration-alert" role="status" aria-live="polite">
      <div class="todo-overview-card-head">
        <strong>${t('todo.sectionIntegration')}: <span class="todo-overview-state" data-tone=${summary.state === 'integrated' ? 'success' : 'info'}>${label}</span></strong>
        ${renderIntegrationEvidenceSub(summary)}
      </div>
      ${hasDetails
        ? html`<details class="todo-overview-details cr-disclosure">
            <summary>${t('todo.integrationDetails')}</summary>
            ${detail === 'legacy_confirmation' ? html`<p>${t('todo.integrationLegacyHint')}</p>` : nothing}
            ${detail === 'no_code_changes' ? html`<p>${t('todo.integrationNoCodeDetail')}: ${reason}</p>` : nothing}
            ${detail === 'stale_evidence' ? html`<p>${t('todo.integrationStaleEvidenceHint')}</p>` : nothing}
            ${detail === 'proof_invalidated' ? html`<p>${reason.replace(/^proof_invalidated:\s*/, '')}</p>` : nothing}
            ${detail === 'working_directory_applied' ? html`<p>${t('todo.integrationWorkingDirectoryHint')}</p>` : nothing}
            ${detail === 'rejected' ? html`<p>${t('todo.integrationRejected')}</p>` : nothing}
            ${detail === 'conflict' ? html`<p>${t('todo.integrationPatchConflict')}</p><p class="cr-hint">${reason}</p>` : nothing}
            ${renderIntegrationEvidenceTargets(summary)}
            ${hasEvidence ? html`
              <p class="cr-hint">${t('todo.integrationConfirmedAt')}: ${summary.confirmedAt} · ${summary.source}</p>
            ` : nothing}
            ${summary.aggregate ? html`
              <p class="cr-hint">${t('todo.integrationAggregate', { confirmed: summary.aggregate.confirmed, required: summary.aggregate.required })}</p>
            ` : nothing}
          </details>`
        : nothing}
      <div class="todo-overview-card-actions">
        ${summary.state !== 'integrated' ? html`
          <cr-bar-button class="todo-integration-confirm" data-id=${id} @click=${() => onDecision('confirm')}>${t('todo.integrationRecordProof')}</cr-bar-button>
        ` : nothing}
        ${summary.state === 'unconfirmed' && detail !== 'no_code_changes' ? html`
          <cr-bar-button class="todo-integration-no-code" data-id=${id} @click=${() => onDecision('no-code')}>${t('todo.integrationNoCodeButton')}</cr-bar-button>
        ` : nothing}
        ${hasEvidence ? html`
          <cr-bar-button class="todo-integration-reject" data-id=${id} @click=${() => onDecision('invalidate')}>${t('todo.integrationInvalidateProof')}</cr-bar-button>
        ` : nothing}
      </div>
    </section>
  `;
}
