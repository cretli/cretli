import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { fail } from './vault.js';

/**
 * The step of a failed Gradle run, read from Gradle's own "Execution failed for task" line. Only this
 * fixed label leaves the process, never the task name or any other output.
 * @param {string} stderr
 */
export function gradleStage(stderr) {
  const task = /Execution failed for task '(?::[\w-]+)*:([\w-]+)'/.exec(stderr)?.[1];
  if (!task) return 'build';
  if (/^lint/i.test(task)) return 'lint';
  return /^test\w*UnitTest$/.test(task) ? 'tests' : 'bundle';
}

/** Outputs are never forwarded to chat, logs or the API; subprocess errors are deliberately opaque. */
export function runTool(command, args, { cwd = undefined, env = {}, timeout = 900000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env: { ...process.env, ...env, LC_ALL: 'C' }, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '', size = 0, errors = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
    child.stdout.on('data', (bytes) => { size += bytes.length; if (size < 2 * 1024 * 1024) output += bytes.toString(); });
    // Only the tail is kept, in memory, to name the failed Gradle step.
    child.stderr.on('data', (bytes) => { errors = (errors + bytes.toString()).slice(-64 * 1024); });
    child.on('error', () => { clearTimeout(timer); reject(fail('release-tool-unavailable', 503)); });
    child.on('close', (code) => { clearTimeout(timer); if (code === 0) resolve(output); else reject(Object.assign(fail('release-check-failed', 422), { stage: gradleStage(errors) })); });
  });
}
export function validateVersion({ packageName, versionCode, versionName }) {
  if (typeof packageName !== 'string' || !/^[a-zA-Z]\w*(?:\.[a-zA-Z]\w*){2,}$/.test(packageName) || packageName.endsWith('.dev')) throw fail('invalid-production-package');
  if (!Number.isSafeInteger(versionCode) || versionCode < 1 || versionCode > 2100000000 || typeof versionName !== 'string' || !/^[\w.+-]{1,100}$/.test(versionName)) throw fail('explicit-version-required');
}
export async function buildRelease(workspace, config, signing, { runner = runTool, bundletool = process.env.CRETLI_PLAY_BUNDLETOOL, verifyBeforeSpawn = undefined } = {}) {
  validateVersion(config);
  if (!signing?.keystore || !signing?.alias || !signing?.storePassword || !signing?.keyPassword) throw fail('needs-signing-configuration');
  if (!bundletool || !path.isAbsolute(bundletool)) throw fail('needs-bundletool-configuration');
  if (!path.isAbsolute(workspace)) throw fail('workspace-folder-required');
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'cretli-play-build-')); await fs.chmod(temp, 0o700);
  const keyFile = path.join(temp, 'upload.keystore'), artifact = path.join(temp, 'release.aab');
  // Which step a failed check belongs to; a failed Gradle run names its own.
  let stage = 'signing-key';
  try {
    await fs.writeFile(keyFile, Buffer.from(signing.keystore, 'base64'), { mode: 0o600, flag: 'wx' });
    const env = { CRETLI_STORE_PASSWORD: signing.storePassword, CRETLI_KEY_PASSWORD: signing.keyPassword };
    const cert = await runner('keytool', ['-exportcert', '-rfc', '-keystore', keyFile, '-alias', signing.alias, '-storepass:env', 'CRETLI_STORE_PASSWORD'], { env });
    const x509 = new X509Certificate(cert);
    if (/CN=Android Debug/i.test(x509.subject) || signing.alias.toLowerCase() === 'androiddebugkey') throw fail('debug-signing-key-rejected');
    const fingerprint = x509.fingerprint256;
    if (config.uploadCertificate && fingerprint.replaceAll(':', '').toLowerCase() !== config.uploadCertificate.replaceAll(':', '').toLowerCase()) throw fail('upload-certificate-mismatch');
    // Last check before the wrapper runs; `runner` spawns synchronously, so nothing can interleave in this process.
    verifyBeforeSpawn?.();
    stage = '';
    await runner(path.join(workspace, 'gradlew'), ['--no-daemon', ':app:testReleaseUnitTest', ':app:lintRelease', ':app:bundleRelease', `-PcretliVersionCode=${config.versionCode}`, `-PcretliVersionName=${config.versionName}`], { cwd: workspace });
    stage = 'manifest';
    await fs.copyFile(path.join(workspace, 'app/build/outputs/bundle/release/app-release.aab'), artifact, fs.constants.COPYFILE_EXCL);
    await fs.chmod(artifact, 0o600);
    for (const [xpath, expected] of [['/manifest/@package', config.packageName], ['/manifest/@android:versionCode', String(config.versionCode)], ['/manifest/@android:versionName', config.versionName]]) {
      const value = await runner('java', ['-jar', bundletool, 'dump', 'manifest', '--bundle=' + artifact, '--xpath=' + xpath]);
      if (value.trim() !== expected) throw fail('bundle-manifest-mismatch');
    }
    stage = 'signature';
    await runner('jarsigner', ['-keystore', keyFile, '-storepass:env', 'CRETLI_STORE_PASSWORD', '-keypass:env', 'CRETLI_KEY_PASSWORD', artifact, signing.alias], { env });
    const verified = await runner('jarsigner', ['-verify', artifact]);
    if (!verified.includes('jar verified.')) throw fail('bundle-signature-invalid');
    if ((await fs.stat(artifact)).size > 256 * 1024 * 1024) throw fail('bundle-too-large');
    return { bytes: await fs.readFile(artifact), fingerprint };
  } catch (error) {
    if (stage && error?.code === 'release-check-failed') error.stage = stage;
    throw error;
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
}
