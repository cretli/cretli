// Stable host adapter for project-owned tools. Application protocols and tests
// live in their workspace; Cretli owns registration, LAN guards and image checks.
export { createOtaStore } from './store.js';
export { inspectFirmware } from './image.js';
export { checkEndpoint } from '../devices/endpoint-guard.js';
