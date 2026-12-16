/** Icons for the settings tree: harness logos for providers, MDI glyph classes elsewhere. */

const HARNESS_LOGOS = Object.freeze({
  sdk: 'cursor.svg',
  openrouter: 'openrouter.svg',
  opencode: 'opencode.svg',
  codebuddy: 'codebuddy.svg',
  deepseek: 'deepseek.svg',
  mistral: 'mistral.svg',
  zai: 'zai.svg',
  mimo: 'mimo.svg',
  qwen: 'qwen.svg',
  claude: 'claude.svg',
  codex: 'codex.svg',
  antigravity: 'antigravity.svg',
});

/** Last id segment -> MDI class. */
const SEGMENT_ICONS = Object.freeze({
  overview: 'mdi-view-dashboard-outline',
  general: 'mdi-tune-variant',
  plugins: 'mdi-puzzle-outline',
  diagnostics: 'mdi-stethoscope',
  roles: 'mdi-account-group-outline',
  statistics: 'mdi-chart-bar',
  sources: 'mdi-database-outline',
  keys: 'mdi-key-outline',
  models: 'mdi-cube-outline',
  approvals: 'mdi-shield-check-outline',
  stats: 'mdi-chart-line',
  ai: 'mdi-creation-outline',
  commands: 'mdi-slash-forward-box',
  replies: 'mdi-comment-flash-outline',
  widgets: 'mdi-widgets-outline',
  titles: 'mdi-format-title',
  archive: 'mdi-archive-outline',
  uploads: 'mdi-upload-outline',
  attachments: 'mdi-paperclip',
  recovery: 'mdi-backup-restore',
  limits: 'mdi-speedometer',
  review: 'mdi-clipboard-check-outline',
  sessions: 'mdi-history',
  lessons: 'mdi-school-outline',
  prompts: 'mdi-text-box-outline',
  certificates: 'mdi-certificate-outline',
  network: 'mdi-lan',
  autostart: 'mdi-power-cycle',
  companion: 'mdi-cellphone-link',
  mcp: 'mdi-puzzle-outline',
  clients: 'mdi-account-network-outline',
  operator: 'mdi-account-cog-outline',
  playbook: 'mdi-book-open-variant',
  proposals: 'mdi-lightbulb-outline',
  activity: 'mdi-pulse',
  monitor: 'mdi-eye-outline',
  settings: 'mdi-cog-outline',
  scout: 'mdi-radar',
  actions: 'mdi-flash-outline',
  notifications: 'mdi-bell-outline',
  channels: 'mdi-bell-ring-outline',
  rules: 'mdi-tune-variant',
  terminal: 'mdi-console-line',
  voice: 'mdi-microphone-outline',
  mic: 'mdi-microphone-outline',
  authority: 'mdi-shield-account-outline',
  engines: 'mdi-key-variant',
  docs: 'mdi-file-document-outline',
  browser: 'mdi-web',
  storage: 'mdi-database-outline',
  jobs: 'mdi-timer-cog-outline',
  analytics: 'mdi-chart-line',
  billing: 'mdi-currency-usd',
  delegations: 'mdi-source-branch',
  ssh: 'mdi-shield-key-outline',
  fleet: 'mdi-server-network-outline',
  devices: 'mdi-devices',
  backups: 'mdi-backup-restore',
  updates: 'mdi-update',
  logs: 'mdi-text-box-search-outline',
  instances: 'mdi-monitor-multiple',
  performance: 'mdi-gauge',
  tests: 'mdi-test-tube',
});

/**
 * @param {{ id: string, icon?: string }} node
 * @returns {{ kind: 'img', src: string } | { kind: 'mdi', cls: string } | null}
 */
export function resolveSettingsNodeIcon(node) {
  if (node.icon) return { kind: 'mdi', cls: node.icon };
  const provider = /^harness-([a-z]+)$/.exec(node.id)?.[1];
  if (provider && HARNESS_LOGOS[provider]) return { kind: 'img', src: `/harness-icons/${HARNESS_LOGOS[provider]}` };
  const segment = node.id.split('-').pop() || '';
  const cls = SEGMENT_ICONS[segment];
  return cls ? { kind: 'mdi', cls } : { kind: 'mdi', cls: 'mdi-circle-small' };
}
