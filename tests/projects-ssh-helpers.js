/**
 * Shared fakes for the SSH key tests: synthetic public keys, a scripted runner
 * that never touches the network, and a temporary HOME/data/tmp layout.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fingerprintOfBlob } from '../lib/projects/ssh-keys.js';

/**
 * A syntactically valid ssh-ed25519 public key built from a seed.
 * @param {number} seed
 * @param {string} [comment]
 */
export function fakeKey(seed, comment = `key-${seed}`) {
  const type = Buffer.from('ssh-ed25519');
  const raw = Buffer.alloc(32);
  for (let i = 0; i < 32; i += 1) raw[i] = (seed * 31 + i * 7) & 0xff;
  const len = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  const blob = Buffer.concat([len(type.length), type, len(raw.length), raw]).toString('base64');
  const publicKey = `ssh-ed25519 ${blob}`;
  return { blob, publicKey, comment, line: `${publicKey} ${comment}`, fingerprint: fingerprintOfBlob(blob) };
}

/** Temporary HOME (with ~/.ssh 0o700), data dir and tmp root. */
export function layout() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-ssh-test-'));
  const homeDir = path.join(root, 'home');
  const sshDir = path.join(homeDir, '.ssh');
  const dataDir = path.join(root, 'data');
  const tmpRoot = path.join(root, 'tmp');
  for (const dir of [sshDir, dataDir, tmpRoot]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return { root, homeDir, sshDir, dataDir, tmpRoot, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

/**
 * `ssh-keygen -l` output for every key line of a file.
 * @param {string} file
 */
export function keygenListing(file) {
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => {
    const parts = line.trim().split(/\s+/);
    const keyIndex = parts[0].startsWith('ssh-') ? 0 : 1;
    const comment = parts.slice(keyIndex + 2).join(' ') || (keyIndex === 1 ? parts[0] : 'no comment');
    return `256 ${fingerprintOfBlob(parts[keyIndex + 1])} ${comment} (ED25519)`;
  }).join('\n');
}

/**
 * Scripted runner. `script(command, args, call)` returns a partial result;
 * every call records argv and, for `ssh -F <file>`, the config content, its
 * mode and its directory at call time.
 * @param {(command: string, args: string[], call: any) => any} [script]
 */
export function fakeRunner(script = () => ({})) {
  /** @type {any[]} */
  const calls = [];
  /** @type {import('../lib/projects/ssh-keys.js').SshRunner} */
  const runner = async (command, args) => {
    const call = { command, args: [...args] };
    if (command === 'ssh' && args[0] === '-F') {
      call.configPath = args[1];
      call.config = fs.readFileSync(args[1], 'utf8');
      call.configMode = fs.statSync(args[1]).mode & 0o777;
      call.dir = path.dirname(args[1]);
      call.dirMode = fs.statSync(call.dir).mode & 0o777;
    }
    calls.push(call);
    const out = await script(command, args, call);
    if (out instanceof Error) throw out;
    return { code: 0, stdout: '', stderr: '', ...(out || {}) };
  };
  return { runner, calls, networkCalls: () => calls.filter((c) => c.command === 'ssh-keyscan' || (c.command === 'ssh' && c.args[0] === '-F')) };
}

/**
 * Minimal project store stub: the match service only lists hosts and records
 * results, so tests can also feed values the real validator would refuse.
 * @param {any[]} hosts
 */
export function stubProjectStore(hosts) {
  const recorded = { matches: [], hostKeys: [] };
  return {
    recorded,
    list: () => [{ id: 'p', environments: [{ id: 'e', hosts }] }],
    recordKeyMatch: (hostId, fingerprint, at) => { recorded.matches.push({ hostId, fingerprint, at }); },
    addHostKeyFingerprint: (hostId, fingerprint) => { recorded.hostKeys.push({ hostId, fingerprint }); },
  };
}
