/** Cache catalog metadata only; availability is checked afresh for each chat. */
export function createModuleToolCatalog(fetchApi, { now = Date.now, ttlMs = 30_000 } = {}) {
  const pending = new Map();
  const cache = new Map();
  async function metadata(url) {
    const saved = cache.get(url);
    if (saved && now() - saved.at < ttlMs) return saved.body;
    if (pending.has(url)) return pending.get(url);
    const promise = (async () => {
      const response = await fetchApi(url);
      if (!response.ok) throw new Error('catalog-unavailable');
      const body = await response.json();
      cache.set(url, { at: now(), body });
      return body;
    })();
    pending.set(url, promise);
    try { return await promise; } finally { pending.delete(url); }
  }
  return async (chatId) => {
    const data = await metadata('/api/mcp/servers');
    const rows = await Promise.all((data.servers || []).map(async (server) => {
      try {
        const url = `/api/mcp/servers/${encodeURIComponent(server.id)}`;
        const availability = await fetchApi(`${url}/availability?chatId=${encodeURIComponent(chatId)}`);
        if (!availability.ok || !(await availability.json()).chat?.available) return [];
        const body = await metadata(`${url}/tools`);
        return (body.tools || []).map((tool) => ({ ...tool, name: server.kind === 'builtin-cretli' ? `mcp__cretli_builtincretl__${tool.name}` : `${server.id}/${tool.name}` }));
      } catch { return []; }
    }));
    return rows.flat();
  };
}
