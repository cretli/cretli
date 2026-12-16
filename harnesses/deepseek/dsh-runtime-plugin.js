/**
 * Cordis overlay for Cretli's DeepSeek Harness SDK profile.
 * Hides read_image on text-only models and replaces public-only web_fetch
 * with a LAN-friendly resolver (still pinned, still no link-local).
 */

import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { createRequire } from 'node:module';
import { isAllowedDshFetchIp } from './dsh-fetch-policy.js';
import { isDeepSeekVisionModel } from './deepseek-model-ids.js';

// Loaded by DSH only. Resolve its own transport, even with nested optional dependencies.
const httpPackage = '@deepseek-ai/dsh-web-fetch-http';
const webPackage = '@deepseek-ai/dsh-web';
const { DEFAULT_USER_AGENT, HttpFetchProvider } = await import(httpPackage);
const { WebError } = await import(webPackage);
const sdkRequire = createRequire(import.meta.resolve(httpPackage));
const transport = sdkRequire('undici');

export const name = 'cretli-dsh-runtime';
export const inject = ['web', 'agents'];

const FETCH_LIMITS = Object.freeze({
  maxResponseBytes: 5_000_000,
  maxBodyChars: 100_000,
  timeoutMs: 30_000,
  maxRedirects: 5,
  userAgent: DEFAULT_USER_AGENT,
});

/**
 * @param {string} hostname
 * @returns {string}
 */
function stripIpv6Brackets(hostname) {
  if (hostname.startsWith('[') && hostname.endsWith(']')) return hostname.slice(1, -1);
  return hostname;
}

/**
 * @param {Promise<unknown>} promise
 * @param {AbortSignal} signal
 * @returns {Promise<any>}
 */
function raceWithSignal(promise, signal) {
  const abortError = () => new Error('web fetch aborted during hostname resolution', { cause: signal.reason });
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const abort = () => {
      reject(abortError());
    };
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', abort);
    });
  });
}

/**
 * @param {string} hostname
 * @param {AbortSignal} signal
 * @returns {Promise<Array<{ address: string, family: 4 | 6 }>>}
 */
export async function resolveDshFetchAddresses(hostname, signal) {
  const unbracketed = stripIpv6Brackets(hostname);
  const literalFamily = isIP(unbracketed);
  const resolved = literalFamily === 0
    ? await raceWithSignal(lookup(unbracketed, { all: true, order: 'verbatim' }), signal)
    : [{ address: unbracketed, family: literalFamily }];
  if (!Array.isArray(resolved) || resolved.length === 0) {
    throw new WebError(`hostname "${hostname}" resolved to no addresses`, 'WEB_PROVIDER_ERROR');
  }
  /** @type {Array<{ address: string, family: 4 | 6 }>} */
  const addresses = [];
  for (const entry of resolved) {
    if ((entry.family !== 4 && entry.family !== 6) || isIP(entry.address) !== entry.family) {
      throw new WebError(`hostname "${hostname}" resolved to an invalid IP address`, 'WEB_PROVIDER_ERROR');
    }
    if (!isAllowedDshFetchIp(entry.address)) {
      throw new WebError(`URL hostname "${hostname}" resolves to a blocked address`, 'WEB_BLOCKED_URL');
    }
    addresses.push({ address: entry.address, family: entry.family });
  }
  return addresses;
}

/**
 * DSH 0.3.0-rc.1 removed the constructor's resolver callback. Adapt its per-hop
 * transport, keeping the SDK's URL, redirect, timeout, MIME and size checks.
 * Fail closed on incompatible releases instead of silently using global fetch.
 */
export function createPinnedProvider() {
  const provider = new HttpFetchProvider(FETCH_LIMITS);
  if (sdkRequire('@deepseek-ai/dsh-web-fetch-http/package.json').version !== '0.3.0-rc.1' || typeof provider.requestOnce !== 'function') throw new Error('Unsupported DSH HTTP transport');
  provider.requestOnce = async (url, signal) => {
    const addresses = await resolveDshFetchAddresses(url.hostname, signal);
    const dispatcher = new transport.Agent({
      connect: {
        lookup(_hostname, options, done) {
          if (options.all) return done(null, addresses);
          const address = addresses.find((a) => !options.family || a.family === options.family);
          if (!address) return done(new Error('No matching address family'));
          done(null, address.address, address.family);
        },
      },
    });
    try {
      return await transport.fetch(url, {
        dispatcher, signal, redirect: 'manual',
        headers: { 'user-agent': FETCH_LIMITS.userAgent, accept: 'text/html,application/xhtml+xml,text/*;q=0.9,application/json;q=0.8' },
      });
    } finally {
      // Graceful close drains the response body asynchronously.
      void dispatcher.close().catch(() => {});
    }
  };
  return provider;
}

/**
 * @param {any} ctx
 */
export function apply(ctx) {
  ctx.web.registerFetchProvider(createPinnedProvider());
  ctx.on('agent/created', ({ agent }) => {
    if (!agent?.ctx?.tools || typeof agent.ctx.tools.restrict !== 'function') return;
    if (isDeepSeekVisionModel(agent.options?.model)) return;
    try {
      agent.ctx.tools.restrict({ deny: ['read_image'] });
    } catch {
      // read_image is absent when attachments are not mounted
    }
  });
}
