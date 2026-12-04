const faultCodes = new Set(['usb-board-brownout', 'usb-board-crashed', 'usb-board-watchdog', 'usb-board-restarted']);
const commands = new Set(['info', 'configure']);
const version = (value) => /^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]{1,40})?$/.test(value || '') ? value : null;
const count = (value) => Number.isInteger(value) && value >= 0 && value <= 100000 ? value : null;
const blePhases = new Set(['idle', 'library-init', 'controller-init', 'controller-enable', 'hci-init', 'host-sync', 'ready', 'scan-start', 'scanning', 'scan-complete']);

/** Strict numeric/enum-only firmware metadata, including the stage retained over a restart. */
function firmwareDetails(entry, event) {
  if (version(event.version)) entry.version = event.version;
  if (Number.isInteger(event.resetReason) && event.resetReason >= 0 && event.resetReason <= 10) entry.resetReason = event.resetReason;
  if (blePhases.has(event.phase)) entry.phase = event.phase;
  if (blePhases.has(event.previousPhase)) entry.previousPhase = event.previousPhase;
  for (const field of ['freeHeap', 'largestBlock', 'previousFreeHeap', 'previousLargestBlock']) {
    if (Number.isInteger(event[field]) && event[field] >= 0 && event[field] <= 1000000) entry[field] = event[field];
  }
  for (const field of ['error', 'previousError']) {
    if (Number.isInteger(event[field]) && Math.abs(event[field]) <= 65535) entry[field] = event[field];
  }
}

/** Retain only known panic markers, code addresses and identifiers, never arbitrary UART text. */
export function esp32BootDiagnostic(line) {
  if (/Brownout detector was triggered/i.test(line)) return { code: 'usb-board-brownout', marker: 'brownout' };
  const reset = line.match(/rst:(0x[0-9a-f]{1,8})\s*\(([A-Z0-9_]{1,40})\)/i);
  if (reset) return { code: /BROWN/i.test(reset[2]) ? 'usb-board-brownout' : /WDT/i.test(reset[2]) ? 'usb-board-watchdog' : 'usb-board-restarted', marker: 'reset', addresses: [reset[1]], reset: reset[2] };
  const address = line.match(/(?:abort\(\) was called at PC|PC\s*:|EXCVADDR\s*:)\s*(0x[0-9a-f]{1,8})/i);
  if (address) return { code: 'usb-board-crashed', marker: 'panic-address', addresses: [address[1]] };
  if (/^Backtrace:\s/i.test(line)) return { code: 'usb-board-crashed', marker: 'backtrace', addresses: line.match(/0x[0-9a-f]{1,8}/gi)?.slice(0, 24) || [] };
  const assertion = line.match(/assert failed:\s*([a-zA-Z_][a-zA-Z0-9_]{0,60})\s+([a-zA-Z0-9_.-]{1,60}):(\d{1,6})/);
  if (assertion) return { code: 'usb-board-crashed', marker: 'assertion', assertion: `${assertion[1]} ${assertion[2]}:${assertion[3]}` };
  const espError = /ESP_ERROR_CHECK failed/.test(line) && line.match(/\bESP_ERR_[A-Z0-9_]{1,48}\b/);
  if (espError) return { code: 'usb-board-crashed', marker: 'esp-error', espError: espError[0] };
  if (/Guru Meditation Error|abort\(\) was called|assert failed|Stack canary|stack overflow/i.test(line)) return { code: 'usb-board-crashed', marker: 'panic' };
  if (/Task watchdog got triggered/i.test(line)) return { code: 'usb-board-watchdog', marker: 'watchdog' };
  return null;
}

/** Local bounded report. Configuration values, raw replies, names and addresses are never accepted. */
export class Esp32UsbDiagnostics {
  constructor(now = Date.now) { this.now = now; this.started = now(); this.entries = []; }
  /** @param {Record<string, any>} event */
  add(event) {
    /** @type {Record<string, any>} */
    const entry = { ms: Math.max(0, this.now() - this.started), type: event.type };
    if (['command-start', 'command-ok', 'command-failed'].includes(event.type)) {
      Object.assign(entry, { command: commands.has(event.command) ? event.command : 'application-command' });
      if (count(event.durationMs) !== null) entry.durationMs = event.durationMs;
      if (event.type === 'command-failed') entry.code = faultCodes.has(event.code) || ['usb-command-timeout', 'usb-disconnected', 'usb-write-failed', 'ble-init-timeout', 'ble-init-failed', 'ble-scan-timeout', 'ble-scan-start-failed', 'ble-scan-busy'].includes(event.code) ? event.code : 'usb-command-failed';
    } else if (event.type === 'device-info' || event.type === 'starter-version') {
      entry.version = version(event.version);
      if (event.type === 'device-info') firmwareDetails(entry, event);
    } else if (event.type === 'ble-diagnostic') {
      if (!blePhases.has(event.phase)) return;
      firmwareDetails(entry, event);
    } else if (event.type === 'scan-progress') {
      if (!['initializing', 'scanning'].includes(event.phase)) return;
      entry.phase = event.phase;
    } else if (event.type === 'scan-result') {
      entry.count = count(event.count); entry.seen = count(event.seen);
    } else if (event.type === 'board-message') {
      if (!faultCodes.has(event.code)) return;
      entry.code = event.code;
      if (['brownout', 'reset', 'panic-address', 'backtrace', 'assertion', 'esp-error', 'panic', 'watchdog', 'boot'].includes(event.marker)) entry.marker = event.marker;
      if (Array.isArray(event.addresses)) entry.addresses = event.addresses.filter((a) => /^0x[0-9a-f]{1,8}$/i.test(a)).slice(0, 24);
      if (/^[A-Z0-9_]{1,40}$/.test(event.reset || '')) entry.reset = event.reset;
      if (/^[a-zA-Z_][a-zA-Z0-9_]{0,60} [a-zA-Z0-9_.-]{1,60}:\d{1,6}$/.test(event.assertion || '')) entry.assertion = event.assertion;
      if (/^ESP_ERR_[A-Z0-9_]{1,48}$/.test(event.espError || '')) entry.espError = event.espError;
      firmwareDetails(entry, event);
    } else if (!['port-open', 'port-close', 'application-reset', 'flash-start', 'flash-written', 'configuration-confirmed'].includes(event.type)) return;
    const last = this.entries[this.entries.length - 1];
    if (last && entry.type === 'board-message' && entry.ms - (last.lastMs ?? last.ms) <= 1000) {
      /** @param {Record<string, any>} value */
      const metadata = ({ ms, lastMs, repetitions, ...rest }) => JSON.stringify(rest);
      if (metadata(last) === metadata(entry)) {
        last.repetitions = (last.repetitions || 1) + 1; last.lastMs = entry.ms;
        return;
      }
    }
    this.entries = [...this.entries.slice(-119), entry];
  }
  text() { return JSON.stringify({ schemaVersion: 1, source: 'cretli-esp32-usb', entries: this.entries }, null, 2); }
}
