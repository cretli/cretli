import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fail } from './vault.js';

/**
 * Bulk import of upload keys from `CRETLI_PLAY_IMPORT_DIR`: one preview that matches every app
 * subdirectory to a registered project folder, and one owner approval that applies all of them.
 *
 * Every app still goes through `PlayImport.preview` and `PlayImport.apply`, so the checks (owner-only
 * files, keystore inside the app subdirectory, debug key refusal, source and vault hashes, session
 * binding) and the vault scope (`owner\nfolder`) are the same as for a single import. The OAuth
 * client is not part of a bulk import; it stays a separate, deliberate step.
 */

const MAX_APPS = 16;
const TTL_MS = 600000;
const normalize = value => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const errorCode = error => (error?.code && /^[a-z0-9-]+$/.test(error.code) ? error.code : 'play-operation-failed');

/** `folder=` and `package=` lines of `upload-key.txt`; never the passwords. */
function targetHints(bytes) {
  const hints = { folder: '', packageName: '' };
  for (const line of bytes.toString().split(/\r?\n/)) {
    const at = line.indexOf('=');
    if (at <= 0) continue;
    const name = line.slice(0, at).trim(), value = line.slice(at + 1).trim();
    if (name === 'folder') hints.folder = value;
    if (name === 'package') hints.packageName = value;
  }
  return hints;
}

function realFolder(folder) {
  try {
    const real = fs.realpathSync(folder);
    return fs.statSync(real).isDirectory() ? real : '';
  } catch { return ''; }
}

export class PlayBulkImport {
  /**
   * @param {{ playImport: import('./import.js').PlayImport, listFolders: () => string[], packageOf: (folder: string) => string | null, now?: () => number }} deps
   */
  constructor({ playImport, listFolders, packageOf, now = Date.now }) {
    this.playImport = playImport; this.listFolders = listFolders; this.packageOf = packageOf; this.now = now;
    this.batches = new Map();
  }

  /** Registered project folders (real paths, deduplicated) with their application id. */
  candidates() {
    const seen = new Map();
    for (const folder of this.listFolders()) {
      if (typeof folder !== 'string' || !path.isAbsolute(folder)) continue;
      const real = realFolder(folder);
      if (!real || seen.has(real)) continue;
      let packageName = null;
      try { packageName = this.packageOf(real) || null; } catch { packageName = null; }
      seen.set(real, { folder: real, packageName });
    }
    return [...seen.values()];
  }

  /**
   * The folder of one app: an explicit `folder=` (must be a registered folder), else `package=`
   * against the folders' application ids, else the folder whose name equals the slug once both are
   * reduced to letters and digits (`crejt-bluetooth` -> `CrejtBluetooth`). Never a guess between two.
   */
  match(slug, candidates) {
    const dir = this.playImport.appDir(slug);
    const hints = targetHints(this.playImport.readFile(path.join(dir, 'upload-key.txt'), 4096));
    let found;
    if (hints.folder) {
      const real = path.isAbsolute(hints.folder) ? realFolder(hints.folder) : '';
      found = candidates.filter(item => item.folder === real);
    } else if (hints.packageName) {
      found = candidates.filter(item => item.packageName === hints.packageName);
    } else {
      found = candidates.filter(item => normalize(path.basename(item.folder)) === normalize(slug));
    }
    if (found.length === 1) return found[0];
    throw fail(found.length ? 'import-folder-ambiguous' : 'import-folder-not-found');
  }

  prune() { for (const [id, batch] of this.batches) if (batch.expires < this.now()) this.batches.delete(id); }

  /**
   * @param {{ owner: string, session: string, vault: any, scopeOf: (folder: string) => string }} context
   */
  async preview({ owner, session, vault, scopeOf }) {
    this.prune();
    const sources = this.playImport.sources();
    if (!sources.available) throw fail(sources.reason, 404);
    const candidates = this.candidates();
    const apps = [...sources.apps].sort().slice(0, MAX_APPS);
    const items = [];
    for (const slug of apps) {
      let target;
      try { target = this.match(slug, candidates); }
      catch (error) { items.push({ slug, status: 'unmatched', error: errorCode(error) }); continue; }
      const { folder, packageName } = target;
      try {
        const preview = await this.playImport.preview({ slug }, { owner, folder, session, vault, scope: scopeOf(folder) });
        const signing = preview.signing;
        const current = !!signing.replacesFingerprint && signing.replacesFingerprint === signing.fingerprint;
        items.push({
          slug, folder, packageName, alias: signing.alias, fingerprint: signing.fingerprint,
          replacesFingerprint: current ? null : signing.replacesFingerprint,
          status: current ? 'current' : 'ready', previewId: current ? null : preview.previewId,
        });
      } catch (error) {
        items.push({ slug, folder, packageName, status: 'error', error: errorCode(error) });
      }
    }
    const ready = items.filter(item => item.status === 'ready');
    const bulkId = ready.length ? randomBytes(24).toString('base64url') : null;
    if (bulkId) {
      if (this.batches.size >= 8) this.batches.delete(this.batches.keys().next().value);
      this.batches.set(bulkId, { owner, session, expires: this.now() + TTL_MS, items: ready.map(({ slug, folder, previewId }) => ({ slug, folder, previewId })) });
    }
    return {
      bulkId,
      skipped: sources.apps.length > MAX_APPS ? sources.apps.length - MAX_APPS : 0,
      items: items.map(({ previewId, ...item }) => item),
    };
  }

  /**
   * @param {string} bulkId
   * @param {{ owner: string, session: string, service: any, scopeOf: (folder: string) => string }} context
   */
  async apply(bulkId, { owner, session, service, scopeOf }) {
    this.prune();
    const batch = typeof bulkId === 'string' ? this.batches.get(bulkId) : undefined;
    if (batch) this.batches.delete(bulkId);
    if (!batch || batch.expires < this.now() || batch.owner !== owner || batch.session !== session) throw fail('invalid-or-expired-import-preview', 409);
    const results = [];
    for (const { slug, folder, previewId } of batch.items) {
      try {
        const applied = await this.playImport.apply(previewId, { owner, folder, session, service, scope: scopeOf(folder) });
        results.push({ slug, folder, status: applied.state === 'imported' ? 'imported' : 'partial', fingerprint: applied.signing?.fingerprint || null });
      } catch (error) {
        results.push({ slug, folder, status: 'failed', error: errorCode(error) });
      }
    }
    return { state: results.every(item => item.status === 'imported') ? 'imported' : 'partial', results };
  }
}
