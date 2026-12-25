import { remapSettingsTab } from '../../../lib/spa-routes.js';

/** Ordered top-level groups rendered in the Settings sidebar tree. */
export const SETTINGS_GROUPS = Object.freeze([
  'app',
  'ai',
  'workspace',
  'development',
  'agents',
  'automation',
  'usage',
  'server',
]);

/** Stable category metadata shared by navigation and search. Scopes describe existing panels. */
export const SETTINGS_CATEGORIES = [
  // Group: Application
  { id: 'interface', labelKey: 'settings.category.interface', icon: 'mdi-palette-outline', scopes: ['global'], group: 'app', advanced: false, keywords: 'theme appearance language scale motyw wygląd język rozmiar interfejsu' },
  { id: 'interface-notifications', labelKey: 'settings.category.interface-notifications', icon: 'mdi-bell-outline', scopes: ['global'], group: 'app', advanced: false, keywords: 'notifications push sound quiet hours rules events powiadomienia dźwięk godziny ciszy reguły zdarzenia interface-notifications-channels kanały' },
  { id: 'interface-terminal', labelKey: 'settings.category.interface-terminal', icon: 'mdi-console-line', scopes: ['global'], group: 'app', advanced: false, keywords: 'terminal font scrollback shell konsola czcionka' },
  { id: 'interface-voice', labelKey: 'settings.category.interface-voice', icon: 'mdi-microphone-outline', scopes: ['global'], group: 'app', advanced: false, keywords: 'voice microphone dictation authority api keys realtime stt tts głos mikrofon dyktowanie autoryzacja silniki klucze api' },
  { id: 'account', labelKey: 'settings.category.account', icon: 'mdi-account-outline', scopes: ['global'], group: 'app', advanced: false, keywords: 'login logout password account logowanie wyloguj hasło konto' },

  // Group: Workspace & projects
  { id: 'workspace', labelKey: 'settings.category.workspace', icon: 'mdi-folder-outline', scopes: ['per-item'], group: 'workspace', advanced: false, keywords: 'folders projects workspace katalogi foldery projekty' },
  { id: 'workspace-docs', labelKey: 'settings.category.workspace-docs', icon: 'mdi-file-document-outline', scopes: ['workspace'], group: 'workspace', advanced: false, keywords: 'docs documentation notes markdown dokumentacja notatki' },
  { id: 'workspace-rules', labelKey: 'settings.category.workspace-rules', icon: 'mdi-book-cog-outline', scopes: ['global'], group: 'workspace', advanced: false, keywords: 'rules commands skills cursor agents md reguły komendy skille' },
  { id: 'execution', labelKey: 'settings.category.execution', icon: 'mdi-console', scopes: ['folder'], group: 'workspace', advanced: true, keywords: 'commands shell execution sandbox polecenia powłoka wykonywanie' },

  // Group: Development
  { id: 'devices', tab: 'connection-devices', labelKey: 'settings.category.devices', icon: 'mdi-devices', scopes: ['workspace', 'global', 'folder'], group: 'development', advanced: false, keywords: 'devices android adb usb otg pairing emulator esp32 testing screen awake parowanie urządzenia testowanie ekran wygaszanie' },
  { id: 'firebase', labelKey: 'settings.category.firebase', icon: 'mdi-fire', scopes: ['global'], group: 'development', advanced: false, keywords: 'firebase google login logowanie konto firestore cli' },
  { id: 'web', tab: 'workspace-browser', labelKey: 'settings.category.web', icon: 'mdi-web', scopes: ['workspace', 'global', 'per-item'], group: 'development', advanced: false, keywords: 'web browser chrome extension grants consents policy przeglądarka zgody polityka' },

  // Group: Models and AI
  { id: 'harness', labelKey: 'settings.category.harness', icon: 'mdi-robot-outline', scopes: ['global'], group: 'ai', advanced: false, keywords: 'integracje ai dostawcy logowanie api harnesses models keys permissions providers plugins harnessy modele klucze uprawnienia wtyczki' },
  { id: 'chat-aux-ai', labelKey: 'settings.category.chat-aux-ai', icon: 'mdi-creation-outline', scopes: ['global'], group: 'ai', advanced: false, keywords: 'ollama admin ai model provider api risk ryzyko analiza dostawca decyzje' },
  { id: 'accounts', labelKey: 'settings.category.accounts', icon: 'mdi-account-multiple-outline', scopes: ['global'], group: 'ai', advanced: false, keywords: 'accounts profiles credentials claude codex default sign in login logout archive konta profile poświadczenia domyślne konto logowanie wylogowanie archiwizacja' },

  // Group: Agents & chat
  { id: 'chat', labelKey: 'settings.category.chat', icon: 'mdi-chat-outline', scopes: ['global'], group: 'agents', advanced: false, keywords: 'chat agents quick commands replies widgets security mcp apps allowlist consents aux ai titles archive attachments uploads files recovery czat agenci szybkie polecenia odpowiedzi widżety bezpieczeństwo zgody tytuły archiwizacja załączniki pliki wznawianie chat-uploads chat-attachments' },
  { id: 'delegations', labelKey: 'settings.category.delegations', icon: 'mdi-source-branch', scopes: ['folder'], group: 'agents', advanced: false, keywords: 'delegations limits review sessions models lessons prompts delegacje limity recenzje sesje modele lekcje prompty' },

  // Group: Automation
  { id: 'watcher', labelKey: 'settings.category.watcher', icon: 'mdi-eye-outline', scopes: ['folder'], group: 'automation', advanced: true, keywords: 'watcher autopilot automation scout monitor automatyzacja nadzorca nadzór supervisor' },
  { id: 'wakeups', labelKey: 'settings.category.wakeups', icon: 'mdi-alarm', scopes: ['global'], group: 'automation', advanced: false, keywords: 'wakeups schedule alarms cron pobudki wybudzenia harmonogram' },
  { id: 'jobs', labelKey: 'settings.category.jobs', icon: 'mdi-timer-cog-outline', scopes: ['global'], group: 'automation', advanced: true, keywords: 'background jobs workers periodic cron zadania w tle workery okresowe' },

  // Group: Usage & limits
  { id: 'usage', labelKey: 'settings.category.usage', icon: 'mdi-chart-bar', scopes: ['global'], group: 'usage', advanced: false, keywords: 'usage overview cost tokens budget zużycie przegląd koszty tokeny budżet limits limity parser statusu' },
  { id: 'usage-api-keys', labelKey: 'settings.category.usage-api-keys', icon: 'mdi-key-outline', scopes: ['global'], group: 'usage', advanced: false, keywords: 'usage api keys costs budget klucze koszty budżet' },
  { id: 'usage-analytics', labelKey: 'settings.category.usage-analytics', icon: 'mdi-chart-line', scopes: ['global'], group: 'usage', advanced: false, keywords: 'usage analytics analysis insights cache breakdown analiza zużycia' },
  { id: 'usage-billing', labelKey: 'settings.category.usage-billing', icon: 'mdi-currency-usd', scopes: ['global'], group: 'usage', advanced: false, keywords: 'usage billing wallet pricing invoice rozliczenia portfel ceny' },
  { id: 'usage-limits', labelKey: 'settings.category.usage-limits', icon: 'mdi-speedometer', scopes: ['global'], group: 'usage', advanced: false, keywords: 'usage plan limits quota lockout auto resume limity planów' },
  { id: 'usage-delegations', labelKey: 'settings.category.usage-delegations', icon: 'mdi-source-branch', scopes: ['global'], group: 'usage', advanced: false, keywords: 'usage delegations cost stats delegacje statystyki zużycia' },
  { id: 'usage-settings', labelKey: 'settings.category.usage-settings', icon: 'mdi-cog-outline', scopes: ['global'], group: 'usage', advanced: false, keywords: 'usage settings retention prune ustawienia zużycia retencja' },

  // Group: Server, integrations & diagnostics
  { id: 'connection', labelKey: 'settings.category.connection', icon: 'mdi-server-network', scopes: ['global'], group: 'server', advanced: false, keywords: 'connection server network lan qr certificates https proxy autostart supervisor companion połączenie serwer sieć certyfikaty autostart nadzorca updates aktualizacje companion' },
  { id: 'integrations', tab: 'mcp', labelKey: 'settings.category.integrations', icon: 'mdi-puzzle-outline', scopes: ['workspace', 'per-item'], group: 'server', advanced: false, keywords: 'integrations mcp tools servers clients ssh security fleet integracje ssh bezpieczeństwo flota' },
  { id: 'maintenance', tab: 'backups', labelKey: 'settings.category.maintenance', icon: 'mdi-backup-restore', scopes: ['global'], group: 'server', advanced: false, keywords: 'backups export import restore data updates version kopie zapasowe eksport dane aktualizacje wersja' },
  { id: 'diagnostics', tab: 'diagnostics-logs', labelKey: 'settings.category.diagnostics', icon: 'mdi-stethoscope', scopes: ['global'], group: 'server', advanced: false, keywords: 'diagnostics logs instances storage browser performance models status parser tests diagnostyka logi instancje pamięć storage wydajność performance modele parser statusu tests testy interface-storage interface-browser usage' },
];

/** Subpanels in the Settings tree; aliases use the same route remapping as the SPA router. */
export const SETTINGS_SUBCATEGORIES = [
  // Development
  { id: 'connection-devices', tab: 'connection-devices', parent: 'devices', labelKey: 'settings.category.android', icon: 'mdi-cellphone-link', scopes: ['workspace'], keywords: 'android adb usb otg pairing registration keep screen on awake parowanie rejestracja ekran wygaszanie' },
  { id: 'android-play', tab: 'android-play', parent: 'devices', labelKey: 'devices.play.title', icon: 'mdi-key-outline', scopes: ['global', 'folder'], keywords: 'android google play oauth signing keystore podpis publikacja statystyki installs statistics auto-akceptacja' },
  { id: 'workspace-browser', tab: 'workspace-browser', parent: 'web', labelKey: 'settings.category.workspace-browser', scopes: ['workspace', 'global'], keywords: 'web browser chrome extension grants consents policy przeglądarka zgody polityka' },
  { id: 'widgets', tab: 'widgets', parent: 'web', labelKey: 'settings.category.widgets', icon: 'mdi-widgets-outline', scopes: ['per-item'], keywords: 'web embed widgets widżety' },
  { id: 'esp32', tab: 'esp32', parent: 'devices', labelKey: 'settings.category.esp32', icon: 'mdi-chip', scopes: ['folder'], keywords: 'esp32 ota usb firmware board devices płytki urządzenia' },
  { id: 'device-registry', tab: 'device-registry', parent: 'devices', labelKey: 'devices.settings.title', icon: 'mdi-monitor', scopes: ['folder'], keywords: 'devices android chrome cdp adb rejestr urządzenia' },

  // Notifications
  { id: 'interface-notifications-channels', tab: 'interface-notifications', parent: 'interface-notifications', labelKey: 'settings.notificationsTabChannels' },
  { id: 'interface-notifications-rules', tab: 'interface-notifications-rules', parent: 'interface-notifications', labelKey: 'settings.notificationsTabRules' },

  // Voice
  { id: 'interface-voice-mic', tab: 'interface-voice', parent: 'interface-voice', labelKey: 'settings.voiceTabMic' },
  { id: 'interface-voice-authority', tab: 'interface-voice-authority', parent: 'interface-voice', labelKey: 'settings.voiceTabAuthority' },
  { id: 'interface-voice-engines', tab: 'interface-voice-engines', parent: 'interface-voice', labelKey: 'settings.voiceTabEngines' },

  // Harnesses & models
  { id: 'harness-overview', tab: 'harness', parent: 'harness', labelKey: 'settings.tabsHarnessOverview' },
  { id: 'harness-sdk', tab: 'harness-sdk', parent: 'harness', labelKey: 'settings.harnessSdk' },
  { id: 'harness-openrouter', tab: 'harness-openrouter', parent: 'harness', labelKey: 'settings.harnessOpenRouter' },
  { id: 'harness-opencode', tab: 'harness-opencode', parent: 'harness', labelKey: 'settings.harnessOpenCode' },
  { id: 'harness-codebuddy', tab: 'harness-codebuddy', parent: 'harness', labelKey: 'settings.harnessCodeBuddy' },
  { id: 'harness-deepseek', tab: 'harness-deepseek', parent: 'harness', labelKey: 'settings.harnessDeepSeek' },
  { id: 'harness-mistral', tab: 'harness-mistral', parent: 'harness', labelKey: 'settings.harnessMistral' },
  { id: 'harness-zai', tab: 'harness-zai', parent: 'harness', labelKey: 'settings.harnessZai' },
  { id: 'harness-mimo', tab: 'harness-mimo', parent: 'harness', labelKey: 'settings.harnessMimo' },
  { id: 'harness-qwen', tab: 'harness-qwen', parent: 'harness', labelKey: 'settings.harnessQwen' },
  { id: 'harness-claude', tab: 'harness-claude', parent: 'harness', labelKey: 'settings.harnessClaude' },
  { id: 'harness-codex', tab: 'harness-codex', parent: 'harness', labelKey: 'settings.harnessCodex' },
  { id: 'harness-antigravity', tab: 'harness-antigravity', parent: 'harness', labelKey: 'settings.harnessAntigravity' },
  { id: 'harness-overview-general', tab: 'harness', parent: 'harness-overview', labelKey: 'harnessOverviewTabs.general' },
  { id: 'harness-overview-plugins', tab: 'harness-overview-plugins', parent: 'harness-overview', labelKey: 'harnessOverviewTabs.plugins' },
  { id: 'harness-overview-roles', scopes: ['global', 'per-item'], tab: 'harness-overview-roles', parent: 'harness-overview', labelKey: 'harnessOverviewTabs.roles', keywords: 'wyjątek doboru model override' },
  { id: 'harness-overview-statistics', tab: 'harness-overview-statistics', parent: 'harness-overview', labelKey: 'harnessOverviewTabs.statistics', keywords: 'statystyki zbiorcze aggregate statistics' },
  { id: 'harness-overview-sources', tab: 'harness-overview-sources', parent: 'harness-overview', labelKey: 'harnessOverviewTabs.sources' },
  { id: 'harness-sdk-keys', tab: 'harness-sdk-keys', parent: 'harness-sdk', labelKey: 'settings.harnessSubtabKeys' },
  { id: 'harness-sdk-models', tab: 'harness-sdk-models', parent: 'harness-sdk', labelKey: 'settings.harnessSubtabModels' },
  { id: 'harness-sdk-approvals', tab: 'harness-sdk-approvals', parent: 'harness-sdk', labelKey: 'settings.harnessSubtabApprovals' },
  { id: 'harness-sdk-stats', tab: 'harness-sdk-stats', parent: 'harness-sdk', labelKey: 'settings.harnessSubtabStats' },
  { id: 'harness-openrouter-keys', tab: 'harness-openrouter-keys', parent: 'harness-openrouter', labelKey: 'settings.harnessSubtabKeys' },
  { id: 'harness-openrouter-models', tab: 'harness-openrouter-models', parent: 'harness-openrouter', labelKey: 'settings.harnessSubtabModels' },
  { id: 'harness-openrouter-approvals', tab: 'harness-openrouter-approvals', parent: 'harness-openrouter', labelKey: 'settings.harnessSubtabApprovals' },
  { id: 'harness-openrouter-stats', tab: 'harness-openrouter-stats', parent: 'harness-openrouter', labelKey: 'settings.harnessSubtabStats' },
  { id: 'harness-opencode-keys', tab: 'harness-opencode-keys', parent: 'harness-opencode', labelKey: 'settings.harnessSubtabKeys' },
  { id: 'harness-opencode-models', tab: 'harness-opencode-models', parent: 'harness-opencode', labelKey: 'settings.harnessSubtabModels' },
  { id: 'harness-opencode-stats', tab: 'harness-opencode-stats', parent: 'harness-opencode', labelKey: 'settings.harnessSubtabStats' },
  { id: 'harness-opencode-approvals', tab: 'harness-opencode-approvals', parent: 'harness-opencode', labelKey: 'settings.harnessSubtabApprovals' },
  { id: 'harness-codebuddy-keys', tab: 'harness-codebuddy-keys', parent: 'harness-codebuddy', labelKey: 'settings.harnessSubtabKeys' },
  { id: 'harness-codebuddy-models', tab: 'harness-codebuddy-models', parent: 'harness-codebuddy', labelKey: 'settings.harnessSubtabModels' },
  { id: 'harness-codebuddy-approvals', tab: 'harness-codebuddy-approvals', parent: 'harness-codebuddy', labelKey: 'settings.harnessSubtabApprovals' },
  { id: 'harness-codebuddy-stats', tab: 'harness-codebuddy-stats', parent: 'harness-codebuddy', labelKey: 'settings.harnessSubtabStats' },
  { id: 'harness-deepseek-keys', tab: 'harness-deepseek-keys', parent: 'harness-deepseek', labelKey: 'settings.harnessSubtabKeys' },
  { id: 'harness-deepseek-models', tab: 'harness-deepseek-models', parent: 'harness-deepseek', labelKey: 'settings.harnessSubtabModels' },
  { id: 'harness-deepseek-approvals', tab: 'harness-deepseek-approvals', parent: 'harness-deepseek', labelKey: 'settings.harnessSubtabApprovals' },
  { id: 'harness-deepseek-stats', tab: 'harness-deepseek-stats', parent: 'harness-deepseek', labelKey: 'settings.harnessSubtabStats' },
  { id: 'harness-mistral-keys', tab: 'harness-mistral-keys', parent: 'harness-mistral', labelKey: 'settings.harnessSubtabKeys' },
  { id: 'harness-mistral-models', tab: 'harness-mistral-models', parent: 'harness-mistral', labelKey: 'settings.harnessSubtabModels' },
  { id: 'harness-mistral-approvals', tab: 'harness-mistral-approvals', parent: 'harness-mistral', labelKey: 'settings.harnessSubtabApprovals' },
  { id: 'harness-mistral-stats', tab: 'harness-mistral-stats', parent: 'harness-mistral', labelKey: 'settings.harnessSubtabStats' },
  { id: 'harness-zai-keys', tab: 'harness-zai-keys', parent: 'harness-zai', labelKey: 'settings.harnessSubtabKeys' },
  { id: 'harness-zai-models', tab: 'harness-zai-models', parent: 'harness-zai', labelKey: 'settings.harnessSubtabModels' },
  { id: 'harness-zai-approvals', tab: 'harness-zai-approvals', parent: 'harness-zai', labelKey: 'settings.harnessSubtabApprovals' },
  { id: 'harness-zai-stats', tab: 'harness-zai-stats', parent: 'harness-zai', labelKey: 'settings.harnessSubtabStats' },
  { id: 'harness-antigravity-keys', tab: 'harness-antigravity-keys', parent: 'harness-antigravity', labelKey: 'settings.harnessSubtabKeys' },
  { id: 'harness-antigravity-models', tab: 'harness-antigravity-models', parent: 'harness-antigravity', labelKey: 'settings.harnessSubtabModels' },
  { id: 'harness-antigravity-approvals', tab: 'harness-antigravity-approvals', parent: 'harness-antigravity', labelKey: 'settings.harnessSubtabApprovals' },
  { id: 'harness-antigravity-stats', tab: 'harness-antigravity-stats', parent: 'harness-antigravity', labelKey: 'settings.harnessSubtabStats' },
  { id: 'harness-mimo-keys', tab: 'harness-mimo-keys', parent: 'harness-mimo', labelKey: 'settings.harnessSubtabKeys' },
  { id: 'harness-mimo-models', tab: 'harness-mimo-models', parent: 'harness-mimo', labelKey: 'settings.harnessSubtabModels' },
  { id: 'harness-mimo-approvals', tab: 'harness-mimo-approvals', parent: 'harness-mimo', labelKey: 'settings.harnessSubtabApprovals' },
  { id: 'harness-mimo-stats', tab: 'harness-mimo-stats', parent: 'harness-mimo', labelKey: 'settings.harnessSubtabStats' },
  { id: 'harness-qwen-keys', tab: 'harness-qwen-keys', parent: 'harness-qwen', labelKey: 'settings.harnessSubtabKeys' },
  { id: 'harness-qwen-models', tab: 'harness-qwen-models', parent: 'harness-qwen', labelKey: 'settings.harnessSubtabModels' },
  { id: 'harness-qwen-approvals', tab: 'harness-qwen-approvals', parent: 'harness-qwen', labelKey: 'settings.harnessSubtabApprovals' },
  { id: 'harness-qwen-stats', tab: 'harness-qwen-stats', parent: 'harness-qwen', labelKey: 'settings.harnessSubtabStats' },
  { id: 'harness-claude-keys', tab: 'harness-claude-keys', parent: 'harness-claude', labelKey: 'settings.harnessSubtabKeys', keywords: 'klucze Claude Claude keys' },
  { id: 'harness-claude-models', tab: 'harness-claude-models', parent: 'harness-claude', labelKey: 'settings.harnessSubtabModels' },
  { id: 'harness-claude-approvals', tab: 'harness-claude-approvals', parent: 'harness-claude', labelKey: 'settings.harnessSubtabApprovals' },
  { id: 'harness-claude-stats', tab: 'harness-claude-stats', parent: 'harness-claude', labelKey: 'settings.harnessSubtabStats' },
  { id: 'harness-codex-keys', tab: 'harness-codex-keys', parent: 'harness-codex', labelKey: 'settings.harnessSubtabKeys', keywords: 'klucze Codex Codex keys' },
  { id: 'harness-codex-models', tab: 'harness-codex-models', parent: 'harness-codex', labelKey: 'settings.harnessSubtabModels' },
  { id: 'harness-codex-approvals', tab: 'harness-codex-approvals', parent: 'harness-codex', labelKey: 'settings.harnessSubtabApprovals' },
  { id: 'harness-codex-stats', tab: 'harness-codex-stats', parent: 'harness-codex', labelKey: 'settings.harnessSubtabStats' },

  // Chat
  { id: 'chat-general', tab: 'chat', parent: 'chat', labelKey: 'settings.tabsChatGeneral' },
  { id: 'chat-quick-commands', tab: 'chat-quick-commands', parent: 'chat', labelKey: 'settings.tabsChatQuickCommands' },
  { id: 'chat-quick-replies', scopes: ['global', 'workspace'], tab: 'chat-quick-replies', parent: 'chat', labelKey: 'quickReplies.title' },
  { id: 'chat-widgets', tab: 'chat-widgets', parent: 'chat', labelKey: 'settings.tabsChatWidgets' },
  { id: 'chat-titles', tab: 'chat-titles', parent: 'chat', labelKey: 'settings.tabsChatTitles', keywords: 'model tytułów title model' },
  { id: 'chat-archive', tab: 'chat-archive', parent: 'chat', labelKey: 'settings.tabsChatArchive' },
  { id: 'chat-attachments', tab: 'chat-attachments', parent: 'chat', labelKey: 'settings.tabsChatAttachments' },
  { id: 'chat-recovery', scopes: ['global', 'folder'], tab: 'chat-recovery', parent: 'chat', labelKey: 'settings.tabsChatRecovery' },

  // Delegations
  { id: 'delegations-general', tab: 'delegations', parent: 'delegations', labelKey: 'settings.delegationSubtab_center' },
  { id: 'delegations-limits', tab: 'delegations-limits', parent: 'delegations', labelKey: 'settings.delegationSubtab_limits' },
  { id: 'delegations-review', tab: 'delegations-review', parent: 'delegations', labelKey: 'settings.delegationSubtab_review', keywords: 'recenzenci planu plan reviewers' },
  { id: 'delegations-sessions', tab: 'delegations-sessions', parent: 'delegations', labelKey: 'settings.delegationSubtab_sessions' },
  { id: 'delegations-models', tab: 'delegations-models', parent: 'delegations', labelKey: 'settings.delegationSubtab_models' },
  { id: 'delegations-lessons', tab: 'delegations-lessons', parent: 'delegations', labelKey: 'settings.delegationSubtab_lessons' },
  { id: 'delegations-prompts', scopes: ['global'], tab: 'delegations-prompts', parent: 'delegations', labelKey: 'settings.delegationSubtab_prompts' },

  // Workspace Watcher
  { id: 'watcher-general', tab: 'watcher', parent: 'watcher', labelKey: 'settings.watcherTab_status' },
  { id: 'watcher-monitor', tab: 'watcher-monitor', parent: 'watcher', labelKey: 'settings.watcherTab_monitor' },
  { id: 'watcher-settings', tab: 'watcher-settings', parent: 'watcher', labelKey: 'settings.watcherTab_settings', keywords: 'model Watchera Watcher model wyjątek doboru model override' },
  { id: 'watcher-scout', tab: 'watcher-scout', parent: 'watcher', labelKey: 'settings.watcherTab_scout' },
  { id: 'watcher-actions', tab: 'watcher-actions', parent: 'watcher', labelKey: 'settings.watcherTab_actions' },

  // Network & server
  { id: 'connection-general', tab: 'connection', parent: 'connection', labelKey: 'settings.connectionTabLan', keywords: 'Cretli Admin passkey WebAuthn cadmin sudo administracja systemem parowanie klucz dostępu' },
  { id: 'connection-certificates', tab: 'connection-certificates', parent: 'connection', labelKey: 'settings.connectionTabCertificates' },
  { id: 'connection-network', tab: 'connection-network', parent: 'connection', labelKey: 'settings.connectionTabNetwork' },
  { id: 'connection-autostart', tab: 'connection-autostart', parent: 'connection', labelKey: 'settings.connectionTabAutostart' },
  { id: 'connection-companion', tab: 'connection-companion', parent: 'connection', labelKey: 'settings.connectionTabCompanion' },

  // Integrations (MCP stays <= 2 tree levels; Operator tabs stay inside the Operator page)
  { id: 'mcp', tab: 'mcp', parent: 'integrations', labelKey: 'settings.category.mcp', icon: 'mdi-puzzle-outline', advanced: true },
  { id: 'mcp-general', scopes: ['workspace'], tab: 'mcp', parent: 'mcp', labelKey: 'settings.mcpTabServers' },
  { id: 'mcp-clients', scopes: ['per-item'], tab: 'mcp-clients', parent: 'mcp', labelKey: 'settings.mcpTabClients' },
  {
    id: 'mcp-operator', scopes: ['folder'],
    tab: 'mcp-operator',
    parent: 'mcp',
    labelKey: 'settings.mcpTabOperator',
    matchTabs: ['mcp-operator-playbook', 'mcp-operator-proposals', 'mcp-operator-activity', 'mcp-operator-grants'],
  },
  { id: 'integrations-ssh', tab: 'integrations-ssh', parent: 'integrations', labelKey: 'settings.integrationsSsh', icon: 'mdi-shield-key-outline' },
  { id: 'integrations-fleet', tab: 'integrations-fleet', parent: 'integrations', labelKey: 'settings.integrationsFleet', icon: 'mdi-server-network-outline' },

  // Data & maintenance
  { id: 'backups', tab: 'backups', parent: 'maintenance', labelKey: 'settings.maintenanceBackups', icon: 'mdi-backup-restore' },
  { id: 'maintenance-updates', tab: 'maintenance-updates', parent: 'maintenance', labelKey: 'settings.maintenanceUpdates', icon: 'mdi-update' },

  // Diagnostics
  { id: 'diagnostics-logs', tab: 'diagnostics-logs', parent: 'diagnostics', labelKey: 'settings.diagnosticsLogs', icon: 'mdi-text-box-search-outline' },
  { id: 'diagnostics-instances', tab: 'diagnostics-instances', parent: 'diagnostics', labelKey: 'settings.diagnosticsInstances', icon: 'mdi-monitor-multiple' },
  { id: 'diagnostics-storage', tab: 'diagnostics-storage', parent: 'diagnostics', labelKey: 'settings.diagnosticsStorage', icon: 'mdi-database-outline' },
  { id: 'diagnostics-performance', tab: 'diagnostics-performance', parent: 'diagnostics', labelKey: 'settings.diagnosticsPerformance', icon: 'mdi-gauge' },
  { id: 'diagnostics-models', tab: 'harness-overview-diagnostics', parent: 'diagnostics', labelKey: 'settings.diagnosticsModels', icon: 'mdi-stethoscope', keywords: 'limit modelu model limit' },
  { id: 'diagnostics-tests', tab: 'diagnostics-tests', parent: 'diagnostics', labelKey: 'settings.diagnosticsTests', icon: 'mdi-test-tube', devOnly: true },
];

const CATEGORIES_BY_ID = new Map(SETTINGS_CATEGORIES.map((category) => [category.id, category]));
const SUBCATEGORIES_BY_ID = new Map(SETTINGS_SUBCATEGORIES.map((sub) => [sub.id, sub]));

/**
 * Walk a subcategory parent chain up to its root category in `SETTINGS_CATEGORIES`.
 *
 * @param {string} id
 */
function rootCategoryForNodeId(id) {
  let cursor = id;
  const seen = new Set();
  while (cursor && !seen.has(cursor)) {
    if (CATEGORIES_BY_ID.has(cursor)) return CATEGORIES_BY_ID.get(cursor);
    seen.add(cursor);
    cursor = SUBCATEGORIES_BY_ID.get(cursor)?.parent || '';
  }
  return undefined;
}

const CATEGORIES_BY_LENGTH = [...SETTINGS_CATEGORIES].sort((a, b) => b.id.length - a.id.length);

/**
 * Resolve the root category for any settings tab id (including legacy aliases and nested subtabs).
 *
 * @param {string} tab
 */
export function settingsCategoryForTab(tab) {
  const resolved = remapSettingsTab(tab);
  if (!resolved) return undefined;
  const direct = SETTINGS_CATEGORIES.find((c) => c.id === resolved || (c.tab || c.id) === resolved);
  if (direct) return direct;
  const sub = SETTINGS_SUBCATEGORIES.find(
    (node) => remapSettingsTab(node.tab) === resolved
      || node.id === resolved
      || (Array.isArray(node.matchTabs) && node.matchTabs.some((mt) => remapSettingsTab(mt) === resolved)),
  );
  if (sub) return rootCategoryForNodeId(sub.parent);
  return CATEGORIES_BY_LENGTH.find(({ id }) => resolved === id || resolved.startsWith(`${id}-`));
}
