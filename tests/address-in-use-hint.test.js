import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addressInUseHint } from '../lib/net-env/address-in-use-hint.js';

const wsl = '6.6.114.1-microsoft-standard-WSL2';

test('mirrored WSL explains a port held by a Windows portproxy rule', () => {
  const hint = addressInUseHint(3011, { release: wsl, readMode: () => 'mirrored\n' });
  assert.match(hint, /mirrored/);
  assert.match(hint, /netsh interface portproxy delete v4tov4 listenport=3011 listenaddress=0\.0\.0\.0/);
});

test('no hint in NAT mode, outside WSL, or when wslinfo fails', () => {
  assert.equal(addressInUseHint(3011, { release: wsl, readMode: () => 'nat' }), null);
  assert.equal(addressInUseHint(3011, { release: '6.8.0-generic', readMode: () => 'mirrored' }), null);
  assert.equal(addressInUseHint(3011, { release: wsl, readMode: () => { throw new Error('ENOENT'); } }), null);
});
