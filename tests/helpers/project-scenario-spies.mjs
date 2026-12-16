/** Inject traps at production transport/token/USB/build seams before loading the HTTP entrypoint. */
import './isolated-data-dir.js';
import { mock, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import * as endpoint from '../../lib/devices/endpoint-guard.js';
import * as tasks from '../../lib/apps/task-launcher.js';

const spies = {};
const trap = name => spies[name] ||= mock.fn(() => { throw new Error(`unexpected-device-effect:${name}`); });
mock.module('../../lib/esp32-ota/transport.js', { namedExports: { requestOtaDevice: trap('ota-transport') } });
mock.module('../../lib/esp32-ota/service.js', { namedExports: { createOtaService: trap('ota-service') } });
mock.module('../../lib/esp32-ota/store.js', { namedExports: { OTA_STATE_FILE: 'unused', createOtaStore: trap('private-registry-token') } });
mock.module('../../lib/devices/endpoint-guard.js', { namedExports: { ...endpoint, checkEndpoint: trap('device-endpoint') } });
mock.module('../../app_front/features/devices/esp32UsbProtocol.js', { namedExports: {
  Esp32SerialSession: trap('usb-open'), resetEsp32Application: trap('usb-reset'), deviceToken: trap('usb-token'),
  fetchStarter: trap('usb-download'), fetchStarterManifest: trap('usb-manifest-download'),
} });
const build = trap('firmware-build');
mock.module('../../lib/apps/task-launcher.js', { namedExports: { ...tasks,
  createTaskLauncher: deps => {
    const launch = tasks.createTaskLauncher(deps);
    return (spec, hooks) => {
      if (!['web-fixture', 'android-fixture'].includes(spec.label) || spec.command !== process.execPath || spec.type !== 'process') return build(spec);
      return launch(spec, hooks);
    };
  },
} });
const request = http.request;
const network = trap('device-http');
mock.method(http, 'request', function(options, ...args) {
  // Only Apps' local readiness probes are permitted. Test API calls use fetch.
  if (!['127.0.0.1', 'localhost', '::1'].includes(options.hostname || options.host) || options.path !== '/health') return network(options);
  return request.call(this, options, ...args);
});
after(() => {
  for (const [name, spy] of Object.entries(spies)) assert.equal(spy.mock.callCount(), 0, `${name} must have zero calls`);
});
