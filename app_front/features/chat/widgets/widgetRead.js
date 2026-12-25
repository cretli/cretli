import { previewContext, savePreview } from './widgetPreview.js';
import { getChatWidgetCrossWorkspaceMode } from '../chatSettingsPrefs.js';
import { getTodoWorkspaceFile, getTodoWorkspaceFolder } from '../../todo/todoWorkspaceScope.js';
import { readTodoWidgetProps } from './todo/todoWidgetModel.js';
import { cretliApiFetch } from '../../../lib/cretliApiRequest.js';
import { retryWidgetRead, WidgetReadError, widgetDataCache } from './widgetDataCache.js';

/** Capture the scope before starting either request. A reveal applies only to its own card. */
export function widgetScope(chatId) {
  const params = new URLSearchParams();
  if (chatId) params.set('chatId', chatId);
  const folder = getTodoWorkspaceFolder();
  const file = getTodoWorkspaceFile();
  if (folder) params.set('workspaceFolder', folder);
  if (file) params.set('workspaceFile', file);
  params.set('crossWorkspace', getChatWidgetCrossWorkspaceMode());
  return params;
}

export function todoResolverUrl(scope, ids, revealed = new Set()) {
  const params = new URLSearchParams({ ids: ids.join(',') });
  for (const [key, value] of scope) params.set(key, value);
  if (revealed.size) params.set('reveal', [...revealed].join(','));
  return `/api/chat-widgets/todo-resolve?${params}`;
}

export function decisionResolverUrl(scope, id, revealed = false) {
  const params = new URLSearchParams(scope);
  if (revealed) params.set('reveal', '1');
  return `/api/chat-widgets/decision-resolve/${encodeURIComponent(id)}?${params}`;
}

/** Warm only the matching resolver read, leaving widget metadata independent of workspace policy. */
function seedWidgetData(body, scope, seed) {
  const { item, resolved } = body;
  if (!resolved?.ok) return;
  if (item?.type === 'decision') {
    const id = String(item.props?.decision_id || '').trim();
    if (id && resolved.state && (!resolved.decision || resolved.decision.id === id)) {
      seed(decisionResolverUrl(scope, id), resolved);
    }
    return;
  }
  if (item?.type !== 'todo' || !Array.isArray(resolved.entries)) return;
  const { todoIds } = readTodoWidgetProps(body.item.props);
  if (todoIds.length && todoIds.every((id, i) => resolved.entries[i]?.ref === id)
    && todoIds.length === resolved.entries.length) {
    seed(todoResolverUrl(scope, todoIds), resolved.entries);
  }
}

/** Request related data on cold mounts only. A retry can recover the shell independently. */
export function readWidgetInstance(key, widgetId, chatId, force = false, batch = null) {
  return widgetDataCache.read(key, (seed) => {
    const scope = widgetScope(chatId);
    const preview = previewContext(scope, 'widget', widgetId);
    const path = `/api/chat-widgets/${encodeURIComponent(widgetId)}`;
    let includeData = !force && !widgetDataCache.peek(key);
    return retryWidgetRead(async (signal) => {
      if (includeData && batch) {
        const card = await batch(scope, widgetId);
        if (card && !signal.aborted) {
          seedWidgetData(card, scope, seed);
          savePreview(preview, card.resolved);
          return { value: card.item };
        }
      }
      const query = includeData ? `${scope}&includeData=1` : new URLSearchParams({ chatId, crossWorkspace: scope.get('crossWorkspace') || 'block' });
      includeData = false;
      const response = await cretliApiFetch(`${path}?${query}`, { cache: 'no-store', signal });
      const body = await response.json().catch(() => null);
      if (!signal.aborted && [401, 403, 404].includes(response.status)) savePreview(preview, null);
      if (!response.ok || !body?.item) {
        throw new WidgetReadError(body?.code || 'widget_unavailable', { status: response.ok ? 0 : response.status });
      }
      if (!signal.aborted) {
        seedWidgetData(body, scope, seed);
        if (body.resolved) savePreview(preview, body.resolved);
      }
      return { value: body.item };
    });
  }, { force });
}

/** Share the lean rows independently of the slower detail requests, including across remounts. */
export function readTodoRows(url, force) {
  if (!force && widgetDataCache.isFresh(url)) return widgetDataCache.peek(url);
  return widgetDataCache.read(url, () => retryWidgetRead(async (signal) => {
    const response = await cretliApiFetch(url, { cache: 'no-store', signal });
    const body = await response.json().catch(() => null);
    if (!response.ok || !Array.isArray(body?.entries)) {
      throw new WidgetReadError('todo_list_unavailable', { status: response.ok ? 0 : response.status });
    }
    return { value: body.entries };
  }), { force });
}

/** The pinned dialog and the transcript must share both the scope and the pending read. */
export function readDecision(url, force = false) {
  if (!force && widgetDataCache.isFresh(url)) return Promise.resolve(widgetDataCache.peek(url));
  const preview = previewContext(new URLSearchParams(url.split('?')[1]), 'decision', url);
  return widgetDataCache.read(url, () => retryWidgetRead(async (signal) => {
    const response = await cretliApiFetch(url, { cache: 'no-store', signal });
    if (!signal.aborted && [401, 403, 404].includes(response.status)) savePreview(preview, null);
    if (response.status === 404) return { value: { state: 'not_found' } };
    if (!response.ok) throw new WidgetReadError(`HTTP ${response.status}`, { status: response.status });
    const value = await response.json();
    if (!signal.aborted) savePreview(preview, value);
    return { value };
  }), { force });
}

export function warmDecision(chatId, decisionId) {
  const url = decisionResolverUrl(widgetScope(chatId), decisionId);
  return readDecision(url);
}

export function warmWidget(chatId, widgetId) {
  const key = `widget:${chatId}:${widgetId}`;
  if (!widgetDataCache.peek(key)) return readWidgetInstance(key, widgetId, chatId);
}

// A rolling deployment may still serve the previous API. Probe it only once per minute.
let retryBatchAfter = 0;

// Reserve each cache slot synchronously, so a mounting host joins the same flight.
export function warmReplayBatch(chatId, ids) {
  const cold = ids.filter((id) => !widgetDataCache.peek(`widget:${chatId}:${id}`));
  if (cold.length < 2) return cold.length ? warmWidget(chatId, cold[0]) : undefined;
  if (Date.now() < retryBatchAfter || typeof AbortSignal.timeout !== 'function') {
    return Promise.all(cold.map((id) => warmWidget(chatId, id)));
  }
  let flight;
  const batch = async (scope, id) => {
    flight ??= cretliApiFetch(`/api/chat-widgets/batch/read?${scope}&ids=${cold.join(',')}`, {
      cache: 'no-store', signal: AbortSignal.timeout(2500),
    }).then((res) => {
      if (res.status === 404 || res.status === 405) retryBatchAfter = Date.now() + 60_000;
      return res.ok ? res.json() : null;
    }).catch(() => null);
    const body = await flight;
    return body?.cards?.find((card) => card?.item?.id === id && card.item.chatId === chatId);
  };
  return Promise.all(cold.map((id) => readWidgetInstance(`widget:${chatId}:${id}`, id, chatId, false, batch)));
}
