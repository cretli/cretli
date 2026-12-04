/**
 * `app` chat widget: pure view model of one registry app (`.cretli/apps.json`) and the plain-text
 * fallback `widget_show` returns. Shared by the server and the browser renderer, so it has no Node
 * imports. Reading the status never starts or stops anything: actions are human clicks on the Apps
 * REST routes (`POST /api/apps/:id/start|stop|restart`).
 */

/** Views the native widget renders. `embed` (app content in an iframe) is a later stage. */
export const APP_WIDGET_VIEWS = Object.freeze(['status']);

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
 * Port line for the widget: listener, bind address, health probe and the local link.
 *
 * @param {Record<string, any>} port one entry of an app status `ports[]`
 */
function summarizePort(port) {
  const number = Number(port?.port);
  const health = port?.health;
  /** @type {'ok' | 'failing' | 'none'} */
  let healthState = 'none';
  if (health && !health.skipped) healthState = health.ok ? 'ok' : 'failing';
  return {
    port: number,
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
  const ports = (Array.isArray(app.ports) ? app.ports : []).map(summarizePort);
  const status = text(app.status) || 'stopped';
  const external = app.external === true;
  const running = status === 'running';
  const listening = ports.find((port) => port.listening);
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
  };
}

/**
 * One fallback line: "<name> (<id>) — <status>, ports: 3000 listening (health ok), <link>".
 *
 * @param {Record<string, any> | null | undefined} report
 * @param {string} appId
 * @returns {string}
 */
export function describeAppWidgetLine(report, appId) {
  const model = buildAppWidgetModel(report, appId);
  if (!model.found) return `App ${text(appId) || '(empty id)'} — not found in .cretli/apps.json`;
  const ports = model.ports.map((port) => {
    const health = port.health === 'none' ? '' : `, health ${port.health}`;
    return `${port.port} ${port.listening ? 'listening' : 'closed'}${health}`;
  });
  const parts = [`${model.name} (${model.appId}) — ${model.status}${model.external ? ' (external)' : ''}`];
  parts.push(ports.length ? `ports: ${ports.join('; ')}` : 'no ports');
  if (model.localUrl) parts.push(model.localUrl);
  return parts.join(', ');
}
