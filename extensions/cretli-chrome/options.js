import { releaseOrigin, updatePermission } from './updates.js';
import { askWorker, DEFAULT_URL, isStatus, STATUS_EVENT } from './messaging.js';
const $ = (id) => document.getElementById(id);
const ask = askWorker;

function setState(text, tone = '') {
  const el = $('state');
  el.textContent = text;
  if (el.dataset) {
    if (tone) el.dataset.tone = tone;
    else delete el.dataset.tone;
  }
}

function serverLink(serverUrl) {
  try { $('server-link').href = releaseOrigin(serverUrl); } catch { $('server-link').removeAttribute('href'); }
}

function show(status) {
  if (status.connectionError) {
    setState(status.connectionError, 'error');
  } else if (status.pairing) {
    setState('Pairing… waiting for Cretli.', 'info');
  } else if (status.paired) {
    setState(`Paired${status.connected ? ' and connected' : ', not connected'}.`, status.connected ? 'success' : 'warn');
  } else {
    setState('Not paired.', '');
  }
}

$('url').oninput = () => serverLink($('url').value.trim() || DEFAULT_URL);
$('pair').onclick = async () => {
  const serverUrl = $('url').value.trim() || DEFAULT_URL;
  let origin;
  try { origin = releaseOrigin(serverUrl); }
  catch { setState('Use wss://, or ws:// for 127.0.0.1 / localhost only, without a username or password.', 'error'); return; }
  serverLink(serverUrl);
  const code = $('code').value.trim().toUpperCase();
  if (!/^[A-Z2-9]{8}$/.test(code)) { setState('Enter the 8-character pairing code from Cretli.', 'error'); return; }
  const button = $('pair');
  button.disabled = true;
  try {
    setState('Allow access to your Cretli server…', 'info');
    // Ask from this visible click before any await loses the user gesture.
    const granted = await chrome.permissions.request({ origins: [updatePermission(serverUrl)] });
    if (!granted) { setState('Server access was denied. Click Pair and allow access to your Cretli server.', 'error'); return; }
    setState('Checking the Cretli connection…', 'info');
    // A visible page can surface local-network consent; an HTTPS tab is needed
    // for inspecting/accepting a local certificate. Never bypass TLS validation.
    const response = await fetch(origin + '/api/health', {
      credentials: 'omit', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error(`Cretli returned HTTP ${response.status}. Check the server address.`);
    setState('Pairing… waiting for Cretli.', 'info');
    show(await ask({ type: 'pair', code, serverUrl }));
  } catch (error) {
    const isPlainLocal = origin.startsWith('http:');
    setState(error instanceof TypeError || error?.name === 'TimeoutError'
      ? (isPlainLocal
        ? 'Cannot reach Cretli. Make sure Cretli is running locally and allow local network access if Chrome asks. Then generate a new pairing code and try again.'
        : 'Cannot reach Cretli. Click Open Cretli server below, check the HTTPS certificate and allow local network access. Then generate a new pairing code and try again.')
      : String(error.message || 'Pairing failed. Generate a new pairing code and try again.'), 'error');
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
  setState('Extension worker unavailable. Reload Cretli at chrome://extensions and open Options again.', 'error');
}
