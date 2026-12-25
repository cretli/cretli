import { DELEGATION_SUBTAB_FIELDS } from './delegationFields.js';

// Lazy panels can be searched before mounting. Only dictionary keys belong here.
const fields = {
  connection: 'settings.adminTitle settings.adminRefresh',
  'connection-certificates': 'settings.tlsTitle settings.tlsApply settings.tlsDownload',
  'connection-network': 'settings.networkLanTitle settings.networkRepair settings.networkHelperTitle settings.networkHelperInstall settings.networkOpenApps settings.networkCopyCommand',
  'connection-autostart': 'settings.autostartEnable settings.supervisorTitle settings.supervisorEvents settings.supervisorRestart settings.supervisorServerLog',
  'connection-companion': 'settings.companionPair settings.companionStartBubble settings.companionForgetPhone settings.assistantTitle settings.assistantPair',
  'connection-devices': 'androidLab.pairDevice androidLab.network.addAddress androidLab.network.autoTcpip androidLab.testPool androidLab.keepAwake androidLab.settings.listTitle',
  'device-registry': 'devices.add devices.help.show',
  'workspace-docs': 'docs.agentRead docs.defaultRoot docs.clearRoot docs.useRoot',
  'workspace-browser': 'settings.browserAllowedOrigins settings.browserChromeInteract settings.chromeExtAuditTitle settings.chromeExtDiagnostics settings.chromeExtInstallTitle settings.chromeExtKillLabel settings.chromeExtPair settings.chromeExtTitle',
  'interface-voice-authority': 'settings.voiceAuthority.enable settings.voiceAuthority.passphraseChange settings.voiceAuthority.passphraseSet settings.voiceAuthority.touchOnly',
  interface: 'settings.themeMode',
  'chat-widgets': 'chatWidgets.settings.crossWorkspace chatWidgets.settings.pendingBar chatWidgets.settings.resolvedStyle chatWidgets.security.consentsTitle',
  'diagnostics-performance': 'performance.blocks performance.queue performance.routes performance.toolBlocks performance.toolLatency performance.tools tempFiles.enabled tempFiles.cleanNow',
  'delegations-prompts': 'settings.agentPrompts.blocksTitle settings.agentPrompts.previewTitle settings.agentPrompts.reset',
  'delegations-lessons': 'settings.reviewLessonsDistill settings.reviewLessonsActivateSelected',
  'delegations-sessions': 'settings.delegationField_continue_review_plan_sessions settings.delegationField_continue_review_code_sessions settings.delegationContinuationTitle',
  'delegations-review': 'settings.reviewCertTitle settings.reviewerGroupTitle settings.reviewerMembersLabel settings.reviewerSelectionLabel',
  mcp: 'settings.mcpAccessLog settings.mcpAddTitle settings.mcpArgs settings.mcpAutomaticAgents settings.mcpAvailabilityLabel settings.mcpCommand settings.mcpHarnesses settings.mcpLogs settings.mcpName settings.mcpOAuthAccount settings.mcpOAuthLogin settings.mcpOAuthManual settings.mcpOAuthPreset settings.mcpReload',
  'mcp-clients': 'settings.externalMcpAccess settings.externalMcpAllowLan settings.externalMcpClients settings.externalMcpCreate settings.externalMcpEnable settings.externalMcpExportAll settings.externalMcpInstalls settings.externalMcpMode settings.externalMcpName settings.externalMcpNewClient settings.externalMcpTtl settings.externalMcpWorkspace',
  'mcp-operator-activity': 'settings.mcpOperator.historyTitle settings.mcpOperator.journalTitle',
  'watcher-settings': 'settings.watcherAutoIntegrate settings.watcherAutoIntegrateFailures settings.watcherAutoIntegratePerHour settings.watcherAutoRestart settings.watcherCooldown settings.watcherMaxCyclesPerDay settings.watcherMaxFailures settings.watcherMaxParallelProject settings.watcherMaxParallelWorktree settings.watcherMode settings.watcherPlanGate settings.watcherQuietStart settings.watcherQuietEnd settings.watcherRequirePlan settings.watcherMaxParallel settings.watcherQuietEnabled settings.watcherQuietHours settings.watcherOrchestratorModel',
  'watcher-scout': 'settings.watcherScoutAutoCreate settings.watcherScoutInterval settings.watcherScoutScheduleTitle',
  execution: 'settings.executionMode settings.executionModeProject settings.executionModeWorktree settings.executionDirtyPolicy settings.executionPrepare settings.executionCleanupTitle settings.executionCleanupMode settings.executionCleanupPreview settings.executionCleanupRunNow',
  accounts: 'accounts.add accounts.keyAgentsTitle accounts.makeDefault accounts.signIn accounts.splitPicker',
  backups: 'settings.backups.export settings.backups.importFile settings.backups.restore settings.backups.snapshotsTitle settings.backups.transferTitle',
  firebase: 'firebase.account firebase.access firebase.apps firebase.local firebase.project firebase.test firebase.link',
};

export const SETTINGS_SEARCH_FIELDS = Object.entries(fields).flatMap(([tab, keys]) =>
  keys.split(' ').map(key => ({ tab, key })));

for (const [tab, specs] of Object.entries(DELEGATION_SUBTAB_FIELDS)) {
  for (const { field } of specs) {
    if (field !== 'reviewer_policy') SETTINGS_SEARCH_FIELDS.push({ tab: `delegations-${tab}`, key: `settings.delegationField_${field}` });
  }
}

export const SETTINGS_SEARCH_ALIASES = new Map([
  ['diagnostics-performance', 'wolno działa spowolnienie zawiesza opóźnienie lagi szybkość cpu ram slow lag latency freeze'],
  ['diagnostics-storage', 'cache ciasteczka cookies pamięć podręczna przeglądarki'],
  ['connection-certificates', 'https ssl tls certyfikat certificate'],
  ['connection-autostart', 'uruchamianie przy starcie systemu startup boot restart'],
  ['chat-attachments', 'wysłane pliki zdjęcia obrazki zrzuty ekranu screenshots uploads'],
  ['interface-notifications', 'wyciszenie dźwięk alerty mute sound alerts'],
  ['interface-voice', 'mikrofon dyktowanie rozpoznawanie mowy microphone speech to text'],
  ['backups', 'kopia zapasowa odzyskiwanie przywracanie danych backup restore'],
  ['interface', 'jasny ciemny tryb nocny kolory wygląd dark light night mode colors'],
]);

const captions = 'label,legend,cr-checkbox,h2,h3,h4,h5,summary,cr-bar-button,button,.cr-field-label,.cr-check span';

/** Read translated captions only. Never copy input values, option lists or API data. */
export function collectSearchFields(panel, translate) {
  const fields = [];
  const seen = new Set();
  function add(tab, key, target = null) {
    const label = translate(key)?.trim();
    if (!label || label === key || label.includes('{') || seen.has(tab + ':' + label)) return;
    seen.add(tab + ':' + label);
    fields.push({ tab, key, label, target });
  }
  for (const section of panel.querySelectorAll('.settings-section[data-settings-tab]')) {
    for (const node of section.querySelectorAll(captions)) {
      if (node.closest('cr-dialog,dialog,template,[role=tab],.settings-tabs') || node.hidden) continue;
      const key = node.dataset.i18n || node.querySelector('span[data-i18n]')?.dataset.i18n
        || node.dataset.i18nAria;
      if (key) add(section.dataset.settingsTab, key, node);
    }
    for (const node of section.querySelectorAll('[data-i18n-placeholder], [data-i18n-aria]')) {
      const key = node.dataset.i18nAria || node.dataset.i18nPlaceholder;
      if (key && !node.hidden && !node.closest('cr-dialog,dialog,template')) add(section.dataset.settingsTab, key, node);
    }
  }
  for (const { tab, key } of SETTINGS_SEARCH_FIELDS) add(tab, key);
  return fields;
}

/** A lazy panel may render several times before its controls become visible. */
export function watchSearchField(panel, field, sectionTab, signal, reveal) {
  const sections = [...panel.querySelectorAll('.settings-section[data-settings-tab]')]
    .filter(section => section.dataset.settingsTab === sectionTab);
  if (!sections.length || signal.aborted) return;
  function find() {
    if (field.target?.isConnected && field.target.getClientRects().length) return field.target;
    for (const section of sections) {
      if (section.hidden) continue;
      if (field.key === 'settings.themeMode') return section.querySelector('cr-theme-gallery');
      for (const node of section.querySelectorAll(captions + ',span,[data-i18n],[aria-label]')) {
        if (node.closest('cr-dialog,dialog') || !node.getClientRects().length) continue;
        if (node.dataset.i18n === field.key || node.getAttribute('aria-label') === field.label
          || node.textContent.trim() === field.label || node.firstChild?.textContent?.trim() === field.label) return node;
      }
    }
    return null;
  }
  // Some panels replace their controls after a second request finishes.
  // Stop following replacements as soon as the user takes over.
  let current;
  function check() {
    if (current?.isConnected) return;
    current = find();
    if (current) reveal(current);
  }
  const observer = new MutationObserver(check);
  const events = ['keydown', 'pointerdown', 'wheel'];
  function stop() {
    observer.disconnect();
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
    for (const event of events) document.removeEventListener(event, stop, true);
  }
  const timer = setTimeout(stop, 4000);
  signal.addEventListener('abort', stop);
  for (const event of events) document.addEventListener(event, stop, true);
  for (const section of sections) observer.observe(section, {
    childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'],
  });
  check();
}
