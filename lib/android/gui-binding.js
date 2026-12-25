/**
 * Which app package a chat may read through the GUI on a device.
 *
 * A binding is published only after a managed deploy, preview or launch proved
 * that the package is in the foreground. It is isolated per workspace, chat,
 * serial and instance generation, lives in memory (a restart drops it) and
 * grants nothing by itself: access policy, lease and consent still apply.
 */

import path from 'node:path';
import { guiError } from '../gui-use/errors.js';

export const MAX_GUI_BINDINGS = 256;

const chatKey = (chatId) => String(chatId || '').trim().replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 128);

/** Devices without a managed instance generation (phones, external emulators) use 0. */
const generationKey = (generation) => (Number.isInteger(generation) ? generation : 0);

export function createGuiBindingRegistry({ maxBindings = MAX_GUI_BINDINGS } = {}) {
  /** @type {Map<string, { package: string, sha256: string | null, generation: number }>} */
  const bindings = new Map();
  /** Publish number of each binding, so that "revoked and bound again" differs from unchanged. */
  const revisions = new Map();
  let published = 0;
  /** @param {{ workspace?: string, chatId?: string, serial?: string }} input */
  const keyOf = ({ workspace, chatId, serial }) => {
    const chat = chatKey(chatId);
    if (!workspace || !chat || !serial) return null;
    return JSON.stringify([path.resolve(workspace), chat, String(serial)]);
  };
  return {
    /** @param {{ workspace?: string, chatId?: string, serial?: string, generation?: number | null, package: string, sha256?: string | null }} input */
    publish(input) {
      const key = keyOf(input);
      if (!key || !input.package) return false;
      bindings.delete(key);
      bindings.set(key, { package: input.package, sha256: input.sha256 || null, generation: generationKey(input.generation) });
      revisions.set(key, ++published);
      while (bindings.size > maxBindings) {
        const oldest = bindings.keys().next().value;
        bindings.delete(oldest);
        revisions.delete(oldest);
      }
      return true;
    },
    /** @param {{ workspace?: string, chatId?: string, serial?: string, generation?: number | null }} input */
    get(input) {
      const binding = bindings.get(keyOf(input) || '');
      if (!binding || binding.generation !== generationKey(input.generation)) return null;
      return { ...binding };
    },
    /** @param {{ workspace?: string, chatId?: string, serial?: string }} input */
    revoke(input) {
      revisions.delete(keyOf(input) || '');
      return bindings.delete(keyOf(input) || '');
    },
    /** @param {{ workspace?: string, chatId?: string, serial?: string }} input @returns {number} 0 without a binding */
    revision: (input) => revisions.get(keyOf(input) || '') || 0,
    size: () => bindings.size,
  };
}

/**
 * The gate every GUI read passes before touching the screen: a binding must
 * exist, and the unchanged access policy gets its package as `allowPackages`.
 * A policy refusal is passed on as is.
 * @param {{ bindings: ReturnType<typeof createGuiBindingRegistry>, policy: { check: Function } }} services
 * @param {{ workspace?: string, chatId?: string, serial: string, generation?: number | null }} request
 */
export async function checkGuiPackageAccess({ bindings, policy }, request) {
  const binding = bindings.get(request);
  if (!binding) throw guiError('access-denied', { detail: 'no app is bound to this chat and device; run android_deploy, android_preview or android_launch first' });
  const access = await policy.check(request.serial, { workspace: request.workspace, allowPackages: [binding.package] });
  return { binding, access };
}

let shared = null;
/** Process-wide registry shared by the tools, the preview and the runner. */
export function getGuiBindingRegistry() {
  if (!shared) shared = createGuiBindingRegistry();
  return shared;
}
