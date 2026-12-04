import { crHeaders, cretliApiFetch, getCurrentLang } from './runtime.js';

/** Generic files stay binary; image/video callers retain their existing endpoints. */
export async function uploadFile(file) {
  if (!(file instanceof File)) return { ok: false, error: 'Expected a File' };
  const response = await cretliApiFetch('/api/upload-file', {
    method: 'POST',
    headers: crHeaders({ 'Content-Type': 'application/octet-stream', 'X-Cretli-File-Name': encodeURIComponent(file.name) }, '/api/upload-file'),
    body: file,
  }, { acceptLanguage: getCurrentLang() });
  return response.json();
}
