/**
 * Consent for Android test runs. A run builds the project, which executes
 * trusted project code as the host user (same trust model as device
 * measurement scripts), so a human approves `[workspace, SHA-256 of the
 * config bytes]` once per server process. Grants live in process memory only:
 * after a restart consent is required again.
 *
 * Agents only ever get a chat card (`android_test_run` consent kind); the
 * grant comes from the human answer route or from the owner REST start that
 * showed the same content first.
 */

import { msgLang } from '../messages.js';
import { createRunConsentRegistry } from '../devices/run-consent.js';
import { getConsentWidgetBridge } from '../chat-widgets/types/consent.js';

export const TEST_RUN_CONSENT_KIND = 'android_test_run';
export const BUILD_TRUST_SENTENCE = msgLang('en', 'androidTest.buildTrust');
const MAX_COMMAND_TEXT = 400;

/** Display-safe build command lines (argv joined, clipped). @param {string[][]} commands */
export const commandLines = (commands) => (commands || []).slice(0, 16).map((argv) => argv.join(' ').slice(0, MAX_COMMAND_TEXT));

/**
 * Presentation shared by the chat card, the REST `consent-required` body and the run record.
 * @param {{ workspace: string, relativePath: string, hash: string, config: { build: { commands: string[][] } } }} loaded
 * @param {{ suite: string, devices: string[] | 'pool', operationTarget?: Record<string, any> | null }} request
 */
export function consentPresentation(loaded, request) {
  return {
    workspace: loaded.workspace,
    configPath: loaded.relativePath,
    hash: loaded.hash,
    commands: commandLines(loaded.config.build.commands),
    suite: request.suite,
    devices: request.devices === 'pool' ? ['pool'] : [...request.devices].slice(0, 32),
    operationTarget: request.operationTarget ? structuredClone(request.operationTarget) : null,
    trust: BUILD_TRUST_SENTENCE,
  };
}

/** @param {{ setTimeoutFn?: Function, clearTimeoutFn?: Function, timeoutMs?: number, onChange?: Function }} [options] */
export function createAndroidTestConsent(options = {}) {
  return createRunConsentRegistry({
    ...options,
    keyParts: (input) => [input.workspace, input.hash],
    text: (input) => input.suite?.startsWith('clear-data:')
      ? [msgLang(input.lang || 'pl', 'androidTest.clearTitle', { package: input.suite.slice(11) }), msgLang(input.lang || 'pl', 'androidTest.installDevices', { devices: (input.devices || []).join(', ') }), msgLang(input.lang || 'pl', 'androidTest.clearWarning')].join('\n')
      : input.suite?.startsWith('install:')
      ? [msgLang(input.lang || 'pl', 'androidTest.installTitle', { package: input.suite.slice(8) }), msgLang(input.lang || 'pl', 'androidTest.installDevices', { devices: (input.devices || []).join(', ') }), `SHA-256: ${input.hash.replace(/^install:/, '')}`, msgLang(input.lang || 'pl', 'androidTest.installPreserve')].join('\n')
      : [`${input.workspace}/${input.configPath}`, `SHA-256: ${input.hash}`, ...(input.commands || []), msgLang(input.lang || 'pl', 'androidTest.buildTrust')].join('\n'),
    describe: ({ id, workspace, configPath, hash, commands, suite, devices, runId, text, expiresAt, chatId, operationTarget }) => ({ id, workspace, configPath, hash, commands, suite, devices, runId, text, expiresAt, chatId, operationTarget: operationTarget ? structuredClone(operationTarget) : null }),
  });
}

let shared = null;
/** Process-wide registry, observed by the chat consent widget bridge. */
export function getAndroidTestConsent() {
  if (!shared) {
    shared = createAndroidTestConsent();
    getConsentWidgetBridge().attach(TEST_RUN_CONSENT_KIND, shared);
  }
  return shared;
}
/** Test hook. */
export function setAndroidTestConsent(registry) { shared = registry; }
