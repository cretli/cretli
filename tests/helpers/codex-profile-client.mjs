#!/usr/bin/env node
/** Offline app-server fixture; it never contacts an inference service. */
import { createInterface } from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
if (process.argv.includes('--version')) { console.log('codex-cli 0.160.0'); process.exit(0); }
const threadId = createHash('sha256').update(process.env.CODEX_HOME || '').digest('hex').slice(0, 20);
const send = value => process.stdout.write(`${JSON.stringify(value)}\n`);
if (process.argv.includes('exec')) {
  process.stdin.resume();
  process.stdin.on('end', () => {
    const outputIndex = process.argv.indexOf('-o');
    if (outputIndex >= 0) fs.writeFileSync(process.argv[outputIndex + 1], `title-${threadId}`);
    fs.writeFileSync(path.join(process.env.CODEX_HOME, 'models_cache.json'), JSON.stringify({ models: [{ slug: `model-${threadId}`, display_name: `model-${threadId}`, visibility: 'list' }] }));
    setTimeout(() => process.exit(0), 30);
  });
} else {
createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  if (!request.id) return;
  fs.appendFileSync(path.join(process.env.CODEX_HOME, 'mock-rpc.jsonl'), JSON.stringify({ method: request.method, home: process.env.CODEX_HOME, hostKey: process.env.OPENAI_API_KEY, threadId: request.params?.threadId }) + '\n');
  if (request.method === 'account/rateLimits/read') {
    send({ id: request.id, result: { rateLimits: { primary: { windowDurationMins: 300, usedPercent: 37 } } } });
  } else if (request.method === 'turn/start') {
    send({ id: request.id, result: { turn: { id: 'turn' } } });
    setTimeout(() => send({ method: 'turn/completed', params: { threadId, turn: { id: 'turn', status: 'completed' } } }), request.params.input?.[0]?.text?.includes('slow') ? 150 : 30);
  } else if (request.method === 'thread/resume' && request.params.threadId !== threadId) {
    send({ id: request.id, error: { message: 'foreign thread refused' } });
  } else {
    send({ id: request.id, result: request.method.startsWith('thread/') ? { thread: { id: threadId, turns: [] } } : {} });
  }
});

}
