import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

function linuxProcesses() {
  const rows = new Map();
  for (const name of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${name}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
      if (fields[0] === 'Z') continue;
      rows.set(Number(name), { pid: Number(name), ppid: Number(fields[1]), startedAt: fields[19] });
    } catch { /* A process may exit during the scan. */ }
  }
  return rows;
}

function linuxStartTime(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
    return fields[0] === 'Z' ? '' : fields[19];
  } catch { return ''; }
}

function posixProcesses() {
  const rows = new Map();
  const output = execFileSync('ps', ['-axo', 'pid=,ppid=,lstart='], { encoding: 'utf8', timeout: 1000 });
  for (const line of output.split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (match) rows.set(Number(match[1]), { pid: Number(match[1]), ppid: Number(match[2]), startedAt: match[3] });
  }
  return rows;
}

function windowsStartTime(pid) {
  try {
    return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`],
    { encoding: 'utf8', timeout: 2000 }).trim();
  } catch { return ''; }
}

/** Track only descendants of one spawned server, including children that later detach. */
export function createSupervisorProcessTree({ platform = process.platform, list = platform === 'linux' ? linuxProcesses : posixProcesses,
  signal = process.kill } = {}) {
  const owned = new Map();
  const identityFor = platform === 'linux' && list === linuxProcesses
    ? linuxStartTime : (pid) => list().get(pid)?.startedAt;
  const sameIdentity = (pid, identity) => {
    try { return identityFor(pid) === identity; } catch { return false; }
  };
  let root = null;
  const refresh = () => {
    if (platform === 'win32') return;
    let rows;
    try { rows = list(); } catch { return; }
    for (const [pid, identity] of owned) {
      if (rows.get(pid)?.startedAt !== identity) owned.delete(pid);
    }
    if (root && rows.get(root.pid)?.startedAt === root.startedAt) owned.set(root.pid, root.startedAt);
    let changed = true;
    while (changed) {
      changed = false;
      for (const row of rows.values()) {
        if (owned.has(row.pid) || !owned.has(row.ppid)) continue;
        owned.set(row.pid, row.startedAt);
        changed = true;
      }
    }
  };
  const track = (child) => {
    owned.clear();
    root = null;
    if (!Number.isSafeInteger(child?.pid) || child.pid <= 0) return;
    if (platform === 'win32') {
      const startedAt = windowsStartTime(child.pid);
      if (startedAt) root = { pid: child.pid, startedAt };
      return;
    }
    try {
      const row = list().get(child.pid);
      if (row) { root = row; owned.set(row.pid, row.startedAt); refresh(); }
    } catch { /* A failed scan leaves escalation limited to the child handle. */ }
  };
  const kill = (child, reason = 'SIGKILL') => {
    if (platform === 'win32') {
      if (root?.pid === child?.pid && windowsStartTime(child.pid) === root.startedAt) {
        try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { timeout: 2000, stdio: 'ignore' }); } catch { /* Already gone. */ }
      }
      return;
    }
    refresh();
    let rows;
    try { rows = list(); } catch { rows = new Map(); }
    const descendants = [...owned.entries()].filter(([pid]) => pid !== child?.pid).reverse();
    for (const [pid, identity] of descendants) {
      if (rows.get(pid)?.startedAt !== identity || !sameIdentity(pid, identity)) continue;
      try { signal(pid, reason); } catch { /* Already gone or no longer signalable. */ }
    }
    if (root?.pid === child?.pid && rows.get(child.pid)?.startedAt === root.startedAt && sameIdentity(child.pid, root.startedAt)) {
      try { signal(child.pid, reason); } catch { /* The server may already have exited. */ }
    }
  };
  return { track, refresh, kill };
}
