/**
 * Human text of the "unused weekly limit" alert and of deadline offers, in the
 * communication language. Dates use the server's time zone and always name it.
 */

import { msgLang } from '../messages.js';

const PROVIDER_NAMES: Record<string, string> = Object.freeze({
  claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity',
});
const POOL_NAMES: Record<string, string> = Object.freeze({ gemini: 'Gemini', claude_gpt: 'Claude/GPT' });
const DAY_KEYS = Object.freeze(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']);

export interface WorkContext { readyTodos: number | null; autopilots: number | null }

const localeOf = (lang: string) => (lang === 'pl' ? 'pl-PL' : 'en-GB');

function formatInstant(ms: number, lang: string, timeZone: string | undefined, options: Intl.DateTimeFormatOptions): string {
  return new Intl.DateTimeFormat(localeOf(lang), { timeZone, ...options }).format(ms);
}

function clock(ms: number, lang: string, timeZone?: string): string {
  return formatInstant(ms, lang, timeZone, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
}

function zoneName(ms: number, lang: string, timeZone?: string): string {
  return new Intl.DateTimeFormat(localeOf(lang), { timeZone, timeZoneName: 'short' })
    .formatToParts(ms).find((part) => part.type === 'timeZoneName')?.value || '';
}

/** "on Sunday at 16:00 CET"; only for instants less than a week away. */
export function weekdayInstant(ms: number, lang: string, timeZone?: string): string {
  const short = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short' }).format(ms).toLowerCase();
  const day = msgLang(lang, `limitReminder.day.${DAY_KEYS.includes(short) ? short : 'sun'}`);
  return msgLang(lang, 'limitReminder.dayAt', { day, time: clock(ms, lang, timeZone), zone: zoneName(ms, lang, timeZone) });
}

/** Full date, time and zone. */
export function dateInstant(ms: number, lang: string, timeZone?: string): string {
  const date = formatInstant(ms, lang, timeZone, { day: 'numeric', month: 'long', year: 'numeric' });
  return `${date}, ${clock(ms, lang, timeZone)} ${zoneName(ms, lang, timeZone)}`.trim();
}

/** Name of the account from Settings. An e-mail address never leaves the server. */
export function accountDisplayName(alert: Record<string, any>, lang: string): string {
  const label = String(alert.accountLabel || '').trim();
  if (label && !label.includes('@')) return label;
  if (alert.isLocal) return msgLang(lang, 'limitReminder.defaultAccount');
  const id = String(alert.accountKey || '').replace(/@\d+$/, '').slice(-4);
  return msgLang(lang, 'limitReminder.otherAccount', { id });
}

export function planUnusedText(alert: Record<string, any>, lang: string, timeZone?: string): { title: string; body: string } {
  const name = PROVIDER_NAMES[alert.harness] || String(alert.harness || '');
  const type = String(alert.rateLimitType || '');
  const pool = POOL_NAMES[type.slice(0, Math.max(0, type.lastIndexOf(':')))];
  const provider = pool ? `${name} (${pool})` : name;
  const parts = [msgLang(lang, 'limitReminder.unusedBody', {
    provider, account: accountDisplayName(alert, lang), percent: Math.round(Number(alert.unusedPercent) || 0),
    when: weekdayInstant(Date.parse(alert.resetsAt), lang, timeZone),
  })];
  const observedMs = Date.parse(String(alert.observedAt || ''));
  if (alert.stale && Number.isFinite(observedMs)) {
    parts.push(msgLang(lang, 'limitReminder.staleData', { when: dateInstant(observedMs, lang, timeZone) }));
  }
  const work = alert.work as WorkContext | undefined;
  if (work?.readyTodos != null) parts.push(msgLang(lang, 'limitReminder.readyTodos', { count: work.readyTodos }));
  if (work?.autopilots != null) {
    parts.push(work.autopilots > 0
      ? msgLang(lang, 'limitReminder.watcherOn', { count: work.autopilots })
      : msgLang(lang, 'limitReminder.watcherOff'));
  }
  return { title: msgLang(lang, 'limitReminder.unusedTitle', { provider }), body: parts.join(' ') };
}

/**
 * Ready todos and running autopilots over all enabled projects. A part that
 * cannot be read stays null and is left out of the text.
 */
export async function readWorkContext(dataDir?: unknown): Promise<WorkContext> {
  const { resolveDataPath } = await import('../runtime-paths.js');
  const dir = String(dataDir || '').trim() || resolveDataPath();
  const context: WorkContext = { readyTodos: null, autopilots: null };
  try {
    const { loadWorkspaceWatcherStatuses } = await import('../persist/workspace-watchers-persist.js');
    context.autopilots = loadWorkspaceWatcherStatuses({ dataDir: dir })
      .filter((row: Record<string, any>) => row.mode === 'autopilot' && !row.paused && !row.stopReason).length;
  } catch { /* left out of the text */ }
  try {
    const [{ getTodoRepository }, { listEnabledWorkspaceHomes }] = await Promise.all([
      import('../persist/todo-repository.js'), import('../todo-home.js'),
    ]);
    const repository = getTodoRepository(dir);
    let ready = 0;
    for (const { home } of listEnabledWorkspaceHomes()) ready += (await repository.counts(home)).byStatus.ready || 0;
    context.readyTodos = ready;
  } catch { /* left out of the text */ }
  return context;
}
