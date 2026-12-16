import { createAndroidLabApi } from '../../core/api/androidLab.js';

const BUSY_STATUSES = new Set(['requesting_permission', 'connecting', 'waiting_rsa', 'reading_info', 'enabling_tcpip']);

/**
 * Pure state controller for the mobile USB ADB helper (testable without DOM).
 */
export class AndroidUsbHelperState {
  /**
   * @param {{
   *   bridge?: {
   *     isAndroid?: boolean,
   *     usbAdbStatus?: () => Promise<any>,
   *     usbAdbStart?: () => Promise<any>,
   *     usbAdbRetry?: () => Promise<any>,
   *     usbAdbReset?: () => Promise<any>,
   *     usbAdbOpenUsbSettings?: () => Promise<any>,
   *   } | null,
   *   apiFactory?: (scope: { workspaceFolder: string }) => { registerTcpip: (input: Record<string, any>) => Promise<any> },
   *   changed?: () => void,
   *   onRegistered?: (result: any) => void,
   * }} [options]
   */
  constructor({ bridge = null, apiFactory = createAndroidLabApi, changed = () => {}, onRegistered = () => {} } = {}) {
    this.bridge = bridge;
    this.apiFactory = apiFactory;
    this.changed = changed;
    this.onRegistered = onRegistered;
    this.workspace = '';
    this.supported = true;
    this.restored = false;
    this.registrationId = 0;
    this.revision = 0;
    this.status = 'waiting_device';
    this.error = '';
    this.ip = '';
    this.port = 5555;
    this.model = '';
    this.serialno = '';
    this.usbDevice = '';
    this.usbPowerPlugged = false;
    this.canOpenUsbSettings = false;
    this.updatedAt = 0;
    this.registerState = '';
    this.registerError = '';
    this.registerEndpoint = '';
    this.registerConnectState = '';
    this.lastRegisteredStamp = '';
    this.disposed = false;
  }

  get available() {
    return Boolean(this.bridge?.isAndroid && this.bridge?.usbAdbStatus);
  }

  get busy() {
    return BUSY_STATUSES.has(this.status) || this.registerState === 'registering';
  }

  get endpoint() {
    return this.ip ? `${this.ip}:${this.port || 5555}` : '';
  }

  get showUsbRoleHint() {
    return this.status === 'no_usb_device';
  }

  get showOpenUsbSettings() {
    return Boolean(this.showUsbRoleHint && this.canOpenUsbSettings && this.bridge?.usbAdbOpenUsbSettings);
  }

  get statusTone() {
    if (this.status === 'ready' && !this.restored) return 'success';
    if (this.status === 'error') return 'error';
    if (this.status === 'waiting_rsa' || this.status === 'no_usb_device') return 'warning';
    return '';
  }

  setWorkspace(workspace) {
    const next = String(workspace || '');
    if (this.workspace && next !== this.workspace) {
      this.registrationId++;
      this.registerState = '';
    }
    this.workspace = next;
    if (this.status === 'ready' && this.ip && this.workspace && this.registerState === 'noWorkspace') {
      void this.registerCurrent();
    } else {
      this.changed();
    }
  }

  applyNativeState(detail) {
    if (this.disposed || !detail || typeof detail !== 'object') return;
    this.revision++;
    if (typeof detail.supported === 'boolean') this.supported = detail.supported;
    if (typeof detail.status === 'string' && detail.status) this.status = detail.status;
    this.error = typeof detail.error === 'string' ? detail.error : '';
    if (!this.supported) {
      this.status = 'error';
      this.error = 'usb-host-unsupported';
    } else if (detail.hasUsbDevice && ['waiting_device', 'no_usb_device'].includes(this.status)) {
      this.status = 'no_adb_interface';
    }
    this.restored = Boolean(detail.restored);
    this.ip = this.status === 'ready' && typeof detail.ip === 'string' ? detail.ip : '';
    this.port = Number(detail.port) || 5555;
    this.model = typeof detail.model === 'string' ? detail.model : '';
    this.serialno = typeof detail.serialno === 'string' ? detail.serialno : '';
    this.usbDevice = typeof detail.usbDevice === 'string' ? detail.usbDevice : '';
    this.usbPowerPlugged = Boolean(detail.usbPowerPlugged);
    this.canOpenUsbSettings = Boolean(detail.canOpenUsbSettings);
    this.updatedAt = Number(detail.updatedAt) || 0;
    if (!this.ip) {
      this.registrationId++;
      this.registerState = '';
      this.registerError = '';
      this.registerEndpoint = '';
      this.registerConnectState = '';
    }
    this.changed();
    if (this.status === 'ready' && this.ip && !this.restored) {
      const stamp = `${this.ip}:${this.port}:${this.updatedAt}`;
      if (stamp !== this.lastRegisteredStamp) {
        void this.registerCurrent();
      }
    }
  }

  async refresh() {
    if (!this.available || !this.bridge?.usbAdbStatus) return;
    const revision = this.revision;
    try {
      const detail = await this.bridge.usbAdbStatus();
      if (revision === this.revision) this.applyNativeState(detail);
    } catch (err) {
      if (this.disposed || revision !== this.revision) return;
      this.status = 'error';
      this.error = /** @type {any} */ (err)?.code || 'usb-adb-failed';
      this.changed();
    }
  }

  async start() {
    if (!this.available || !this.bridge?.usbAdbStart) return;
    this.registerState = '';
    this.registerError = '';
    try {
      this.applyNativeState(await this.bridge.usbAdbStart());
    } catch (err) {
      this.status = 'error';
      this.error = /** @type {any} */ (err)?.code || 'usb-adb-failed';
      this.changed();
    }
  }

  async retry() {
    if (!this.available || !this.bridge?.usbAdbRetry) return;
    this.registerState = '';
    this.registerError = '';
    this.lastRegisteredStamp = '';
    try {
      this.applyNativeState(await this.bridge.usbAdbRetry());
    } catch (err) {
      this.status = 'error';
      this.error = /** @type {any} */ (err)?.code || 'usb-adb-failed';
      this.changed();
    }
  }

  async reset() {
    if (!this.available || !this.bridge?.usbAdbReset) return;
    this.lastRegisteredStamp = '';
    this.registerState = '';
    this.registerError = '';
    this.registerEndpoint = '';
    this.registerConnectState = '';
    try {
      this.applyNativeState(await this.bridge.usbAdbReset());
    } catch (err) {
      this.status = 'error';
      this.error = /** @type {any} */ (err)?.code || 'usb-adb-failed';
      this.changed();
    }
  }

  async openUsbSettings() {
    if (!this.available || !this.canOpenUsbSettings || !this.bridge?.usbAdbOpenUsbSettings) return false;
    try {
      const result = await this.bridge.usbAdbOpenUsbSettings();
      if (result?.opened === true) return true;
    } catch {
      // Fall through and degrade to text-only guidance when the system intent is unavailable.
    }
    this.canOpenUsbSettings = false;
    this.changed();
    return false;
  }

  async registerCurrent() {
    if (!this.ip || this.disposed || this.busy) return null;
    const id = ++this.registrationId;
    const endpoint = this.endpoint;
    if (!this.workspace) {
      this.registerState = 'noWorkspace';
      this.registerEndpoint = endpoint;
      this.changed();
      return null;
    }
    const stamp = `${this.ip}:${this.port}:${this.updatedAt}`;
    this.lastRegisteredStamp = stamp;
    this.registerState = 'registering';
    this.registerError = '';
    this.registerEndpoint = endpoint;
    this.changed();
    try {
      const api = this.apiFactory({ workspaceFolder: this.workspace });
      const result = await api.registerTcpip({
        host: this.ip,
        port: this.port,
        name: this.model || undefined,
        serialno: this.serialno || undefined,
      });
      if (this.disposed || id !== this.registrationId) return null;
      this.registerEndpoint = result.endpoint || endpoint;
      this.registerConnectState = result.state || '';
      this.registerState = result.state === 'connected' ? 'connected' : 'offline';
      this.changed();
      this.onRegistered(result);
      return result;
    } catch (err) {
      if (this.disposed || id !== this.registrationId) return null;
      this.registerState = 'failed';
      this.registerError = /** @type {any} */ (err)?.code || 'registration-failed';
      this.changed();
      return null;
    }
  }

  dispose() {
    this.disposed = true;
  }

  /** Undo `dispose()` when the owning element is re-attached to the DOM. */
  activate() {
    this.disposed = false;
  }
}
