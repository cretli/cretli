import { execFileSync } from 'node:child_process';
import os from 'node:os';

/**
 * Explains an EADDRINUSE on a WSL2 host in mirrored networking mode. There WSL shares the Windows
 * ports, so a Windows `netsh interface portproxy` rule left over from NAT mode holds the port even
 * though nothing listens on it inside WSL (`ss` shows it free). Returns null elsewhere.
 *
 * @param {number} port
 * @param {{ release?: string, readMode?: () => string }} [deps]
 * @returns {string | null}
 */
export function addressInUseHint(port, deps = {}) {
  const release = deps.release ?? os.release();
  if (!/microsoft/i.test(release)) return null;
  let mode = '';
  try {
    mode = String(deps.readMode
      ? deps.readMode()
      : execFileSync('wslinfo', ['--networking-mode'], { timeout: 2000, encoding: 'utf8' })).trim().toLowerCase();
  } catch { return null; }
  if (mode !== 'mirrored') return null;
  return `Port ${port} is in use. WSL runs in mirrored networking mode and shares ports with Windows: `
    + 'a Windows portproxy rule left over from NAT mode may hold it. In Windows run '
    + '`netsh interface portproxy show all` and remove the rule for this port in an elevated PowerShell: '
    + `netsh interface portproxy delete v4tov4 listenport=${port} listenaddress=0.0.0.0`;
}
