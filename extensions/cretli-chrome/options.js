import { releaseOrigin, updatePermission } from './updates.js';
import { askWorker, isStatus, STATUS_EVENT } from './messaging.js';
const $ = (id) => document.getElementById(id);
const ask = askWorker;
const DEFAULT_URL = 'wss://127.0.0.1:3011/ws-chrome-ext';

function serverLink(serverUrl) {
  try { $('server-link').href = releaseOrigin(serverUrl); } catch { $('server-link').removeAttribute('href'); }
}

function show(status) {
  $('state').textContent = status.connectionError || (status.pairing ? 'Pairing… waiting for Cretli.'
    : status.paired ? `Paired${status.connected ? ' and connected' : ', not connected'}.` : 'Not paired.');
}

$('url').oninput = () => serverLink($('url').value.trim() || DEFAULT_URL);
$('pair').onclick = async () => {
  const serverUrl = $('url').value.trim() || DEFAULT_URL;
  let origin;
  try { origin = releaseOrigin(serverUrl); }
  catch { $('state').textContent = 'Use wss://, or ws:// for 127.0.0.1 / localhost only, without a username or password.'; return; }
  serverLink(serverUrl);
  const code = $('code').value.trim().toUpperCase();
  if (!/^[A-Z2-9]{8}$/.test(code)) { $('state').textContent = 'Enter the 8-character pairing code from Cretli.'; return; }
  const button = $('pair');
  button.disabled = true;
  try {
    $('state').textContent = 'Allow access to your Cretli server…';
    // Ask from this visible click before any await loses the user gesture.
    const granted = await chrome.permissions.request({ origins: [updatePermission(serverUrl)] });
    if (!granted) { $('state').textContent = 'Server access was denied. Click Pair and allow access to your Cretli server.'; return; }
    $('state').textContent = 'Checking the Cretli connection…';
    // A visible page can surface local-network consent; an HTTPS tab is needed
    // for inspecting/accepting a local certificate. Never bypass TLS validation.
    const response = await fetch(origin + '/api/health', {
      credentials: 'omit', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error(`Cretli returned HTTP ${response.status}. Check the server address.`);
    $('state').textContent = 'Pairing… waiting for Cretli.';
    show(await ask({ type: 'pair', code, serverUrl }));
  } catch (error) {
    $('state').textContent = error instanceof TypeError || error?.name === 'TimeoutError'
      ? 'Cannot reach Cretli. Click Open Cretli server below, check the HTTPS certificate and allow local network access. Then generate a new pairing code and try again.'
      : String(error.message || 'Pairing failed. Generate a new pairing code and try again.');
  } finally {
    button.disabled = false;
  }
};
chrome.runtime.onMessage.addListener((message) => { if (message.type === STATUS_EVENT && isStatus(message.status)) show(message.status);
  return false; });
try {
  const initial = await ask({ type: 'status' });
  $('url').value = initial.serverUrl || DEFAULT_URL;
  serverLink($('url').value);
  show(initial);
} catch {
  $('state').textContent = 'Extension worker unavailable. Reload Cretli at chrome://extensions and open Options again.';
}
