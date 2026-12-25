/** The settled Google Play card follows the approved action: stored progress and the tile parts. */
import './helpers/isolated-data-dir.js';
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gradleStage } from '../lib/android/play/build.js';
import { createChatWidgetStore } from '../lib/chat-widgets/store.js';
import { createConsentWidgetBridge } from '../lib/chat-widgets/types/consent.js';
import { playTileView } from '../app_front/features/chat/widgets/consent/consentWidgetModel.js';

const dirs = [];
afterEach(() => { while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true }); });

function setup() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-widget-play-'));
  dirs.push(dataDir);
  const store = createChatWidgetStore({ dataDir });
  const bridge = createConsentWidgetBridge({ getStore: () => store, appendHistory: async () => {}, warn: () => {} });
  let observer = () => {};
  let running = true;
  bridge.attach('play_release', { observe: (fn) => { observer = fn; return () => {}; }, isRunning: () => running });
  const emit = (event) => observer({ id: 'req-1', chatId: 'chat-1', ...event });
  emit({ type: 'create' });
  emit({ type: 'settle', outcome: 'approve', entry: { action: 'prepare', packageName: 'com.example.app', versionCode: 99, track: 'internal' } });
  return { bridge, store, emit, item: () => store.list('chat-1')[0], stop: () => { running = false; } };
}

describe('Google Play card result', () => {
  it('records running and then the failure without changing the human decision', () => {
    const f = setup();
    f.emit({ type: 'result', result: 'running' });
    assert.equal(playTileView(f.item()).result, 'running');
    f.emit({ type: 'result', result: 'failed', error: 'release-check-failed' });
    assert.equal(f.item().resolution.decision, 'approve');
    const view = playTileView(f.item());
    assert.deepEqual([view.action, view.result, view.tone, view.error], ['prepare', 'failed', 'error', 'release-check-failed']);
    assert.deepEqual(view.facts.map((fact) => [fact.text, fact.track]), [['com.example.app', false], ['versionCode 99', false], ['internal', true]]);
  });

  it('names the failed step from the Gradle output and nothing else', () => {
    assert.equal(gradleStage("* What went wrong:\nExecution failed for task ':app:testReleaseUnitTest'."), 'tests');
    assert.equal(gradleStage("Execution failed for task ':app:lintRelease'."), 'lint');
    assert.equal(gradleStage("Execution failed for task ':app:compileReleaseKotlin'."), 'bundle');
    assert.equal(gradleStage('secret output'), 'build');
    const f = setup();
    f.emit({ type: 'result', result: 'failed', error: 'release-check-failed', stage: 'tests' });
    assert.equal(playTileView(f.item()).stage, 'tests');
  });

  it('drops a stored "running" that no run backs any more', () => {
    const f = setup();
    f.emit({ type: 'result', result: 'running' });
    assert.equal(f.bridge.enrich(f.item(), f.store).resolution.result, 'running');
    f.stop();
    assert.equal(f.bridge.enrich(f.item(), f.store).resolution.result, undefined);
  });

  it('reads the automatic audit and result lines', () => {
    const card = (summary) => playTileView({ type: 'consent', props: { kind: 'play_release' }, resolution: { summary } });
    assert.equal(card('Auto note — submit — com.example.app').note, 'Auto note');
    assert.deepEqual(card('prepare — done — com.example.app').facts.map((fact) => fact.text), ['com.example.app']);
    assert.equal(card('something else'), null);
  });
});
