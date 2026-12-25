/**
 * `android_wait_dev`: MCP face of the read-only wait in
 * `lib/android/wait-device.js`. Part of GUI Use, so it is refused with
 * `feature-disabled` before any device work unless the server flag is on; the
 * other `android_*` tools never consult that flag.
 *
 * The long spelling `android_wait_device` does not fit the 64-character bridge
 * tool name limit.
 */

import { createAndroidDeviceWait, WAIT_DEFAULT_TIMEOUT_MS, WAIT_MAX_TIMEOUT_MS, WAIT_MIN_OBSERVATION_MS } from '../../android/wait-device.js';
import { assertGuiUseEnabled } from '../../gui-use/config.js';
import { mcpToolResult } from './result.js';

const inputSchema = {
  type: 'object',
  properties: {
    serial: { type: 'string', description: 'Exact adb serial to wait for. Give serial or id.' },
    id: { type: 'string', minLength: 1, maxLength: 128, description: 'Registry id from android_fleet. Give serial or id.' },
    need: { type: 'string', enum: ['screen', 'background'], description: 'screen (default) also requires a free screen; background (install, lease) does not.' },
    timeout_ms: { type: 'integer', minimum: 0, maximum: WAIT_MAX_TIMEOUT_MS, description: `Default ${WAIT_DEFAULT_TIMEOUT_MS}; 0 observes once, within ${WAIT_MIN_OBSERVATION_MS} ms; a positive value bounds the whole call. Call again to wait longer.` },
    request_id: { type: 'string', minLength: 1, maxLength: 128 },
    cancel: { type: 'boolean', description: 'Cancel this chat\'s running waits (only the one with request_id when given).' },
  },
  required: [],
  additionalProperties: false,
};

/**
 * @param {Parameters<typeof createAndroidDeviceWait>[0] & {
 *   env?: Record<string, string | undefined>, launched?: Map<string, Set<string>>,
 *   deviceWait?: ReturnType<typeof createAndroidDeviceWait> }} [options]
 *   `launched` is the per-chat package map of the android tools, so an app this
 *   chat started counts as free here exactly as it does for android_tap.
 */
export function createAndroidWaitTools({ env = process.env, launched = new Map(), deviceWait = null, ...deps } = {}) {
  const service = deviceWait || createAndroidDeviceWait(deps);
  const chatOf = (session) => String(session?.chatId || '').trim().replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 128) || 'unknown';

  return [{
    name: 'android_wait_dev',
    readOnly: true,
    description: 'Cretli Android device tools: wait (bounded) until one specified device is usable. Read-only: reserves nothing, connects nothing and never switches to another device. Returns state (ready, offline, tcpip-lost, unauthorized, booting, locked, in-human-use, reserved, consent-pending, not-released, access-denied, not-accessible, target-changed, emulator-uncertain, needs-verification, ...), nextAction, retry and retryAfterMs. Run no device action unless ready is true. Needs GUI Use enabled on the server.',
    inputSchema,
    async handler(args, { session, signal = null }) {
      try {
        assertGuiUseEnabled(env);
      } catch (error) {
        const body = { schemaVersion: 1, ok: false, code: error.code, retry: error.retry };
        return mcpToolResult(`${error.message} (GUI Use is off on this server; use android_fleet)`, body, true);
      }
      const workspace = String(session?.workspaceFolder || '').trim() || undefined;
      const owner = `mcp:${chatOf(session)}`;
      if (args.cancel === true) {
        const result = service.cancel({ owner, workspace, requestId: args.request_id ?? null });
        return mcpToolResult(JSON.stringify(result), result);
      }
      const result = await service.wait({
        serial: args.serial,
        id: args.id,
        workspace,
        chatId: typeof session?.chatId === 'string' ? session.chatId.trim() : '',
        owner,
        allowPackages: (serial) => launched.get(`${chatOf(session)}|${serial}`) || [],
        requireScreenFree: args.need !== 'background',
        timeoutMs: args.timeout_ms ?? WAIT_DEFAULT_TIMEOUT_MS,
        requestId: args.request_id ?? null,
        signal,
      });
      return mcpToolResult(JSON.stringify(result), result);
    },
  }];
}
