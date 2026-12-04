import { readdirSync, statSync } from 'node:fs';
import os from 'node:os';

const socketExists = (path) => {
  try { return statSync(path).isSocket(); } catch { return false; }
};

/** Service-launched WSL processes may lack the interop socket inherited by terminal sessions. */
export function windowsHelperEnv({ env = process.env, release = os.release(), list = () => readdirSync('/run/WSL'), isSocket = socketExists } = {}) {
  if (!/microsoft/i.test(release) || (env.WSL_INTEROP && isSocket(env.WSL_INTEROP))) return env;
  let entries;
  try { entries = list().filter((name) => /^\d+_interop$/.test(name)); } catch { return env; }
  // Prefer WSL init's stable endpoint over one owned by a short-lived terminal.
  entries.sort((a, b) => Number(a.split('_')[0]) - Number(b.split('_')[0]));
  const name = entries.find((entry) => isSocket(`/run/WSL/${entry}`));
  return name ? { ...env, WSL_INTEROP: `/run/WSL/${name}` } : env;
}
