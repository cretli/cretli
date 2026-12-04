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
