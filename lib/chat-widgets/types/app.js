/**
 * `app` chat widget: pure view model of one registry app (`.cretli/apps.json`) and the plain-text
 * fallback `widget_show` returns. Shared by the server and the browser renderer, so it has no Node
 * imports. Reading the status never starts or stops anything: actions are human clicks on the Apps
 * REST routes (`POST /api/apps/:id/start|stop|restart`).
 *
 * View `embed` shows the app's declared `widget` view (`.cretli/apps.json`) in a sandboxed iframe
 * through the Cretli app proxy (lib/chat-widgets/app-proxy.js) while the app runs; a stopped app
 * shows its state and the Start button instead.
 */

/** Views the native widget renders. */
export const APP_WIDGET_VIEWS = Object.freeze(['status', 'embed']);

/** @param {unknown} value */
function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * @param {Record<string, any> | null | undefined} props
 * @returns {{ appId: string, view: string, supported: boolean }}
 */
export function readAppWidgetProps(props) {
  const view = text(props?.view) || 'status';
  return { appId: text(props?.app_id), view, supported: APP_WIDGET_VIEWS.includes(view) };
}

/**
 * Port line for the widget, including only active LAN shares.
 *
 * @param {Record<string, any>} report
 * @param {Record<string, any>} port one entry of an app status `ports[]`
 */
function summarizePort(report, port) {
  const number = Number(port?.port);
  const host = text(report.lanHost);
  const share = report.exposures?.find(e => e.port === number && e.state === 'active');
  const lanUrl = port?.listening && ['http', 'api'].includes(port.role)
    && share && Date.parse(share.expiresAt) > Date.now() && /^[a-z0-9.-]+$/i.test(host)
    && Number.isInteger(number) && number > 0 && number <= 65535
    ? `http://${host}:${number}` : '';
  const health = port?.health;
  /** @type {'ok' | 'failing' | 'none'} */
  let healthState = 'none';
  if (health && !health.skipped) healthState = health.ok ? 'ok' : 'failing';
  return {
    port: number,
    lanUrl,
    listening: port?.listening === true,
    bind: text(port?.listener?.address),
    ownedBy: text(port?.ownedBy),
    health: healthState,
    healthCode: Number.isFinite(Number(health?.code)) && health?.code !== null ? Number(health.code) : null,
    localUrl: Number.isInteger(number) && number > 0 ? `http://127.0.0.1:${number}` : '',
  };
}

/**
 * View model of one app from an apps status report (`GET /api/apps/status`, `apps.status()`).
 *
 * @param {Record<string, any> | null | undefined} report
 * @param {string} appId
 */
export function buildAppWidgetModel(report, appId) {
  const apps = Array.isArray(report?.apps) ? report.apps : [];
  const app = apps.find((row) => text(row?.id) === text(appId));
  if (!app) return { found: false, appId: text(appId), valid: report?.valid !== false };
  const ports = (Array.isArray(app.ports) ? app.ports : []).map(port => summarizePort(report, port));
  const status = text(app.status) || 'stopped';
  const external = app.external === true;
  const running = status === 'running';
  const listening = ports.find((port) => port.listening);
  const declared = app.widget && typeof app.widget === 'object' && Number.isInteger(app.widget.port) ? app.widget : null;
  return {
    found: true,
    appId: text(app.id),
    name: text(app.name) || text(app.id),
    status,
    external,
    running,
    ports,
    localUrl: listening?.localUrl || '',
    lastChangeAt: text(app.lastChangeAt),
    errors: Array.isArray(app.errors) ? app.errors.map((entry) => String(entry)) : [],
    // Cretli only starts and stops its own runs; an external app is observed, never controlled.
    canStart: !external && !running,
    canStop: !external && running,
    canRestart: !external && running,
    // Declared embed view (`widget` in apps.json); null when the app has none.
    widget: declared
      ? {
        port: Number(declared.port),
        path: text(declared.path) || '/',
        title: text(declared.title),
        height: Number.isInteger(declared.height) ? Number(declared.height) : null,
      }
      : null,
  };
}

/**
 * One fallback line: "<name> (<id>) — <status>, ports: 3000 listening (health ok), <link>".
 * View `embed` adds what the chat shows: the embedded widget, or the stopped state with Start.
 *
 * @param {Record<string, any> | null | undefined} report
 * @param {string} appId
 * @param {string} [view]
 * @returns {string}
 */
export function describeAppWidgetLine(report, appId, view = 'status') {
  const model = buildAppWidgetModel(report, appId);
  if (!model.found) return `App ${text(appId) || '(empty id)'} — not found in .cretli/apps.json`;
  const line = describeStatusLine(model);
  if (view !== 'embed') return line;
  if (!model.widget) return `${line}. Embed: this app declares no "widget" in .cretli/apps.json, so the chat shows its status only.`;
  const label = model.widget.title ? `"${model.widget.title}" ` : '';
  if (model.running) return `${line}. Embed: widget ${label}(port ${model.widget.port}, path ${model.widget.path}) is shown in the chat through the Cretli proxy.`;
  return `${line}. Embed: the app is ${model.status} and was not started (state: ${model.status}, canStart: ${model.canStart}); `
    + `the widget shows a Start button the human clicks.`;
}

/** @param {Record<string, any>} model */
function describeStatusLine(model) {
  const ports = model.ports.map((port) => {
    const health = port.health === 'none' ? '' : `, health ${port.health}`;
    return `${port.port} ${port.listening ? 'listening' : 'closed'}${health}`;
  });
  const parts = [`${model.name} (${model.appId}) — ${model.status}${model.external ? ' (external)' : ''}`];
  parts.push(ports.length ? `ports: ${ports.join('; ')}` : 'no ports');
  if (model.localUrl) parts.push(model.localUrl);
  return parts.join(', ');
}
