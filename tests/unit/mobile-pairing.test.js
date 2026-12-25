import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test, { after } from 'node:test';
import { en } from '../../app_front/i18n/en.js';
import { pl } from '../../app_front/i18n/pl.js';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

// generated/strings.js is a gitignored build product, so it is replaced by its source dictionaries.
const hook = registerHooks({
  resolve(specifier, context, next) {
    return specifier === './generated/strings.js' ? { url: 'mobile-test:strings', shortCircuit: true } : next(specifier, context);
  },
  load(url, context, next) {
    return url === 'mobile-test:strings'
      ? { format: 'module', source: `export const strings = ${JSON.stringify({ en: en.mobile, pl: pl.mobile })};`, shortCircuit: true }
      : next(url, context);
  },
});
const saved = { document: globalThis.document, window: globalThis.window };
after(() => { hook.deregister(); Object.assign(globalThis, saved); });

test('bootstrap hides cancel during verification and names the saved certificate', async () => {
  const nodes = new Map();
  const node = (selector) => {
    if (!nodes.has(selector)) nodes.set(selector, { dataset: {}, addEventListener() {} });
    return nodes.get(selector);
  };
  globalThis.document = { documentElement: {}, querySelectorAll: () => [], querySelector: node };
  globalThis.window = new EventTarget();
  await import('../../mobile/bootstrap/bootstrap.js');
  const render = (detail) => window.dispatchEvent(new CustomEvent('cretli-mobile-state', { detail }));

  render({ status: 'pairInstall', pair: 'install', pairFile: 'cretli-ca (1).crt' });
  assert.equal(node('#pair-cancel').hidden, false);
  assert.equal(node('#pair-continue').hidden, false);
  assert.match(node('#status').textContent, /cretli-ca \(1\)\.crt$/);

  render({ status: 'pairInstall', pair: 'install', pairFile: '' });
  assert.doesNotMatch(node('#status').textContent, /\{file\}|undefined/);

  render({ status: 'pairVerifying', pair: 'verify', pairFile: 'cretli-ca.crt' });
  assert.equal(node('#pair-cancel').hidden, true);
  assert.equal(node('#pair-continue').hidden, true);
  assert.equal(node('#pair-scan').disabled, true);
  assert.equal(node('#pair-paste').disabled, true);

  render({ status: 'pairSaveFailed', pair: '' });
  assert.equal(node('#status').dataset.error, 'true');
  assert.ok([en, pl].some((dict) => dict.mobile.pairSaveFailed === node('#status').textContent));
});

test('Capacitor bridge logging is off because plugin calls carry the one-time code', () => {
  assert.equal(JSON.parse(read('mobile/capacitor.config.json')).loggingBehavior, 'none');
});

test('native pairing ignores user actions and late scanner callbacks while verifying', () => {
  const activity = read('mobile/android/app/src/main/java/com/cretli/mobile/MainActivity.java');
  assert.match(activity, /boolean pairLocked\(\) \{ return pairStep\.equals\("verify"\) \|\| isFinishing\(\) \|\| isDestroyed\(\); \}/);
  for (const name of ['pairScan()', 'pairSubmit(String raw)', 'pairContinue()', 'pairCancel()']) {
    const body = activity.split(`void ${name} {`)[1];
    assert.match(body, /^\s*if \(pairLocked\(\)\) return;/, name);
  }
  assert.equal(activity.match(/if \(token == pairToken && !pairLocked\(\)\)/g).length, 2);
  assert.match(activity, /pairStep = "verify";\s*main\.removeCallbacks\(pairExpiry\);/);
  assert.match(activity, /if \(notTrusted\) pairFail\("pairCaUntrusted"\)/);
  assert.match(activity, /SDK_INT >= 30\) \{ pairFail\("pairSaveFailed"\); return; \}[\s\S]*?pairStep = "install"/);
});
