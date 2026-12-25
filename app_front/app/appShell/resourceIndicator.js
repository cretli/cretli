import { t } from '../../i18n/index.js';
import { crAlert } from '../../lib/crDialogs.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import { placeHeaderActions } from './headerCompactActions.js';
import { gaugeAngle, gaugeColor, gaugeReading } from './resourceGauge.js';

export function initResourceIndicator() {
  const button = document.getElementById('header-resources-btn');
  if (!button || button.dataset.bound || document.body.classList.contains('embed-mode')) return;
  button.dataset.bound = '1';
  let busy = false;

  async function load(details = false) {
    const res = await cretliApiFetch('/api/diagnostics/resources' + (details ? '?details=1' : ''));
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    show(data);
    return data;
  }

  function show(data) {
    const state = t(['resources.ok', 'resources.limited', 'resources.wait', 'resources.critical'][data.level]);
    const { value, memory, cpu } = gaugeReading(data);
    const percent = share => share == null ? '—' : `${Math.round(share * 100)}%`;
    const label = `${state} · RAM ${percent(memory)} · CPU ${percent(cpu)}`;
    button.hidden = false;
    button.style.color = gaugeColor(value);
    button.style.setProperty('--gauge-value', String(value));
    button.style.setProperty('--gauge-angle', `${gaugeAngle(value)}deg`);
    button.title = label;
    button.setAttribute('aria-label', label);
    button.dataset.level = String(data.level);
    placeHeaderActions();
  }

  async function refresh() {
    if (document.hidden || busy) return;
    busy = true;
    try {
      await load();
    } catch {
      button.hidden = true;
    } finally { busy = false; }
  }

  async function openDetails() {
    try {
      const [data, { openResourceDialog }] = await Promise.all([load(true), import('./resourceDialog.js')]);
      openResourceDialog(data, () => load(true));
    } catch {
      void crAlert(t('resources.unavailable'));
    }
  }

  button.addEventListener('click', () => void openDetails());
  document.addEventListener('visibilitychange', () => void refresh());
  setInterval(() => void refresh(), 15000);
  void refresh();
}
