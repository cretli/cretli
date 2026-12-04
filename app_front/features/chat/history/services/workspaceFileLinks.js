/** Recognize file references (including local file:// URIs) without changing web URLs or in-page anchors. */
export function workspaceFilePath(href) {
  let value = String(href || '').trim();
  if (!value) return null;
  const localFileMatch = value.match(/^file:\/\/(?:localhost)?(\/.*)$/i);
  if (localFileMatch) {
    value = localFileMatch[1];
  } else if (/^(?:[a-z][a-z\d+.-]*:|\/\/|[?#])/i.test(value)) {
    return null;
  } else if (/^\/(?:api|uploads|dist)(?:\/|$)/.test(value)) {
    return null;
  }
  let decoded;
  try { decoded = decodeURIComponent(value.split(/[?#]/)[0]); } catch { return null; }
  if (localFileMatch && /^\/[A-Za-z]:\//.test(decoded)) decoded = decoded.slice(1);
  decoded = decoded.replace(/:\d+(?::\d+)?$/, '');
  if (!decoded || /[\0\r\n\\]/.test(decoded)) return null;
  return decoded;
}

/** One delegated listener survives streaming Markdown repaints. */
export function bindWorkspaceFileLinks(host, chatId) {
  if (!chatId || host.dataset.workspaceFileLinks === '1') return;
  host.dataset.workspaceFileLinks = '1';
  host.addEventListener('click', (event) => {
    const link = event.target?.closest?.('a[href]');
    if (!link || !host.contains(link)) return;
    const path = workspaceFilePath(link.getAttribute('href'));
    if (!path) return;
    event.preventDefault();
    event.stopPropagation();
    void import('./workspaceFilePreview.js').then(({ openWorkspaceFilePreview }) => {
      openWorkspaceFilePreview(chatId, path);
    });
  });
}
