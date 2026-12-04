import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createFakeProvider, embedChunks, getProvider, hashVector, installFetchGuard, loadedProviderModules, LOCAL_ALLOWED_HOSTS,
} from '../scripts/repo-map/embed.mjs';

const chunk = (text) => ({ text, hash: `h-${text}` });

test('embedChunks reuses the cache: second run calls the provider 0 times, one changed chunk 1 time', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'repo-map-embed-'));
  try {
    const chunks = ['alpha beta', 'gamma delta', 'alpha beta'].map(chunk);
    const first = createFakeProvider();
    const r1 = await embedChunks(chunks, first, { cacheDir: dir });
    assert.equal(first.calls, 1);
    assert.equal(r1.computed, 2);
    assert.equal(r1.vectors.length, 3);

    const second = createFakeProvider();
    const r2 = await embedChunks(chunks, second, { cacheDir: dir });
    assert.equal(second.calls, 0);
    assert.equal(r2.cached, 3);
    assert.ok(Array.from(r2.vectors[0]).every((x, k) => Math.abs(x - r1.vectors[0][k]) < 1e-5));

    const third = createFakeProvider();
    const r3 = await embedChunks([...chunks.slice(0, 2), chunk('epsilon')], third, { cacheDir: dir });
    assert.equal(third.calls, 1);
    assert.equal(r3.computed, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the fake provider never touches the network and voyage is not loaded by default', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'repo-map-embed-'));
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    throw new Error('network');
  };
  try {
    const provider = await getProvider('fake');
    await embedChunks([chunk('one'), chunk('two')], provider, { cacheDir: dir });
    assert.equal(fetchCalls, 0);
    assert.equal(loadedProviderModules.has('voyage'), false);
    await assert.rejects(getProvider('nope'), /Unknown provider/);
  } finally {
    globalThis.fetch = originalFetch;
    await rm(dir, { recursive: true, force: true });
  }
});

test('the local provider fetch guard only lets Hugging Face model downloads through', async () => {
  const target = { fetch: async (input) => `ok:${typeof input === 'string' ? input : input.url}` };
  const restore = installFetchGuard(LOCAL_ALLOWED_HOSTS, target);
  try {
    assert.equal(await target.fetch('https://huggingface.co/jinaai/model/resolve/main/onnx/model.onnx'), 'ok:https://huggingface.co/jinaai/model/resolve/main/onnx/model.onnx');
    assert.match(await target.fetch('https://cas-bridge.xethub.hf.co/x'), /^ok:/);
    await assert.rejects(target.fetch('https://api.voyageai.com/v1/embeddings'), /blocked network request to api\.voyageai\.com/);
    await assert.rejects(target.fetch('https://evilhuggingface.co/x'), /blocked/);
  } finally {
    restore();
  }
  assert.match(await target.fetch('https://example.com'), /^ok:/);
});

test('hashVector is deterministic and unit length', () => {
  const a = hashVector('const total = items.reduce(sum)');
  const b = hashVector('const total = items.reduce(sum)');
  assert.deepEqual(Array.from(a), Array.from(b));
  const norm = Math.sqrt(a.reduce((s, x) => s + x * x, 0));
  assert.ok(Math.abs(norm - 1) < 1e-6);
});

test('a torn last cache line does not glue onto the next record', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'repo-map-embed-'));
  try {
    await embedChunks([chunk('one'), chunk('two')], createFakeProvider(), { cacheDir: dir });
    const [name] = await readdir(dir);
    const file = path.join(dir, name);
    const text = await readFile(file, 'utf8');
    await writeFile(file, text.slice(0, -20)); // interrupted write: last record torn, no trailing newline
    const resumed = createFakeProvider();
    await embedChunks([chunk('one'), chunk('two'), chunk('three')], resumed, { cacheDir: dir });
    assert.equal(resumed.calls, 1);
    const again = createFakeProvider();
    const r = await embedChunks([chunk('one'), chunk('two'), chunk('three')], again, { cacheDir: dir });
    assert.equal(again.calls, 0, 'records written after the torn line must be readable');
    assert.equal(r.cached, 3);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the fetch guard checks every redirect hop', async () => {
  const hops = [];
  const target = {
    fetch: async (input, init) => {
      const url = String(input);
      hops.push([url, init?.redirect]);
      if (url.endsWith('/to-evil')) return new Response(null, { status: 302, headers: { location: 'https://evil.example/x' } });
      if (url.endsWith('/to-cdn')) return new Response(null, { status: 302, headers: { location: 'https://cas-bridge.xethub.hf.co/blob' } });
      return new Response('ok', { status: 200 });
    },
  };
  const restore = installFetchGuard(LOCAL_ALLOWED_HOSTS, target);
  try {
    await assert.rejects(target.fetch('https://huggingface.co/to-evil'), /blocked network request to evil\.example/);
    const res = await target.fetch('https://huggingface.co/to-cdn');
    assert.equal(await res.text(), 'ok');
    assert.deepEqual(hops.slice(-2), [['https://huggingface.co/to-cdn', 'manual'], ['https://cas-bridge.xethub.hf.co/blob', 'manual']]);
  } finally {
    restore();
  }
});
