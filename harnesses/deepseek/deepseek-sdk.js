/**
 * Optional loader for @deepseek-ai/dsh-sdk-client (optionalDependency).
 * Chat can run on other harnesses without this package installed.
 */

// The SDK is optional and its Node engine can be newer than the server's.
const SDK_PACKAGE = '@deepseek-ai/dsh-sdk-client';
/** @typedef {{ DeepSeekHarness: new (options: object) => { close(): Promise<void>, run(prompt: string, options: object): Promise<unknown> } }} DeepSeekSdk */
/** @type {Promise<DeepSeekSdk> | null} */
let sdkModulePromise = null;

/**
 * @returns {boolean}
 */
export function isDeepSeekSdkUnavailableError(err) {
  const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : '';
  return code === 'DEEPSEEK_SDK_UNAVAILABLE' || code === 'ERR_MODULE_NOT_FOUND';
}

/**
 * @param {unknown} [cause]
 * @returns {Error}
 */
export function createDeepSeekSdkUnavailableError(cause) {
  const error = Object.assign(new Error(
    'DeepSeek Harness SDK is not installed. Install optional dependency @deepseek-ai/dsh-sdk-client '
    + '(and @deepseek-ai/dsh), or create a chat with the OpenCode, OpenRouter, CodeBuddy, or Cursor SDK harness.',
  ), { code: 'DEEPSEEK_SDK_UNAVAILABLE' });
  if (cause) error.cause = cause;
  return error;
}

/**
 * @returns {Promise<DeepSeekSdk>}
 */
export async function loadDeepSeekSdk() {
  if (!sdkModulePromise) {
    sdkModulePromise = import(SDK_PACKAGE).catch((err) => {
      sdkModulePromise = null;
      throw createDeepSeekSdkUnavailableError(err);
    });
  }
  return sdkModulePromise;
}

/**
 * @returns {Promise<boolean>}
 */
export async function isDeepSeekSdkAvailable() {
  try {
    await loadDeepSeekSdk();
    return true;
  } catch (err) {
    if (isDeepSeekSdkUnavailableError(err)) return false;
    return false;
  }
}
