import { createAndroidLabApi } from '../../core/api/androidLab.js';

const BUSY_STATUSES = new Set(['downloading', 'checking_target', 'installing', 'provision', 'whitelist', 'firewall', 'grant', 'launch', 'requesting_permission', 'connecting', 'waiting_rsa', 'reading_info', 'enabling_tcpip']);

/**
 * Pure state controller for the mobile USB ADB helper (testable without DOM).
 */
export class AndroidUsbHelperState {
  /**
   * @param {{
   *   bridge?: {
   *     isAndroid?: boolean,
   *     usbAdbStatus?: () => Promise<any>,
   *     usbAdbInstall?: (workspaceFolder: string) => Promise<any>,
   *     usbAdbStart?: () => Promise<any>,
   *     usbAdbRetry?: () => Promise<any>,
   *     usbAdbReset?: () => Promise<any>,
   *     usbAdbOpenUsbSettings?: () => Promise<any>,
   *   } | null,
   *   apiFactory?: (scope: { workspaceFolder: string }) => { enableHelper?: Function, connectDevice?: Function, registerTcpip: (input: Record<string, any>) => Promise<any> },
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
    this.canInstall = false;
    this.installingHelper = false;
    this.portMayHaveOpened = false;
    this.installedWorkspace = '';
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
    this.registerStep = '';
    this.registerEndpoint = '';
    this.registerConnectState = '';
    this.lastRegisteredStamp = '';
    this.disposed = false;
  }

  get available() {
    return Boolean(this.bridge?.isAndroid && this.bridge?.usbAdbStatus);
  }

  get busy() {
    return BUSY_STATUSES.has(this.status) || ['registering', 'marking', 'connecting'].includes(this.registerState);
  }

  get endpoint() {
    return this.ip ? `${this.ip}:${this.port || 5555}` : '';
  }

  get showAdbStart() {
    if (!this.supported || this.busy || (this.installingHelper && this.canInstall)) return false;
    return !this.endpoint || Boolean(this.usbDevice && !this.installedWorkspace);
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
    // A USB detach/reattach is not a cancellation of the server transaction.
    // Workspace changes and disposal still invalidate it via registrationId.
    if (this.installedWorkspace && ['registering', 'marking', 'connecting'].includes(this.registerState)) return;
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
    this.canInstall = Boolean(detail.canInstall && this.bridge?.usbAdbInstall);
    this.installingHelper = Boolean(detail.installingHelper);
    this.portMayHaveOpened = Boolean(detail.portMayHaveOpened);
    this.installedWorkspace = detail.installedWorkspace || '';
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

  async install() {
    if (!this.workspace || this.busy || !this.canInstall || !this.bridge?.usbAdbInstall) return;
    const revision = this.revision;
    this.installingHelper = true;
    this.portMayHaveOpened = false;
    this.status = 'downloading';
    this.error = '';
    this.registerState = '';
    this.changed();
    try {
      const detail = await this.bridge.usbAdbInstall(this.workspace);
      if (!detail?.status) throw new Error();
      if (revision === this.revision) this.applyNativeState(detail);
    } catch {
      if (revision !== this.revision) return;
      this.status = 'error';
      this.error = 'downloading';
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
    this.registerStep = '';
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
    if (this.installedWorkspace && this.installedWorkspace !== this.workspace) {
      this.registerState = 'failed';
      this.registerError = 'workspace-changed';
      this.changed();
      return null;
    }
    if (!this.workspace) {
      this.registerState = 'noWorkspace';
      this.registerEndpoint = endpoint;
      this.changed();
      return null;
    }
    const stamp = `${this.ip}:${this.port}:${this.updatedAt}`;
    this.lastRegisteredStamp = stamp;
    this.registerStep = '';
    this.registerState = 'registering';
    this.registerError = '';
    this.registerEndpoint = endpoint;
    this.changed();
    try {
      const api = this.apiFactory({ workspaceFolder: this.workspace });
      let result = await api.registerTcpip({
        host: this.ip,
        port: this.port,
        name: this.model || undefined,
        serialno: this.serialno || undefined,
      });
      if (this.disposed || id !== this.registrationId) return null;
      if (this.installedWorkspace) {
        const deviceId = result.device?.id;
        if (!deviceId || !api.enableHelper || !api.connectDevice) throw new Error();
        this.registerState = 'marking';
        this.changed();
        await api.enableHelper(deviceId, this.serialno);
        if (this.disposed || id !== this.registrationId) return null;
        this.registerState = 'connecting';
        this.changed();
        const response = await api.connectDevice(deviceId);
        if (this.disposed || id !== this.registrationId) return null;
        const connection = response.results[0];
        result = { ...result, state: connection.state, endpoint: connection.serial || endpoint };
      }
      this.registerEndpoint = result.endpoint || endpoint;
      this.registerConnectState = result.state || '';
      this.registerState = result.state === 'connected' ? 'connected' : 'offline';
      this.changed();
      this.onRegistered(result);
      return result;
    } catch (err) {
      if (this.disposed || id !== this.registrationId) return null;
      const step = this.registerState;
      this.registerState = 'failed';
      this.registerError = /** @type {any} */ (err)?.code || 'registration-failed';
      if (step === 'marking' || step === 'connecting') this.registerStep = step;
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
