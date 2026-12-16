/** Local release validation has deliberately no transport, registry, token or build dependency. */
import { readStarter, inspectReleaseLayout } from './starter.js';

const planFor = project => ({ mode: 'dry-run', project,
  operations: ['read-manifest', 'validate-four-parts', 'verify-sizes', 'verify-sha256'], deviceWrites: 0 });
const failed = (project, error) => ({ ok: false, status: 422,
  error: error.code === 'ENOENT' ? 'firmware-part-missing' : (error.code === 'starter-checksum-mismatch' ? error.code : 'invalid-starter'),
  plan: planFor(project), validation: { ok: false } });

/** Preflight success is not a checksum validation result. It only permits later ordered validation. */
export function preflightEsp32Release({ workspace, project }) {
  try { inspectReleaseLayout({ workspace, project }); return { ok: true }; }
  catch (error) { return failed(project, error); }
}

export function validateEsp32Release({ workspace, project }) {
  try {
    const manifest = readStarter('manifest.json', { workspace, project });
    return { ok: true, plan: planFor(project), validation: { ok: true, board: manifest.board, version: manifest.version,
      parts: manifest.parts.map(({ file, address, size, sha256 }) => ({ file, address, size, sha256 })) } };
  } catch (error) { return failed(project, error); }
}
