import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

const devices = await import('../lib/companion/companion-devices.js');
const { handleAssistantLiveConnection, buildAssistantLiveSetup, parseLiveStart } = await import('../lib/assistant/assistant-live.js');

class Socket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  sent = [];
  send(data) { this.sent.push(Buffer.isBuffer(data) ? data : JSON.parse(data)); }
  close(code, reason) { if (this.readyState === 3) return; this.readyState = 3; this.closed = { code, reason }; this.emit('close', code, reason); }
  json(value) { this.emit('message', Buffer.from(JSON.stringify(value)), false); }
}

function phone(assistant = { profileIds: [''] }) {
  const { code } = devices.createCompanionPairingCode({ assistant });
  return devices.pairCompanionDevice({ code, name: 'Phone' });
}

const tool = { name: 'shopping_list', description: 'd', inputSchema: { type: 'object' } };

function talk(token, deps = {}) {
  const client = new Socket();
  const google = new Socket();
  const usage = [];
  handleAssistantLiveConnection(/** @type {any} */ (client), /** @type {any} */ ({ headers: { authorization: `Bearer ${token}` } }), {
    apiKey: 'key', connect: () => /** @type {any} */ (google), recordUsage: (row) => usage.push(row), ...deps,
  });
  return { client, google, usage };
}

function started(token, deps) {
  const call = talk(token, deps);
  call.client.json({ type: 'start', system: 'S', messages: [{ role: 'user', content: 'before' }], tools: [tool] });
  call.google.emit('open');
  call.google.json({ setupComplete: {} });
  return call;
}

test('only an assistant phone may talk, one conversation at a time', () => {
  assert.equal(talk('wrong').client.closed.code, 4401);
  assert.equal(talk(phone(null).token).client.closed.code, 4401);
  const { token } = phone();
  const first = started(token);
  assert.equal(talk(token).client.sent[0].code, 'assistant-busy');
  first.client.close();
  assert.equal(first.google.readyState, 3);
  const again = started(token);
  assert.deepEqual(again.client.sent, [{ type: 'ready' }]);
  again.client.close();
  assert.equal(talk(token, { apiKey: '' }).client.sent[0].code, 'voice-not-configured');
});

test('sound goes both ways, words and an interruption reach the phone', () => {
  const { client, google, usage } = started(phone().token);
  const setup = google.sent[0].setup;
  assert.ok(setup.systemInstruction.parts[0].text.includes('before'));
  assert.equal(setup.tools[0].functionDeclarations[0].name, 'shopping_list');
  client.emit('message', Buffer.from([1, 2]), true);
  assert.equal(google.sent[1].realtimeInput.audio.data, 'AQI=');
  google.json({ serverContent: { inputTranscription: { text: 'Hej' } } });
  google.json({ serverContent: { modelTurn: { parts: [{ inlineData: { data: 'AwQ=' } }] }, outputTranscription: { text: 'Cześć' } } });
  google.json({ serverContent: { interrupted: true } });
  google.json({ serverContent: { turnComplete: true }, usageMetadata: { promptTokenCount: 5, responseTokenCount: 7, totalTokenCount: 12, promptTokensDetails: [{ modality: 'AUDIO', tokenCount: 5 }], responseTokensDetails: [{ modality: 'AUDIO', tokenCount: 7 }] } });
  assert.deepEqual(client.sent.slice(1), [
    { type: 'heard', delta: 'Hej' }, Buffer.from([3, 4]), { type: 'said', delta: 'Cześć' }, { type: 'interrupted' }, { type: 'turnEnd' },
  ]);
  google.json({ usageMetadata: { promptTokensDetails: [{ modality: 'AUDIO', tokenCount: 12 }, { modality: 'TEXT', tokenCount: 9 }], cacheTokensDetails: [{ modality: 'TEXT', tokenCount: 4 }], responseTokensDetails: [{ modality: 'AUDIO', tokenCount: 3 }], thoughtsTokenCount: 2 } });
  assert.equal(usage[0].model, 'gemini-live-1');
  // Every turn is billed in full, not as the difference from the turn before.
  assert.deepEqual(usage.map(({ tokens: t }) => [t.audioInput, t.textInput, t.cachedInput, t.audioOutput, t.textOutput]), [[5, 0, 0, 7, 0], [12, 5, 4, 3, 2]]);
  client.close();
});

test('the remembered sound is limited whatever the size of the instructions', () => {
  const windowOf = (system) => buildAssistantLiveSetup({ system, messages: [], tools: [] }).setup.contextWindowCompression;
  const [small, large] = [windowOf(''), windowOf('x'.repeat(30_000))];
  assert.equal(large.triggerTokens - small.triggerTokens, 10_000);
  for (const { triggerTokens, slidingWindow } of [small, large]) assert.equal(triggerTokens - slidingWindow.targetTokens, 7_000);
});

test('a tool runs on the phone once; an unknown or cancelled one does not', () => {
  const { client, google } = started(phone().token);
  google.json({ toolCall: { functionCalls: [{ id: '1', name: 'shopping_list', args: { q: 1 } }, { id: '2', name: 'other', args: {} }, { id: '3', name: 'shopping_list' }] } });
  assert.deepEqual(client.sent[1], { type: 'tool', callId: '1', name: 'shopping_list', arguments: { q: 1 } });
  google.json({ toolCallCancellation: { ids: ['3', '9'] } });
  assert.deepEqual(client.sent.at(-1), { type: 'toolCancel', callIds: ['3'] });
  for (const callId of ['1', '1', '3', '2']) client.json({ type: 'toolResult', callId, result: 'milk' });
  const answers = google.sent.slice(1).map((row) => row.toolResponse.functionResponses[0]);
  assert.deepEqual(answers.map((row) => [row.id, row.response.result]), [['2', 'Unknown tool'], ['1', 'milk']]);
  client.close();
});

test('the phone learns the kind of a refusal, not the text of Google', () => {
  for (const [reason, code] of [['Your project 123 has exceeded its monthly spending cap', 'voice-budget'], ['secret detail', 'voice-failed']]) {
    const { client, google } = started(phone().token);
    google.close(1011, reason);
    assert.deepEqual(client.sent.at(-1), { type: 'error', code });
    assert.equal(client.closed.reason, code);
  }
});

test('a forgotten conversation and a phone taken away end', async () => {
  const idle = started(phone().token, { idleMs: 20 });
  await new Promise((resolve) => { idle.client.once('close', resolve); });
  assert.equal(idle.client.sent.at(-1).code, 'voice-idle');
  const { token, device } = phone();
  const revoked = started(token, { idleMs: 20 });
  devices.revokeCompanionDevice(device.id);
  await new Promise((resolve) => { revoked.client.once('close', resolve); });
  assert.equal(revoked.client.sent.at(-1).code, 'voice-failed');
});

test('a malformed start is refused before Google is called', () => {
  let asked = 0;
  const { client } = talk(phone().token, { connect: () => { asked += 1; return new Socket(); } });
  client.json({ type: 'start', tools: [{ name: 'a b' }] });
  assert.equal(client.sent[0].code, 'invalid-request');
  assert.equal(asked, 0);
  assert.equal(parseLiveStart({ type: 'other' }), null);
  assert.equal(buildAssistantLiveSetup(/** @type {any} */ (parseLiveStart({ type: 'start' }))).setup.tools, undefined);
});
