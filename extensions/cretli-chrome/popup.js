import { ALL_HTTPS_ORIGIN, normalizeSelfOrigin, originsFor } from './domains.js';
import { updatePermission } from './updates.js';
import { askWorker, isStatus, STATUS_EVENT, WORKER_UNAVAILABLE } from './messaging.js';
// Resolve the tab in this popup's window before waiting for worker status.
chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => {
  if (Number.isInteger(tab?.id)) {
    return chrome.runtime.sendMessage({ type: 'cretli-worker-command', command: 'capture-gesture', tabId: tab.id });
  }
}).catch(() => {});
const $ = (id) => document.getElementById(id);
const ask = askWorker;
let currentStatus;

function setTone(element, tone) {
  if (!element?.dataset) return;
  if (tone) element.dataset.tone = tone;
  else delete element.dataset.tone;
}

function render(status) {
  if (!isStatus(status)) {
    const err = $('connection-error');
    err.textContent = WORKER_UNAVAILABLE;
    setTone(err, 'error');
    return;
  }
  currentStatus = status;
  for (const id of ['check-update', 'kill', 'resume', 'toggle-all-hosts', 'stop-agent', 'resume-agent', 'self-toggle']) $(id).disabled = false;
  const self = status.selfOrigin || '';
  $('self-state').textContent = self ? 'allowed' : 'off';
  setTone($('self-state'), self ? 'success' : '');
  $('self-toggle').textContent = self ? 'Turn off' : 'Allow navigation';
  $('self-origin').readOnly = !!self;
  if (self) $('self-origin').value = self;
  else if (status.suggestedOrigin && !$('self-origin').value) $('self-origin').value = status.suggestedOrigin;
  const errEl = $('connection-error');
  errEl.textContent = status.connectionError || (status.pairing ? 'Pairing…' : '');
  setTone(errEl, status.connectionError ? 'error' : status.pairing ? 'info' : '');
  $('version').textContent = status.version;
  const update = status.update;
  $('update-state').textContent = update?.error || (update?.available
    ? `Version ${update.latestVersion} is available.`
    : update?.checkedAt ? 'You have the latest version.' : 'Updates have not been checked yet.');
  $('update-details').hidden = !update?.available;
  if (update?.available) $('update-download').href = update.downloadUrl;

  const pairedEl = $('paired');
  pairedEl.textContent = status.paired ? 'yes' : 'no';
  setTone(pairedEl, status.paired ? 'success' : '');

  const connectedEl = $('connected');
  connectedEl.textContent = status.connected ? 'yes' : 'no';
  setTone(connectedEl, status.connected ? 'success' : status.paired ? 'warn' : '');

  const killedEl = $('killed');
  killedEl.textContent = status.killed ? 'ON' : 'off';
  setTone(killedEl, status.killed ? 'error' : '');

  $('kill').hidden = status.killed;
  $('resume').hidden = !status.killed;

  // User stop is separate from the kill switch: it keeps pairing and the connection.
  const stopped = status.stopped === true;
  const stoppedEl = $('agent-stopped');
  stoppedEl.textContent = stopped ? 'zatrzymany' : 'aktywny';
  setTone(stoppedEl, stopped ? 'warn' : '');
  // A failed write of the stop or resume is shown instead of the usual hint.
  const stopWarning = (typeof status.stopWarning === 'string' && status.stopWarning)
    || (typeof status.stateWarning === 'string' ? status.stateWarning : '');
  const hint = $('agent-stop-hint');
  hint.textContent = stopWarning || (stopped
    ? 'Agent jest zatrzymany: każde polecenie zwraca E_STOPPED_BY_USER. Parowanie i połączenie są zachowane.'
    : 'Zatrzymanie przerywa bieżące polecenie agenta (także Esc na karcie agenta). Połączenie zostaje.');
  setTone(hint, stopWarning ? 'warn' : '');
  $('stop-agent').hidden = stopped;
  $('resume-agent').hidden = !stopped;

  const cretliOnly = status.allHostsGranted === true;
  const modePill = $('approval-mode');
  modePill.textContent = cretliOnly ? 'Cretli only' : 'Per-domain';
  setTone(modePill, cretliOnly ? 'info' : '');
  $('approval-mode-hint').textContent = cretliOnly
    ? 'Chrome access is granted for all HTTPS sites. Only domains approved in Cretli can be accessed.'
    : 'Each new domain requires approval in both Cretli and Chrome.';
  $('toggle-all-hosts').textContent = cretliOnly
    ? 'Require Chrome approval per domain'
    : 'Approve in Cretli only (grant all HTTPS)';

  $('grant-debugger').textContent = status.advancedEnabled ? 'Wyłącz funkcje zaawansowane' : 'Włącz funkcje zaawansowane';
  $('debugger-permission').textContent = status.advancedEnabled ? 'Dostęp do funkcji zaawansowanych włączony.' : 'Funkcje zaawansowane wyłączone.';
  $('grant-network').disabled = status.webRequest === true;
  $('network-permission').textContent = status.webRequest === true ? 'Uprawnienie webRequest nadane.' : 'Uprawnienie webRequest nie jest nadane.';
  const list = $('domains');
  list.replaceChildren();
  const domains = [...status.allowed, ...status.pending.filter((d) => !status.allowed.includes(d))];
  if (!domains.length) {
    const empty = document.createElement('li');
    empty.className = 'cr-domain-empty';
    empty.textContent = 'No approved domains yet.';
    list.append(empty);
    return;
  }
  for (const domain of domains) {
    const li = document.createElement('li');
    li.className = 'cr-domain-item';
    const name = document.createElement('span');
    name.className = 'cr-domain-name';
    name.textContent = domain;
    li.append(name);
    if (status.allowed.includes(domain) && (status.granted || []).includes(domain)) {
      const badge = document.createElement('span');
      badge.className = 'cr-pill';
      badge.dataset.tone = 'success';
      badge.textContent = 'Access granted';
      li.append(badge);
    } else if (status.allowed.includes(domain)) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'cr-btn cr-btn--sm';
      button.textContent = 'Grant Chrome access';
      button.onclick = async () => {
        button.disabled = true;
        try { render(await ask({ type: 'grant', domain })); } finally { button.disabled = false; }
      };
      li.append(button);
    } else {
      const badge = document.createElement('span');
      badge.className = 'cr-pill';
      badge.dataset.tone = 'warn';
      badge.textContent = 'Pending';
      li.append(badge);
    }
    list.append(li);
  }
}

$('grant-debugger').onclick = async () => {
  try { render(await ask({ type: currentStatus?.advancedEnabled ? 'advanced-disable' : 'advanced-enable' })); }
  catch { $('debugger-permission').textContent = 'Nie udało się zmienić dostępu.'; }
};

$('grant-network').onclick = async () => {
  try {
    const granted = await chrome.permissions.request({ permissions: ['webRequest'] });
    $('network-permission').textContent = granted ? 'Uprawnienie do pomiaru sieci nadane.' : 'Nie nadano uprawnienia do pomiaru sieci.';
  } catch { $('network-permission').textContent = 'Nie udało się nadać uprawnienia do pomiaru sieci.'; }
};

$('toggle-all-hosts').onclick = async () => {
  const button = $('toggle-all-hosts');
  if (!currentStatus) return;
  const enabling = currentStatus.allHostsGranted !== true;
  button.disabled = true;
  try {
    // Request/remove directly from the popup click so Chrome keeps the user gesture.
    const ok = enabling
      ? await chrome.permissions.request({ origins: [ALL_HTTPS_ORIGIN] })
      : await chrome.permissions.remove({ origins: [ALL_HTTPS_ORIGIN] });
    render(await ask({ type: 'status' }));
    if (enabling && !ok) {
      $('approval-mode-hint').textContent = 'Chrome access was not granted. Domains still need per-domain approval.';
    }
  } catch (error) {
    $('approval-mode-hint').textContent = String(error.message || 'Could not change Chrome host access.');
  } finally {
    button.disabled = !currentStatus;
  }
};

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

for (const type of ['kill', 'resume', 'stop-agent', 'resume-agent']) {
  $(type).onclick = async () => {
    try { render(await ask({ type })); }
    catch (error) {
      const err = $('connection-error');
      err.textContent = String(error.message || WORKER_UNAVAILABLE);
      setTone(err, 'error');
    }
  };
}
$('self-toggle').onclick = async () => {
  const error = $('self-error');
  error.textContent = '';
  try {
    if (!currentStatus) throw new Error(WORKER_UNAVAILABLE);
    let origin = '';
    if (!currentStatus.selfOrigin) {
      origin = normalizeSelfOrigin($('self-origin').value || $('self-origin').placeholder);
      if (!origin) throw new Error('Enter the https address of Cretli.');
      // Request from the popup click, which Chrome accepts as the required user gesture.
      if (!(await chrome.permissions.request({ origins: originsFor(origin) }))) throw new Error('Chrome access to this address was not granted.');
    }
    render(await ask({ type: 'set-self-origin', origin }));
    if (!origin) $('self-origin').value = '';
  } catch (failure) {
    error.textContent = String(failure.message || WORKER_UNAVAILABLE);
  }
};
$('options').onclick = () => chrome.runtime.openOptionsPage();
chrome.runtime.onMessage.addListener((message) => {
  if (message.type === STATUS_EVENT && isStatus(message.status)) render(message.status);
  return false;
});
try { render(await ask({ type: 'status' })); }
catch (error) {
  const err = $('connection-error');
  err.textContent = String(error.message || WORKER_UNAVAILABLE);
  setTone(err, 'error');
}
