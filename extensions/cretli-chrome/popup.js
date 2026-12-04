import { updatePermission } from './updates.js';
import { askWorker, isStatus, STATUS_EVENT, WORKER_UNAVAILABLE } from './messaging.js';
const $ = (id) => document.getElementById(id);
const ask = askWorker;
let currentStatus;

function render(status) {
  if (!isStatus(status)) {
    $('connection-error').textContent = WORKER_UNAVAILABLE;
    return;
  }
  currentStatus = status;
  for (const id of ['check-update', 'kill', 'resume']) $(id).disabled = false;
  $('connection-error').textContent = status.connectionError || (status.pairing ? 'Pairing…' : '');
  $('version').textContent = status.version;
  const update = status.update;
  $('update-state').textContent = update?.error || (update?.available
    ? `Version ${update.latestVersion} is available.`
    : update?.checkedAt ? 'You have the latest version.' : 'Updates have not been checked yet.');
  $('update-details').hidden = !update?.available;
  if (update?.available) $('update-download').href = update.downloadUrl;
  $('paired').textContent = status.paired ? 'yes' : 'no';
  $('connected').textContent = status.connected ? 'yes' : 'no';
  $('killed').textContent = status.killed ? 'ON' : 'off';
  $('kill').hidden = status.killed;
  $('resume').hidden = !status.killed;
  const list = $('domains');
  list.replaceChildren();
  for (const domain of [...status.allowed, ...status.pending.filter((d) => !status.allowed.includes(d))]) {
    const li = document.createElement('li');
    li.textContent = domain;
    if (status.allowed.includes(domain)) {
      const button = document.createElement('button');
      button.textContent = 'Grant Chrome access';
      button.onclick = async () => { await ask({ type: 'grant', domain }); };
      li.append(' ', button);
    } else {
      li.append(' (waiting for approval in Cretli)');
    }
    list.append(li);
  }
}

$('check-update').onclick = async () => {
  const button = $('check-update');
  button.disabled = true;
  try {
    if (!currentStatus) throw new Error(WORKER_UNAVAILABLE);
    // Request from the popup click, never from the background alarm.
    const granted = await chrome.permissions.request({ origins: [updatePermission(currentStatus.serverUrl)] });
    if (!granted) { $('update-state').textContent = 'Server access is needed to check for updates.'; return; }
    $('update-state').textContent = 'Checking for updates…';
    await render(await ask({ type: 'check-update' }));
  } catch (error) {
    $('update-state').textContent = String(error.message || 'Update check failed.');
  } finally {
    button.disabled = !currentStatus;
  }
};

for (const type of ['kill', 'resume']) {
  $(type).onclick = async () => {
    try { render(await ask({ type })); }
    catch (error) { $('connection-error').textContent = String(error.message || WORKER_UNAVAILABLE); }
  };
}
$('options').onclick = () => chrome.runtime.openOptionsPage();
chrome.runtime.onMessage.addListener((message) => {
  if (message.type === STATUS_EVENT && isStatus(message.status)) render(message.status);
  return false;
});
try { render(await ask({ type: 'status' })); }
catch (error) { $('connection-error').textContent = String(error.message || WORKER_UNAVAILABLE); }
