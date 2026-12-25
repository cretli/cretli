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
    const [data, availability] = await Promise.all([
      metadata('/api/mcp/servers'),
      fetchApi(`/api/mcp/chat-availability?chatId=${encodeURIComponent(chatId)}`),
    ]);
    if (!availability.ok) throw new Error('availability-unavailable');
    const available = new Set((await availability.json()).serverIds || []);
    const rows = await Promise.all((data.servers || []).filter((server) => available.has(server.id)).map(async (server) => {
      try {
        const body = await metadata(`/api/mcp/servers/${encodeURIComponent(server.id)}/tools`);
        return (body.tools || []).map((tool) => ({ ...tool, name: server.kind === 'builtin-cretli' ? `mcp__cretli_builtincretl__${tool.name}` : `${server.id}/${tool.name}` }));
      } catch { return []; }
    }));
    return rows.flat();
  };
}
