import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';

/** Marks the Admin card of a server-built unlock command, so the UI can open it right after the owner's consent. */
export const DESKTOP_UNLOCK_PURPOSE = 'desktop_unlock';

const run = promisify(execFile);
const login = async (...args) => (await run('/usr/bin/loginctl', args, { timeout: 2000, maxBuffer: 8192 })).stdout.trim();

/** Only the local, active graphical display of the account running this server. */
export async function lockedDisplay(query = login, uid = process.getuid?.()) {
  if (!Number.isSafeInteger(uid) || uid <= 0) return null;
  try {
    const id = await query('show-user', String(uid), '-p', 'Display', '--value');
    if (!/^[a-zA-Z0-9]{1,32}$/.test(id)) return null;
    const raw = await query('show-session', id, '-p', 'User', '-p', 'Active', '-p', 'Remote', '-p', 'LockedHint', '-p', 'Type');
    const props = Object.fromEntries(raw.split('\n').map(line => line.split('=')));
    if (props.User === String(uid) && props.Remote === 'no' && props.Active === 'yes' &&
        props.LockedHint === 'yes' && ['wayland', 'x11'].includes(props.Type)) return { uid, id };
  } catch { /* No verified local display. */ }
  return null;
}

export async function probeUnlock() {
  if (process.platform !== 'linux' || !existsSync('/run/cretli-admin/broker.sock')) return null;
  return lockedDisplay();
}

/** The owner signs the exact operation. No model or client text goes into the command. */
export function unlockCommand({ uid, id }, expires) {
  if (!Number.isSafeInteger(uid) || uid <= 0 || !/^[a-zA-Z0-9]{1,32}$/.test(id) || !Number.isSafeInteger(expires)) throw new Error('invalid-display');
  const read = prop => `"$(/usr/bin/loginctl show-session ${id} -p ${prop} --value)"`;
  return [
    'set -eu',
    `test "$(/usr/bin/date +%s)" -lt ${expires}`,
    `test "$(/usr/bin/loginctl show-user ${uid} -p Display --value)" = ${id}`,
    `test ${read('User')} = ${uid}`,
    `test ${read('Remote')} = no`,
    `test ${read('Active')} = yes`,
    `test ${read('LockedHint')} = yes`,
    `/usr/bin/loginctl unlock-session ${id}`,
  ].join('\n');
}

export async function requestUnlock(entry, valid, registry, query = login) {
  const target = entry.target;
  const current = await lockedDisplay(query, target.uid);
  if (current?.id !== target.id || !valid()) return null;
  const { admin } = registry || await import('../mcp/builtin/admin-tools.js');
  const session = { chatId: entry.chatId };
  const call = (name, args) => admin.tools.find(tool => tool.name === name).handler(args, { session, purpose: DESKTOP_UNLOCK_PURPOSE, embedded: true });
  const command = unlockCommand(target, Math.floor(Math.min(entry.expiresAt, Date.now() + 300000) / 1000));
  const ticket = await call('admin_shell', { command, cwd: '/' });
  const id = ticket.structuredContent?.id;
  if (!id || ticket.isError) return null;
  // The consent card itself shows the signing step.
  entry.onUnlockTicket?.({ id, ref: ticket.structuredContent.ref, expiresAt: Math.min(entry.expiresAt, Date.now() + 300000) });
  // Cleanup is available even if the broker loses the result after executing the command.
  const relock = async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const owner = await query('show-session', target.id, '-p', 'User', '--value');
        if (owner !== String(target.uid)) return false;
        await query('lock-session', target.id);
        for (let i = 0; i < 10; i++) {
          if (await query('show-session', target.id, '-p', 'LockedHint', '--value') === 'yes') return true;
          await new Promise(resolve => setTimeout(resolve, 200));
        }
      } catch {
        if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 200));
      }
    }
    return false;
  };
  let state;
  try {
    do {
      if (!valid()) {
        try { await admin.answer(id, entry.chatId, 'deny'); } catch { /* The broker may already be running. */ }
      }
      state = (await call('admin_status', { id })).structuredContent;
    } while (['pending', 'running'].includes(state?.status));
  } catch {
    state = null;
  }
  if (state?.status === 'denied') entry.unlockDenied = true;
  if (state?.status === 'expired') entry.unlockExpired = true;
  if (['denied', 'expired'].includes(state?.status)) return null;
  const success = state?.status === 'done' && state.result?.code === 0;
  try {
    for (let i = 0; i < 15; i++) {
      const locked = await query('show-session', target.id, '-p', 'LockedHint', '--value');
      if (locked === 'no') {
        if (success && valid()) return relock;
        break;
      }
      if (!success && state?.status === 'done' && locked === 'yes') return null;
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  } catch { /* Never grant control without a verified unlock. */ }
  entry.relockConfirmed = await relock();
  return null;
}
