/**
 * PortExposureBackend implementations.
 *
 * Interface (all async):
 *   probe()                        -> { kind, canExecute, notes[] }
 *   list()                         -> rules observed for ports (never trusted for close)
 *   expose(port, opts)             -> { state: 'active'|'pending_manual', commands, alternatives?, targetIp? }
 *   close(port, opts)              -> { state: 'closed'|'pending_manual', commands }
 *   reconcile(entries, ctx)        -> { updates: [{ port, patch }] }  (ledger entries only)
 *
 * An `executor` performs the real change (the stage-4 Windows helper, or a fake
 * in tests). Without one every WSL backend behaves like `manual`: it returns the
 * ready commands and `pending_manual`.
 *
 * Executor contract:
 *   executor.run({ op, port, connectAddress? }) -> Promise<{ ok: boolean, error?: string, targetIp?: string }>
 *     `targetIp`: the portproxy target the executor really used, when it chose one itself.
 *     ops: 'portproxy-add' | 'portproxy-delete' | 'firewall-add' | 'firewall-delete'
 *   executor.listRules?() -> Promise<{ portproxy: [{ listenAddress, listenPort, connectAddress, connectPort }], firewall: number[] }>
 *   executor.detectFirewall?() -> Promise<'ufw'|'firewalld'|null>   (linux only)
 *   executor.available?() -> Promise<boolean>   (linux only: the root helper can be called)
 */

import {
  natExposeCommands, natCloseCommands, mirroredExposeCommands, mirroredCloseCommands,
  MIRRORED_BROADER_ALTERNATIVE, linuxExposeCommands, linuxCloseCommands,
} from './commands.js';

const failure = (error) => ({ ok: false, error: String(error?.message || error) });

/**
 * Runs the ops in order; stops at the first failure. With `expectTarget`, a portproxy target the
 * executor reports (the Windows helper chooses it itself) must equal that address, otherwise the
 * rule would forward to a stale WSL address while the entry claims to be active.
 */
async function runOps(executor, ops, { expectTarget = null } = {}) {
  for (const op of ops) {
    let result;
    try { result = await executor.run(op); } catch (error) { result = failure(error); }
    if (!result?.ok) return { ok: false, error: result?.error || 'executor-failed', op: op.op };
    if (expectTarget && result.targetIp && result.targetIp !== expectTarget) return { ok: false, error: 'wsl-ip-mismatch', op: op.op };
  }
  return { ok: true };
}

/** `manual`: only commands; confirmed later by diagnostics. */
export function createManualBackend({ wslIp = null } = {}) {
  return {
    kind: 'manual',
    async probe() { return { kind: 'manual', canExecute: false, notes: ['Commands are shown for you to run.'] }; },
    async list() { return []; },
    async expose(port) {
      // Without a known target the NAT form is the most common manual command; the
      // address placeholder is explicit so the operator notices it.
      return { state: 'pending_manual', commands: natExposeCommands(port, wslIp || '<wsl-ip>'), targetIp: wslIp };
    },
    async close(port) { return { state: 'pending_manual', commands: natCloseCommands(port) }; },
    /** Diagnostics confirm a manual NAT rule: a 0.0.0.0 portproxy for the port that targets a current WSL address. */
    async reconcile(entries, ctx) {
      const observed = ctx.report?.portproxy || [];
      const addresses = ctx.report?.wslAddresses || [];
      const updates = [];
      for (const entry of entries) {
        const rule = observed.find((r) => r.listenPort === entry.port && r.listenAddress === '0.0.0.0'
          && (!addresses.length || addresses.includes(r.connectAddress)));
        if (rule && entry.state === 'pending_manual') updates.push({ port: entry.port, patch: { state: 'active', targetIp: rule.connectAddress } });
        else if (!rule && entry.state === 'active') updates.push({ port: entry.port, patch: { state: 'drift' } });
      }
      return { updates };
    },
  };
}

/** `wsl-nat`: portproxy 0.0.0.0:P -> <WSL IP>:P plus a scoped firewall rule. */
export function createWslNatBackend({ executor = null, getWslIp }) {
  return {
    kind: 'wsl-nat',
    async probe() { return { kind: 'wsl-nat', canExecute: Boolean(executor), notes: executor ? [] : ['Windows helper unavailable; behaves like manual.'] }; },
    async list() {
      if (!executor?.listRules) return [];
      const rules = await executor.listRules();
      return rules.portproxy.filter((r) => r.listenAddress === '0.0.0.0');
    },
    async expose(port) {
      const wslIp = getWslIp();
      if (!wslIp) return { state: 'pending_manual', commands: natExposeCommands(port, '<wsl-ip>'), targetIp: null, error: 'wsl-ip-unknown' };
      const commands = natExposeCommands(port, wslIp);
      if (!executor) return { state: 'pending_manual', commands, targetIp: wslIp };
      const done = await runOps(executor, [
        { op: 'portproxy-add', port, connectAddress: wslIp },
        { op: 'firewall-add', port },
      ], { expectTarget: wslIp });
      if (!done.ok) return { state: 'pending_manual', commands, targetIp: wslIp, error: done.error };
      return { state: 'active', commands, targetIp: wslIp };
    },
    async close(port) {
      const commands = natCloseCommands(port);
      if (!executor) return { state: 'pending_manual', commands };
      const done = await runOps(executor, [{ op: 'portproxy-delete', port }, { op: 'firewall-delete', port }]);
      return done.ok ? { state: 'closed', commands } : { state: 'pending_manual', commands, error: done.error };
    },
    /**
     * Rewrites only the rules whose ledger entry exists. Compares the entry's
     * target with the current WSL IP and the observed portproxy list.
     */
    async reconcile(entries, ctx) {
      const wslIp = getWslIp();
      const observed = ctx.report?.portproxy || [];
      const updates = [];
      for (const entry of entries) {
        if (entry.state === 'closed') continue;
        const rule = observed.find((r) => r.listenPort === entry.port && r.listenAddress === '0.0.0.0');
        if (!wslIp) continue;
        if (rule && rule.connectAddress === wslIp) {
          if (entry.state !== 'active' || entry.targetIp !== wslIp) updates.push({ port: entry.port, patch: { state: 'active', targetIp: wslIp, commands: undefined } });
          continue;
        }
        if (entry.state === 'pending_manual' && !rule) continue; // Still waiting for the operator.
        // Rule missing or pointing at a stale address: recreate it, or report drift.
        const commands = natExposeCommands(entry.port, wslIp);
        if (!executor) {
          updates.push({ port: entry.port, patch: { state: rule ? 'pending_manual' : 'drift', targetIp: wslIp, commands } });
          continue;
        }
        const done = await runOps(executor, [
          { op: 'portproxy-delete', port: entry.port },
          { op: 'portproxy-add', port: entry.port, connectAddress: wslIp },
          { op: 'firewall-add', port: entry.port },
        ], { expectTarget: wslIp });
        updates.push({ port: entry.port, patch: done.ok
          // The helper itself rewrote the rule, so an earlier helper error is history.
          ? { state: 'active', targetIp: wslIp, lastError: undefined }
          : { state: 'drift', targetIp: wslIp, commands, lastError: done.error } });
      }
      return { updates };
    },
  };
}

/** `wsl-mirrored`: only a Hyper-V firewall rule is needed; no portproxy. */
export function createWslMirroredBackend({ executor = null } = {}) {
  return {
    kind: 'wsl-mirrored',
    async probe() { return { kind: 'wsl-mirrored', canExecute: Boolean(executor), notes: executor ? [] : ['Windows helper unavailable; behaves like manual.'] }; },
    async list() { return []; },
    async expose(port) {
      const commands = mirroredExposeCommands(port);
      const alternatives = [MIRRORED_BROADER_ALTERNATIVE];
      if (!executor) return { state: 'pending_manual', commands, alternatives };
      const done = await runOps(executor, [{ op: 'firewall-add', port }]);
      return done.ok ? { state: 'active', commands, alternatives } : { state: 'pending_manual', commands, alternatives, error: done.error };
    },
    async close(port) {
      const commands = mirroredCloseCommands(port);
      if (!executor) return { state: 'pending_manual', commands };
      const done = await runOps(executor, [{ op: 'firewall-delete', port }]);
      return done.ok ? { state: 'closed', commands } : { state: 'pending_manual', commands, error: done.error };
    },
    async reconcile(entries) {
      // The rule does not depend on the WSL IP, so an address change needs no rewrite.
      if (!executor?.listRules) return { updates: [] };
      const rules = await executor.listRules();
      const updates = [];
      for (const entry of entries) {
        if (entry.state === 'closed') continue;
        const present = rules.firewall.includes(entry.port);
        if (present && entry.state !== 'active') updates.push({ port: entry.port, patch: { state: 'active' } });
        if (!present && entry.state === 'active') {
          const done = await runOps(executor, [{ op: 'firewall-add', port: entry.port }]);
          updates.push({ port: entry.port, patch: done.ok ? {} : { state: 'drift', lastError: done.error } });
        }
      }
      return { updates };
    },
  };
}

/**
 * `linux`: nothing to do without an active firewall. With ufw and the root helper the rule is
 * applied and removed by Cretli; otherwise a command is suggested.
 */
export function createLinuxBackend({ executor = null } = {}) {
  const detect = async () => {
    try { return (await executor?.detectFirewall?.()) || null; } catch { return null; }
  };
  const helperReady = async () => {
    try { return Boolean(await executor?.available?.()); } catch { return false; }
  };
  return {
    kind: 'linux',
    async probe() {
      const firewall = await detect();
      const canExecute = firewall === 'ufw' && await helperReady();
      const notes = !firewall ? [] : [canExecute
        ? 'ufw is active; Cretli opens and closes the port itself.'
        : `${firewall} is active; a command is suggested.`];
      return { kind: 'linux', canExecute, firewall, notes };
    },
    async list() { return []; },
    async expose(port) {
      const firewall = await detect();
      if (!firewall) return { state: 'active', commands: [] };
      const commands = linuxExposeCommands(port, firewall);
      if (firewall !== 'ufw' || !await helperReady()) return { state: 'pending_manual', commands, firewall };
      const done = await runOps(executor, [{ op: 'firewall-add', port }]);
      return done.ok ? { state: 'active', commands: [], firewall } : { state: 'pending_manual', commands, firewall, error: done.error };
    },
    async close(port) {
      // With the helper the rule is removed even while ufw is off, so it cannot come back later.
      if (await helperReady()) {
        const done = await runOps(executor, [{ op: 'firewall-delete', port }]);
        return done.ok
          ? { state: 'closed', commands: [] }
          : { state: 'pending_manual', commands: linuxCloseCommands(port, 'ufw'), error: done.error };
      }
      const firewall = await detect();
      if (!firewall) return { state: 'closed', commands: [] };
      return { state: 'pending_manual', commands: linuxCloseCommands(port, firewall), firewall };
    },
    async reconcile(entries) {
      if (await detect() !== 'ufw' || !await helperReady()) return { updates: [] };
      const rules = await executor.listRules();
      const updates = [];
      for (const entry of entries) {
        // A close in progress must not be turned back into an open rule.
        if (entry.state !== 'active' && entry.state !== 'pending_manual') continue;
        const present = rules.firewall.includes(entry.port);
        if (present && entry.state === 'pending_manual') updates.push({ port: entry.port, patch: { state: 'active', commands: undefined } });
        if (!present && entry.state === 'active') {
          const done = await runOps(executor, [{ op: 'firewall-add', port: entry.port }]);
          if (!done.ok) updates.push({ port: entry.port, patch: { state: 'drift', lastError: done.error } });
        }
      }
      return { updates };
    },
  };
}

/**
 * Picks the backend kind from the stage-1 report; `override` wins when set.
 * @param {any} report
 * @param {string} [override]
 */
export function selectBackendKind(report, override = 'auto') {
  if (override && override !== 'auto') return override;
  if (report?.platform === 'wsl2') {
    if (report.networkingMode === 'nat') return 'wsl-nat';
    if (report.networkingMode === 'mirrored') return 'wsl-mirrored';
    return 'manual';
  }
  return report?.platform === 'linux' ? 'linux' : 'manual';
}

/**
 * @param {string} kind
 * @param {{ executor?: any, getWslIp?: () => string|null }} deps
 */
export function createBackend(kind, { executor = null, getWslIp = () => null } = {}) {
  if (kind === 'wsl-nat') return createWslNatBackend({ executor, getWslIp });
  if (kind === 'wsl-mirrored') return createWslMirroredBackend({ executor });
  if (kind === 'linux') return createLinuxBackend({ executor });
  return createManualBackend({ wslIp: getWslIp() });
}
