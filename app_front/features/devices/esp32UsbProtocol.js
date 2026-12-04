import { esp32BootDiagnostic } from './esp32UsbDiagnostics.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** External UART bridge: release BOOT (DTR), pulse EN (RTS), then leave both deasserted. */
export async function resetEsp32Application(port, wait = sleep) {
  await port.setSignals({ dataTerminalReady: false, requestToSend: true });
  try { await wait(100); }
  finally { await port.setSignals({ dataTerminalReady: false, requestToSend: false }); }
}


/** Bounded JSON lines over the selected USB port. Credentials are never logged. */
export class Esp32SerialSession {
  /** @param {any} port @param {{onEvent?: (event: {event: string, phase: string}) => void, onDiagnostic?: (event: Record<string, any>) => void}} [options] */
  constructor(port, { onEvent = () => {}, onDiagnostic = () => {} } = {}) { this.port = port; this.onEvent = onEvent; this.onDiagnostic = onDiagnostic; this.pending = new Map(); this.sequence = 0; this.closed = false; this.readEnded = false; }
  async open() {
    await this.port.open({ baudRate: 115200, bufferSize: 8192 });
    await this.port.setSignals({ dataTerminalReady: false, requestToSend: false });
    this.reader = this.port.readable.getReader();
    this.writer = this.port.writable.getWriter();
    this.reading = this.read();
    this.onDiagnostic({ type: 'port-open' });
  }
  fail(error) { for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(error); } this.pending.clear(); }
  boardFault(code) {
    // Keep only a known diagnostic code, never raw serial lines or credentials.
    if (code === 'usb-board-restarted' && this.lastFault) code = this.lastFault;
    this.lastFault = code;
    for (const [id, p] of this.pending) {
      if (p.cmd === 'info') continue; // identification can legitimately overlap a reset
      clearTimeout(p.timer); this.pending.delete(id); p.reject(new Error(code));
    }
  }
  async read() {
    const decoder = new TextDecoder(); let buffer = '';
    try {
      while (!this.closed) {
        const { value, done } = await this.reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let index;
        while ((index = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
          if (line.length > 8192) continue;
          let data;
          try { data = JSON.parse(line); } catch {
            const diagnostic = esp32BootDiagnostic(line);
            if (diagnostic) { this.onDiagnostic({ type: 'board-message', ...diagnostic }); this.boardFault(diagnostic.code); }
            continue;
          }
          if (!data || typeof data !== 'object') continue;
          if (data.event === 'boot') { this.onDiagnostic({ ...data.bleDiagnostics, type: 'board-message', code: 'usb-board-restarted', marker: 'boot', version: data.version, resetReason: data.resetReason }); this.boardFault('usb-board-restarted'); continue; }
          if (data.event === 'ble-diagnostic') {
            this.onDiagnostic({ ...data, type: 'ble-diagnostic' }); continue;
          }
          if (data.event === 'scan-progress' && ['initializing', 'scanning'].includes(data.phase)) {
            this.onDiagnostic({ type: 'scan-progress', phase: data.phase });
            this.onEvent({ event: data.event, phase: data.phase }); continue;
          }
          const pending = this.pending.get(data.requestId);
          if (!pending) continue;
          this.pending.delete(data.requestId); clearTimeout(pending.timer);
          if (pending.cmd === 'info' && data.ok === true) this.onDiagnostic({ ...data.bleDiagnostics, type: 'device-info', version: data.version, resetReason: data.resetReason });
          data.ok === true ? pending.resolve(data) : pending.reject(new Error(data.error || 'usb-command-failed'));
        }
        if (buffer.length > 16384) buffer = '';
      }
    } catch { /* Disconnects reject pending commands below. */ }
    finally { this.readEnded = true; this.fail(new Error('usb-disconnected')); }
  }
  async command(cmd, values = {}, timeout = 12000) {
    if (this.closed || this.readEnded) throw new Error('usb-disconnected');
    const requestId = String(++this.sequence);
    const line = new TextEncoder().encode(`${JSON.stringify({ ...values, cmd, requestId })}\n`);
    if (line.length > 1024) throw new Error('usb-command-too-large');
    const began = Date.now();
    this.onDiagnostic({ type: 'command-start', command: cmd });
    const result = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(requestId); reject(new Error(cmd === 'info' ? 'usb-command-timeout' : this.lastFault || 'usb-command-timeout')); }, timeout);
      this.pending.set(requestId, { resolve, reject, timer, cmd });
      this.writer.write(line).catch(() => { clearTimeout(timer); this.pending.delete(requestId); reject(new Error('usb-write-failed')); });
    });
    return result.then((value) => { this.onDiagnostic({ type: 'command-ok', command: cmd, durationMs: Date.now() - began }); return value; }, (error) => { this.onDiagnostic({ type: 'command-failed', command: cmd, code: error.message, durationMs: Date.now() - began }); throw error; });
  }
  async identify({ timeout = 15000, probeTimeout = 1000, wait = sleep } = {}) {
    const deadline = Date.now() + timeout;
    let reset = false;
    while (!this.closed && Date.now() < deadline) {
      try {
        const info = await this.command('info', {}, Math.min(probeTimeout, Math.max(1, deadline - Date.now())));
        if (info.protocol !== 'cretli-usb-v1' || info.board !== 'esp32') throw new Error('incompatible-usb-firmware');
        this.lastFault = '';
        return info;
      } catch (error) {
        if (error.message !== 'usb-command-timeout') throw error;
        // Info is read-only. Never retry configure or printing commands automatically.
        if (!reset) { this.onDiagnostic({ type: 'application-reset' }); await resetEsp32Application(this.port, wait); reset = true; }
        await wait(150);
      }
    }
    throw new Error('usb-command-timeout');
  }
  /** Write once. A lost acknowledgement is recovered only by matching the persisted receipt. */
  async configure(values, { receipts = false, commandTimeout = 12000, recoveryTimeout = 10000, probeTimeout = 1500, wait = sleep } = {}) {
    const configurationId = receipts ? deviceToken().slice(0, 32) : '';
    try {
      const info = await this.command('configure', { ...values, ...(receipts ? { configurationId } : {}) }, commandTimeout);
      if (receipts && info.configurationId !== configurationId) throw new Error('usb-configuration-unconfirmed');
      return info;
    } catch (error) {
      if (error.message !== 'usb-command-timeout') throw error;
      const deadline = Date.now() + recoveryTimeout;
      while (receipts && !this.closed && Date.now() < deadline) {
        try {
          const info = await this.command('info', {}, Math.min(probeTimeout, Math.max(1, deadline - Date.now())));
          if (info.protocol !== 'cretli-usb-v1' || info.board !== 'esp32') break;
          if (info.configurationId === configurationId && info.configured === true) {
            this.onDiagnostic({ type: 'configuration-confirmed' });
            return info;
          }
        } catch (readError) { if (readError.message !== 'usb-command-timeout') break; }
        await wait(150);
      }
      throw new Error('usb-configuration-unconfirmed');
    }
  }
  async collectFaultDiagnostics({ timeout = 10000, probeTimeout = 1500, wait = sleep } = {}) {
    // Leave UART open for the rest of the panic/backtrace, then ask for the new
    // reset reason. This is a read-only probe: no reset, rescan or reconfiguration.
    await wait(800);
    const deadline = Date.now() + timeout;
    while (!this.closed && Date.now() < deadline) {
      try {
        const info = await this.command('info', {}, Math.min(probeTimeout, Math.max(1, deadline - Date.now())));
        if (info.protocol !== 'cretli-usb-v1' || info.board !== 'esp32') return null;
        const code = { 4: 'usb-board-crashed', 5: 'usb-board-watchdog', 6: 'usb-board-watchdog', 7: 'usb-board-watchdog', 9: 'usb-board-brownout' }[info.resetReason];
        if (code && this.lastFault) this.lastFault = code;
        return info;
      } catch (error) {
        if (error.message !== 'usb-command-timeout') return null;
        await wait(150);
      }
    }
    return null;
  }
  async close() {
    if (this.closed) return;
    this.closed = true; this.fail(new Error('usb-disconnected'));
    await this.reader?.cancel().catch(() => {});
    await this.reading;
    this.reader?.releaseLock(); this.writer?.releaseLock();
    await this.port.close().catch(() => {});
    this.onDiagnostic({ type: 'port-close' });
  }
}

/** Verify all release parts before touching the board. Never fetch executable code from a CDN. */
export async function fetchStarterManifest(fetcher = fetch, { workspace = '', project = '' } = {}) {
  if (!workspace || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(project)) throw new Error('firmware-project-required');
  const base = `/api/esp32-ota/firmwares/${encodeURIComponent(project)}`;
  const query = `?workspaceFolder=${encodeURIComponent(workspace)}`;
  const response = await fetcher(`${base}/manifest.json${query}`, { cache: 'no-store' });
  if (!response.ok) throw new Error('starter-not-available');
  const manifest = await response.json();
  if (manifest.board !== 'esp32' || !Array.isArray(manifest.parts) || manifest.parts.length !== 4) throw new Error('invalid-starter');
  return manifest;
}

export async function fetchStarter(fetcher = fetch, options = {}) {
  const manifest = await fetchStarterManifest(fetcher, options);
  const parts = [];
  for (const part of manifest.parts) {
    if (!['bootloader.bin', 'partitions.bin', 'boot_app0.bin', 'firmware.bin'].includes(part.file) || !Number.isInteger(part.address)) throw new Error('invalid-starter');
    const res = await fetcher(`/api/esp32-ota/firmwares/${encodeURIComponent(options.project)}/${part.file}?workspaceFolder=${encodeURIComponent(options.workspace)}&sha256=${part.sha256}`, { cache: 'no-store' });
    if (!res.ok) throw new Error('starter-not-available');
    const data = new Uint8Array(await res.arrayBuffer());
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data)), (b) => b.toString(16).padStart(2, '0')).join('');
    if (hash !== part.sha256 || data.length !== part.size) throw new Error('starter-checksum-mismatch');
    parts.push({ address: part.address, data });
  }
  return { manifest, parts };
}


export function deviceToken() {
  return Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => b.toString(16).padStart(2, '0')).join('');
}
