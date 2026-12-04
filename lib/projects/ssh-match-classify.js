/**
 * Classify the outcome of an OpenSSH call from its exit code and stderr.
 *
 * The recognised messages are the ones OpenSSH prints at the default log level
 * (sshconnect.c, sshconnect2.c, channels.c); frozen copies live in
 * `tests/fixtures/ssh-stderr/`. With ProxyJump both the jump process and the
 * target process write to the same stderr, so the hop is derived from the host
 * name inside the message.
 */

/**
 * @param {string} name - host name as printed by ssh, maybe `[host]:port`
 */
function bareHost(name) {
  const m = /^\[([^\]]+)\]:\d+$/.exec(name);
  return (m ? m[1] : name).replace(/[.,;:]+$/, '');
}

/**
 * @param {string} name
 * @param {{ targetHostname: string, bastionHostname?: string }} hops
 * @param {'target' | 'bastion' | null} fallback
 */
function hopOf(name, hops, fallback) {
  const host = bareHost(name);
  if (hops.bastionHostname && host === hops.bastionHostname) return 'bastion';
  if (host === hops.targetHostname) return 'target';
  return fallback;
}

/**
 * @param {{ code: number | null, stderr: string, timedOut?: boolean }} run
 * @param {{ targetHostname: string, bastionHostname?: string }} hops
 * @returns {{ result: string, hop: 'target' | 'bastion' | null, detail?: string }}
 */
export function classifySshOutcome(run, hops) {
  const stderr = String(run.stderr || '').replace(/\r/g, '');
  const via = Boolean(hops.bastionHostname);
  if (run.code === 0 && !run.timedOut) return { result: 'matched', hop: null };

  let m = /host key for (\S+) has changed and you have requested strict checking/i.exec(stderr);
  if (m || /REMOTE HOST IDENTIFICATION HAS CHANGED/.test(stderr)) {
    return { result: 'host-key-changed', hop: m ? hopOf(m[1], hops, 'target') : (via ? null : 'target') };
  }
  m = /No \S+ host key is known for (\S+) and you have requested strict checking/.exec(stderr);
  if (m || /Host key verification failed/.test(stderr)) {
    return { result: 'host-key-unknown', hop: m ? hopOf(m[1], hops, 'target') : (via ? null : 'target') };
  }
  m = /(?:^|\n)(?:\S+@)?(\S+): Permission denied \(/.exec(stderr);
  if (m) return { result: 'denied', hop: hopOf(m[1], hops, 'target') };
  if (/channel \d+: open failed: connect failed: .*timed out/i.test(stderr)) return { result: 'timeout', hop: 'target' };
  m = /connect to host (\S+) port \d+: (?:Connection|Operation) timed out/.exec(stderr);
  if (m) return { result: 'timeout', hop: hopOf(m[1], hops, via ? 'bastion' : 'target') };
  if (run.timedOut || /Connection timed out during banner exchange/.test(stderr)) return { result: 'timeout', hop: via ? null : 'target' };
  m = /connect to host (\S+) port \d+: (.+)/.exec(stderr);
  if (m) return { result: 'error', hop: hopOf(m[1], hops, 'target'), detail: m[2].trim().slice(0, 200) };
  m = /channel \d+: open failed: (.+)/.exec(stderr);
  if (m) return { result: 'error', hop: 'target', detail: m[1].trim().slice(0, 200) };
  const last = stderr.trim().split('\n').pop() || '';
  return { result: 'error', hop: null, detail: last.slice(0, 200) };
}
