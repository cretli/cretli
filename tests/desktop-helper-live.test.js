import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { windowsHelperEnv } from '../lib/desktop/windows-env.js';
import { launchDesktopHelper } from '../lib/desktop/service.js';

// Explicit opt-in: reads the unlocked Windows desktop in memory without saving frames or sending input.
test('Windows helper attaches outside the PowerShell host thread and captures consecutive frames', {
  skip: process.env.CRETLI_TEST_DESKTOP_LIVE !== '1',
  timeout: 20000,
}, async () => {
  const helper = launchDesktopHelper();
  try {
    assert.equal((await helper.call({ type: 'ping' })).ok, true);
    for (let i = 0; i < 3; i++) {
      // force: a still screen would otherwise answer `same` without an image.
      const reply = await helper.call({ type: 'frame', force: true });
      assert.equal(reply.ok, true);
      assert.ok(reply.cursorX >= 0 && reply.cursorX <= 1);
      assert.ok(reply.cursorY >= 0 && reply.cursorY <= 1);
      const bytes = Buffer.from(reply.jpeg, 'base64');
      assert.equal(bytes.subarray(0, 2).toString('hex'), 'ffd8');
      assert.equal(bytes.subarray(-2).toString('hex'), 'ffd9');
      assert.ok(bytes.length > 100);
    }
    const repeat = await helper.call({ type: 'frame' });
    assert.ok(repeat.same === true || repeat.jpeg, 'a frame is either unchanged or carries an image');
    assert.equal((await helper.call({ type: 'release' })).ok, true);
  } finally { helper.close(); }
});

// Separate opt-in: temporarily changes the real main monitor and verifies restoration on EOF.
test('Windows helper restores an actual temporary monitor mode on disconnect', {
  skip: process.env.CRETLI_TEST_DESKTOP_RESIZE !== '1', timeout: 45000,
}, async () => {
  const helper = launchDesktopHelper(); let before;
  try {
    const catalog = (await helper.call({ type: 'display-list' })).display;
    before = catalog.displays.find((d) => d.primary);
    assert.ok(before);
    const next = before.modes.find((m) => m.width === 1280 && m.height === 720) || before.modes.find((m) => m.width !== before.width || m.height !== before.height);
    assert.ok(next);
    const reply = await helper.call({ type: 'display-set', text: JSON.stringify({ target: 'primary', device: before.id, width: next.width, height: next.height }) });
    assert.equal(reply.display.selected, before.id);
    const changed = reply.display.displays.find((d) => d.id === before.id);
    assert.equal(changed.width, next.width); assert.equal(changed.height, next.height);
  } finally { await helper.close(); }
  const check = launchDesktopHelper();
  try {
    const after = (await check.call({ type: 'display-list' })).display.displays.find((d) => d.id === before.id);
    assert.equal(after.width, before.width); assert.equal(after.height, before.height);
  } finally { await check.close(); }
});


test('independent Windows watchdog restores the display after the owning helper is killed', {
  skip: process.env.CRETLI_TEST_DESKTOP_RESIZE !== '1', timeout: 45000,
}, async () => {
  const helper = launchDesktopHelper(); let before;
  try {
    const { pid } = await helper.call({ type: 'ping' });
    assert.ok(Number.isInteger(pid) && pid > 0);
    before = (await helper.call({ type: 'display-list' })).display.displays.find((d) => d.primary);
    const next = before.modes.find((m) => m.width === 1280 && m.height === 720);
    assert.ok(next);
    await helper.call({ type: 'display-set', text: JSON.stringify({ target: 'primary', device: before.id, width: next.width, height: next.height }) });
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Stop-Process -Id ${pid} -Force`], { env: windowsHelperEnv(), timeout: 10000, stdio: 'ignore' });
  } finally { await helper.close(); }
  const observer = launchDesktopHelper();
  try {
    let after;
    for (let attempt = 0; attempt < 10; attempt++) {
      after = (await observer.call({ type: 'display-list' })).display.displays.find((d) => d.id === before.id);
      if (after.width === before.width && after.height === before.height) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    assert.equal(after.width, before.width); assert.equal(after.height, before.height);
  } finally { await observer.close(); }
});
