/**
 * The one Cretli origin allowed to embed the Cretli Admin confirmation frame. It must match the
 * `--cretli-origin` given to `admin/install.sh`. There is no default: unset disables the frame.
 *
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @returns {string} an https origin, or '' when unset or invalid
 */
export function readAdminParentOrigin(env = process.env) {
  const value = String(env.CRETLI_ADMIN_PARENT_ORIGIN || '').trim();
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value ? value : '';
  } catch {
    return '';
  }
}
