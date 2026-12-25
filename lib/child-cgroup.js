/**
 * Memory and CPU isolation between the server and the work it starts (Linux, cgroup v2).
 *
 * Active only when the systemd unit delegates its cgroup and starts Cretli in the `main`
 * subgroup (`Delegate=yes`, `DelegateSubgroup=main`). Agents, shells and builds then move to
 * `work/<n>`: one runaway command hits the limit of its own group instead of
 * evicting the server from memory. Everywhere else every function is a no-op.
 * See docs/host-pressure.md.
 */
import fsDefault from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CGROUP_ROOT = '/sys/fs/cgroup';
const MAIN_GROUP = 'main';
const WORK_GROUP = 'work';
/** Shares of host memory: the server's protection, one agent's cap, all agents together. */
const MAIN_LOW = 0.1;
const AGENT_MAX = 0.25;
const WORK_HIGH = 0.65;
const WORK_MAX = 0.75;
/** The kernel default is 100, which the agents keep. */
const MAIN_CPU_WEIGHT = 1000;

/**
 * @param {string} text content of a /proc/<pid>/cgroup file
 * @returns {string} cgroup v2 path, or ''
 */
function parseCgroupPath(text) {
  return /^0::(\/.*)$/m.exec(text)?.[1] || '';
}

/**
 * @param {{ fs?: typeof fsDefault, totalBytes?: number, env?: NodeJS.ProcessEnv, platform?: string }} [options]
 */
export function createChildCgroups({
  fs = fsDefault, totalBytes = os.totalmem(), env = process.env, platform = process.platform,
} = {}) {
  let mainPath = '';
  let workDir = '';
  let sequence = 0;

  const readGroup = (pid) => {
    try { return parseCgroupPath(fs.readFileSync(`/proc/${pid}/cgroup`, 'utf8')); } catch { return ''; }
  };
  const share = (part) => String(Math.floor(totalBytes * part));
  const agentLimit = () => {
    const mb = Number(env.CRETLI_AGENT_MEMORY_MAX_MB);
    return mb > 0 ? String(Math.floor(mb * 1024 * 1024)) : share(AGENT_MAX);
  };

  /** Directories of finished agents; a group that still has processes refuses rmdir. */
  function removeEmptyGroups() {
    for (const name of fs.readdirSync(workDir)) {
      if (!/^\d+-\d+$/.test(name)) continue;
      try { fs.rmdirSync(path.join(workDir, name)); } catch { /* still in use */ }
    }
  }

  return {
    /** @returns {boolean} true when isolation is active */
    setup() {
      if (platform !== 'linux' || env.CRETLI_AGENT_MEMORY_MAX_MB === '0') return false;
      const own = readGroup('self');
      if (!own.endsWith(`.service/${MAIN_GROUP}`)) return false;
      const serviceDir = path.join(CGROUP_ROOT, path.dirname(own));
      const work = path.join(serviceDir, WORK_GROUP);
      try {
        fs.writeFileSync(path.join(serviceDir, 'cgroup.subtree_control'), '+memory +cpu');
        fs.mkdirSync(work, { recursive: true });
        fs.writeFileSync(path.join(work, 'cgroup.subtree_control'), '+memory');
        fs.writeFileSync(path.join(work, 'memory.high'), share(WORK_HIGH));
        fs.writeFileSync(path.join(work, 'memory.max'), share(WORK_MAX));
        fs.writeFileSync(path.join(serviceDir, MAIN_GROUP, 'memory.low'), share(MAIN_LOW));
        fs.writeFileSync(path.join(serviceDir, MAIN_GROUP, 'cpu.weight'), String(MAIN_CPU_WEIGHT));
      } catch (error) {
        console.warn(`[child-cgroup] isolation unavailable: ${/** @type {Error} */ (error).message}`);
        return false;
      }
      mainPath = own;
      workDir = work;
      return true;
    },

    /**
     * Move a new child out of the server's group. Its later descendants inherit the group.
     * A process that already left (a descendant of a moved agent) stays where it is.
     *
     * @param {number | undefined} pid
     * @returns {boolean}
     */
    confine(pid) {
      if (!workDir || !pid || pid === process.pid || readGroup(pid) !== mainPath) return false;
      try {
        removeEmptyGroups();
        const group = path.join(workDir, `${process.pid}-${++sequence}`);
        fs.mkdirSync(group);
        fs.writeFileSync(path.join(group, 'memory.max'), agentLimit());
        fs.writeFileSync(path.join(group, 'cgroup.procs'), String(pid));
        return true;
      } catch {
        // The child may have exited already; isolation must never break a spawn.
        return false;
      }
    },
  };
}

const groups = createChildCgroups();
export const setupChildCgroups = () => groups.setup();
/** @param {number | undefined} pid */
export const confineChildProcess = (pid) => groups.confine(pid);
