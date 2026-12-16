// Unpacked extensions cannot replace their own files. Only release metadata is
// fetched; the user downloads the ZIP and reloads the existing installation,
// unless the Cretli server mirrors releases into the install folder
// (`localInstall` in the feed): then the extension reloads itself once per version.
export const UPDATE_ALARM = 'cretli-extension-updates';
export const UPDATE_PERIOD_MINUTES = 60;
const FEED_PATH = '/extensions/cretli-chrome-update.json';

function versionParts(version) {
  if (typeof version !== 'string' || !/^\d+(?:\.\d+){0,3}$/.test(version)) throw new Error('Invalid release version.');
  const parts = version.split('.').map(Number);
  if (parts.some((part) => part > 65535)) throw new Error('Invalid release version.');
  return [...parts, ...Array(4 - parts.length).fill(0)];
}

export function newerVersion(candidate, current) {
  const a = versionParts(candidate);
  const b = versionParts(current);
  for (let i = 0; i < 4; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

export function releaseOrigin(serverUrl) {
  const url = new URL(serverUrl);
  if (url.username || url.password) throw new Error('Invalid Cretli server URL.');
  if (url.protocol === 'wss:') url.protocol = 'https:';
  else if (url.protocol === 'ws:' && ['localhost', '127.0.0.1'].includes(url.hostname)) url.protocol = 'http:';
  else throw new Error('Use a secure Cretli server URL.');
  return url.origin;
}

export function updatePermission(serverUrl) {
  return `${releaseOrigin(serverUrl)}/*`;
}

export async function checkRelease(serverUrl, currentVersion, fetchImpl = fetch) {
  const origin = releaseOrigin(serverUrl);
  const response = await fetchImpl(origin + FEED_PATH, {
    cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error(`Update server returned HTTP ${response.status}.`);
  const body = await response.text();
  if (body.length > 8192) throw new Error('Invalid update metadata.');
  const release = JSON.parse(body);
  versionParts(release.version);
  if (release.downloadPath !== `/extensions/cretli-chrome-${release.version}.zip`
      || typeof release.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(release.sha256)) {
    throw new Error('Invalid update metadata.');
  }
  return {
    available: newerVersion(release.version, currentVersion),
    currentVersion, latestVersion: release.version,
    downloadUrl: origin + release.downloadPath, sha256: release.sha256,
    localInstall: release.localInstall === release.version,
    checkedAt: Date.now(), error: '',
  };
}

export async function checkExtensionUpdate(chromeApi, serverUrl, fetchImpl = fetch) {
  const currentVersion = chromeApi.runtime.getManifest().version;
  let update;
  try {
    const granted = await chromeApi.permissions.contains({ origins: [updatePermission(serverUrl)] });
    if (!granted) throw new Error('Click Check for updates to allow access to your Cretli server.');
    update = await checkRelease(serverUrl, currentVersion, fetchImpl);
  } catch (error) {
    const { extensionUpdate } = await chromeApi.storage.local.get('extensionUpdate');
    // Keep a known available release through a transient network failure, but
    // never carry a download link from a previously paired server.
    const origin = releaseOrigin(serverUrl);
    const previous = extensionUpdate?.downloadUrl?.startsWith(origin + '/extensions/') ? extensionUpdate : {};
    update = { ...previous, available: !!previous.latestVersion && newerVersion(previous.latestVersion, currentVersion),
      currentVersion, error: String(error.message || 'Update check failed.').slice(0, 200) };
  }
  await chromeApi.storage.local.set({ extensionUpdate: update });
  await chromeApi.action.setBadgeText({ text: update.available ? 'NEW' : '' });
  await chromeApi.action.setTitle({ title: update.available ? `Cretli: update ${update.latestVersion} available` : 'Cretli' });
  return update;
}

/**
 * True when the server already copied this release into the install folder, nothing is
 * running and this version was not tried yet (a folder Chrome does not load cannot loop).
 * @param {{ available?: boolean, localInstall?: boolean, latestVersion?: string } | null | undefined} update
 * @param {{ running: number, lastReloadFor?: string }} state
 */
export function shouldSelfReload(update, { running, lastReloadFor = '' }) {
  return !!update?.available && update.localInstall === true && running === 0
    && typeof update.latestVersion === 'string' && update.latestVersion !== lastReloadFor;
}
