import fs from 'node:fs';
import crypto from 'node:crypto';
import { apkService as defaultService } from './service.js';

const failures = new Map();
const FAILURE_LIMIT = 30;
const FAILURE_WINDOW_MS = 60_000;
const FAILURE_MAP_LIMIT = 4096;
function blocked(ip) {
  const now = Date.now();
  for (const [key, row] of failures) if (row.reset <= now) failures.delete(key);
  const row = failures.get(ip);
  if (!row) return false;
  failures.delete(ip); failures.set(ip, row);
  return row.count >= FAILURE_LIMIT;
}
function privateAddress(raw) {
  let ip = String(raw || '').toLowerCase().replace(/^::ffff:/, '').replace(/^\[|\]$/g, '');
  if (ip === '::1' || ip === 'localhost') return true;
  if (/^127\./.test(ip) || /^10\./.test(ip) || /^192\.168\./.test(ip) || /^169\.254\./.test(ip) || /^172\.(1[6-9]|2\d|3[01])\./.test(ip) || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)) return true;
  return /^(fc|fd)[0-9a-f]{2}:/i.test(ip) || /^fe[89ab][0-9a-f]:/i.test(ip);
}
function esc(value) { return String(value || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function safeFilename(release) { return `${release.packageName}-${release.versionName}`.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 180) + '.apk'; }
function streamFile(req, res, file, range, size, createStream) {
  const options = range ? { start: range.start, end: range.end } : undefined;
  const stream = createStream(file, options);
  const onClose = () => { if (!res.writableEnded) stream.destroy(); };
  req.on('aborted', onClose); res.on('close', onClose);
  stream.on('error', () => {
    req.off('aborted', onClose); res.off('close', onClose);
    if (!res.headersSent) res.status(404).end(); else res.destroy();
  });
  stream.on('close', () => { req.off('aborted', onClose); res.off('close', onClose); });
  if (range) res.status(206).set({ 'Content-Range': `bytes ${range.start}-${range.end}/${size}`, 'Content-Length': String(range.end - range.start + 1) });
  else res.set('Content-Length', String(size));
  stream.pipe(res);
}
function html(rows, lang, token) {
  const pl = lang === 'pl';
  return `<!doctype html><html lang="${pl ? 'pl' : 'en'}"><meta name="viewport" content="width=device-width,initial-scale=1"><meta charset="utf-8"><title>APK releases</title><style>body{font:16px system-ui;max-width:680px;margin:2rem auto;padding:0 1rem;background:#111;color:#eee}article{padding:1rem;margin:1rem 0;background:#222;border-radius:12px}a{display:inline-block;padding:.7rem 1rem;background:#48a;color:white;border-radius:8px;text-decoration:none}small{color:#aaa}</style><h1>${pl ? 'Wydania APK' : 'APK releases'}</h1>${rows.map((r) => `<article><h2>${esc(r.label)}</h2><p>${esc(r.packageName)} · ${esc(r.versionName)} (${esc(r.versionCode)})</p><small>${esc(r.createdAt)} · ${r.size} B · SHA-256 ${esc(r.sha256.slice(0, 16))}…</small><p><a href="/apk/${encodeURIComponent(token)}/${encodeURIComponent(r.releaseId)}.apk">${pl ? 'Pobierz i zainstaluj' : 'Download and install'}</a></p></article>`).join('') || `<p>${pl ? 'Brak wydań.' : 'No releases.'}</p>`}</html>`;
}
export function registerApkRoutes(app, { service = defaultService, createStream = fs.createReadStream } = {}) {
  app.use('/apk', (req, res, next) => privateAddress(req.ip || req.socket?.remoteAddress) ? next() : res.sendStatus(404));
  app.get('/apk/:token/releases.json', (req, res) => {
    const feed = findFeed(service, req.params.token, req.ip);
    if (!feed) return res.sendStatus(404);
    res.set('Cache-Control', 'no-store').json(service.list(feed.workspaceFolder));
  });
  app.get('/apk/:token/:releaseId.apk', (req, res) => {
    const feed = findFeed(service, req.params.token, req.ip);
    const release = service.findRelease(req.params.releaseId);
    if (!feed || !release || feed.workspaceFolder !== release.workspaceFolder) return res.sendStatus(404);
    res.set({ 'Content-Type': 'application/vnd.android.package-archive', 'Content-Disposition': `attachment; filename="${safeFilename(release)}"`, 'Cache-Control': 'no-store', 'Accept-Ranges': 'bytes' });
    const file = service.getReleasePath(req.params.releaseId);
    if (!file) return res.sendStatus(404);
    const range = req.headers.range;
    if (range && /^bytes=\d*-\d*$/.test(range)) {
      const [startText, endText] = range.slice(6).split('-'); const size = fs.statSync(file).size;
      const start = startText ? Number(startText) : Math.max(0, size - Number(endText));
      const end = endText && startText ? Math.min(Number(endText), size - 1) : size - 1;
      if (start > end || start >= size) return res.status(416).set('Content-Range', `bytes */${size}`).end();
      streamFile(req, res, file, { start, end }, size, createStream); return;
    }
    streamFile(req, res, file, null, fs.statSync(file).size, createStream);
  });
  app.get('/apk/:token/', (req, res) => {
    const feed = findFeed(service, req.params.token, req.ip);
    if (!feed) return res.sendStatus(404);
    res.set('Cache-Control', 'no-store').type('html').send(html(service.list(feed.workspaceFolder), /^pl\b/i.test(req.get('accept-language') || '') ? 'pl' : 'en', req.params.token));
  });
}
function safeEqual(a, b) { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); }
function findFeed(service, token, ip) {
  if (blocked(ip)) return null;
  const rows = service.listAllFeeds?.() || [];
  const result = rows.find((f) => safeEqual(f.token, token)) || null;
  if (!result) throttle(ip);
  return result;
}
function throttle(ip) {
  const now = Date.now();
  for (const [key, row] of failures) if (row.reset <= now) failures.delete(key);
  let row = failures.get(ip);
  if (!row) row = { count: 0, reset: now + FAILURE_WINDOW_MS };
  row.count = Math.min(FAILURE_LIMIT, row.count + 1);
  failures.delete(ip); failures.set(ip, row);
  while (failures.size > FAILURE_MAP_LIMIT) failures.delete(failures.keys().next().value);
}
