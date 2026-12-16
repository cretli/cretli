/**
 * Settings tabs that are only needed once the Settings panel is opened (usage, wakeups, jobs,
 * delegations, prompts, lessons, backups, MCP operator, approval broker). They live in
 * their own chunk so the chat boot does not download or evaluate them.
 */
import { initUsageSettings, setUsageView } from '../../features/usage/usageSettings.js';
import { initAccountsSettings, refreshAccountsSettings } from '../../features/accounts/accountsSettings.js';
import { initWakeupsSettings, refreshWakeupsSettings } from '../../features/wakeups/wakeupsSettings.js';
import { initBackgroundJobsSettings, refreshBackgroundJobsSettings, stopBackgroundJobsPolling } from '../../features/backgroundJobs/backgroundJobsSettings.js';
import { initApprovalBrokerSettings, refreshApprovalBrokerSettings } from '../../features/approval/approvalBrokerSettings.js';
import { initDelegationCenter, refreshDelegationCenter } from '../../features/delegations/delegationCenter.js';
import { initDelegationSettings, refreshDelegationSettings } from '../../features/settings/delegationSettings.js';
import { initModelUsageOverview } from '../../features/settings/models/modelUsageOverview.js';
import { initAgentPromptsSettings, refreshAgentPromptsSettings } from '../../features/settings/agentPromptsSettings.js';
import { initMcpOperatorSettings, showMcpOperatorSettingsTab } from '../../features/settings/mcpOperatorSettings.js';
import { initReviewLessonsSettings, refreshReviewLessonsSettings } from '../../features/settings/reviewLessonsSettings.js';
import { initDataBackupSettings, refreshDataBackupSettings } from '../../features/settings/dataBackupSettings.js';
import { SETTINGS_USAGE_TAB_VIEWS } from '../../features/settings/settingsEmbeddedPanels.js';
import { openTodo } from '../../features/todo/index.js';
import { isDelegationSettingsTab, isMcpOperatorSettingsTab, isUsageSettingsTab, remapSettingsTab } from '../../../lib/spa-routes.js';

let initialized = false;

/** Wires the deferred settings panels once; every init is idempotent on its own as well. */
export function initDeferredSettings() {
  if (initialized) return;
  initialized = true;
  initUsageSettings();
  initWakeupsSettings();
  initBackgroundJobsSettings();
  initDelegationCenter();
  initDelegationSettings();
  initModelUsageOverview();
  initAgentPromptsSettings();
  initMcpOperatorSettings();
  initReviewLessonsSettings({ openTodo });
  initDataBackupSettings();
  initApprovalBrokerSettings();
  initAccountsSettings();
}

/** @param {string} tabId */
export function refreshDeferredSettingsTab(tabId) {
  initDeferredSettings();
  const resolved = remapSettingsTab(tabId);
  if (resolved === 'harness-opencode-approvals') void refreshApprovalBrokerSettings();
  if (isUsageSettingsTab(resolved)) {
    setUsageView(SETTINGS_USAGE_TAB_VIEWS[resolved] || 'overview');
  }
  if (resolved === 'wakeups') void refreshWakeupsSettings();
  if (resolved === 'accounts') void refreshAccountsSettings();
  // Leaving the tab stops polling right away; the poll tick also checks visibility.
  if (resolved === 'jobs') void refreshBackgroundJobsSettings();
  else stopBackgroundJobsPolling();
  if (resolved === 'backups') void refreshDataBackupSettings();
  if (resolved === 'delegations') void refreshDelegationCenter();
  if (resolved === 'delegations-lessons') void refreshReviewLessonsSettings();
  else if (resolved === 'delegations-prompts') void refreshAgentPromptsSettings();
  else if (isDelegationSettingsTab(resolved) && resolved !== 'delegations') void refreshDelegationSettings();
  if (isMcpOperatorSettingsTab(resolved)) void showMcpOperatorSettingsTab(resolved);
}
