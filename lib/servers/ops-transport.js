import path from 'node:path';
import { ProjectStoreError } from '../projects/validate.js';
import { renderTmpSshConfig, withPrivateTmpDir, writePrivateFile } from '../projects/ssh-tmp-config.js';
import { createSshKeyInventory } from '../projects/ssh-keys.js';
import { getSharedAuditRateLimiter } from '../projects/ssh-match.js';
import { opsProcess, OPS_TIMEOUT_MS, requireModernSsh } from './ops-runner.js';
import { serverIdentity } from './installer.js';

export function createOpsTransport({ projectStore, opsKey, auditKey, dataDir, homeDir = undefined, tmpRoot = undefined, runner = opsProcess, checkVersion = requireModernSsh, limiter = getSharedAuditRateLimiter() }) {
  const inventory = createSshKeyInventory({ dataDir, homeDir });
  return async function execute(op, passphrase) {
    await checkVersion(); await opsKey.assertEncrypted();
    const hosts = projectStore.list().flatMap((p) => p.environments.flatMap((e) => e.hosts));
    const host = hosts.find((h) => h.id === op.hostId);
    const jump = host?.jumpHostId ? hosts.find((h) => h.id === host.jumpHostId) : null;
    if (!host || (host.jumpHostId && (!jump || jump.jumpHostId))) throw new ProjectStoreError('forbidden', 403);
    for (const h of [host, jump].filter(Boolean)) {
      if (!inventory.hasConfirmedHostKey(h.hostname, h.port)) throw new ProjectStoreError('host-key-unknown', 409);
    }
    if (jump) {
      const slot = limiter.take([{ endpoint: serverIdentity(jump), hop: 'bastion' }], { caller: 'schedule' });
      if (!slot.ok) throw new ProjectStoreError('rate-limited', 429);
    }
    return withPrivateTmpDir(async (dir) => {
      const knownHostsFile = inventory.paths.cretliKnownHosts;
      const hop = (h, identityFile, user) => ({ alias: h.alias, hostname: h.hostname, port: h.port, identityFile, knownHostsFile, user });
      const configText = renderTmpSshConfig({ target: hop(host, opsKey.identityFile(), 'cretli-ops'), bastion: jump ? hop(jump, auditKey.identityFile(), 'cretli-audit') : null });
      // Change only the target block; the bastion remains in BatchMode.
      const index = configText.lastIndexOf(`Host ${host.alias}\n`);
      const config = writePrivateFile(path.join(dir, 'config'), configText.slice(0, index)
        + configText.slice(index).replace('  BatchMode yes', '  BatchMode no\n  NumberOfPasswordPrompts 1\n  IdentityAgent none'));
      const res = await runner('ssh', ['-F', config, '--', host.alias, op.verb, op.id, op.instanceId, ...(op.arg ? [op.arg] : [])],
        { input: `${passphrase}\n`, timeoutMs: OPS_TIMEOUT_MS, authTimeoutMs: 30_000 });
      if (res.hostKeyError) throw new ProjectStoreError('host-key-unknown', 409);
      if (res.code !== 0) {
        if (res.timedOut) return { state: 'unknown', reason: 'connection-timeout' };
        if (!res.stdout && res.askpassRead) throw new ProjectStoreError('ops-key-passphrase', 400);
        if (!res.stdout) return { state: 'unknown', reason: 'connection-lost' };
      }
      try {
        const result = JSON.parse(res.stdout);
        if (result.error === 'busy' || result.state === 'busy') return { state: 'rejected', reason: 'busy', result };
        return { state: ['done', 'failed', 'timeout', 'running'].includes(result.state) ? result.state : 'unknown', result };
      } catch { return { state: 'unknown', reason: 'invalid-response' }; }
    }, { tmpRoot });
  };
}
