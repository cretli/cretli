import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';

let installed = true;
try { import.meta.resolve('@deepseek-ai/dsh-web-fetch-http'); } catch { installed = false; }

test('DSH checks each destination and keeps bounded same-origin redirects', { skip: !installed }, async (t) => {
  const { createPinnedProvider } = await import('../dsh-runtime-plugin.js');
  const provider = createPinnedProvider();
  const server = createServer((req, res) => {
    if (req.url === '/') res.writeHead(302, { location: '/ok' });
    else if (req.url === '/external') res.writeHead(302, { location: 'https://example.com' });
    else res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('local fixture');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = `http://localhost:${server.address().port}`;
  assert.equal((await provider.fetch({ url: base })).body.content, 'local fixture');
  await assert.rejects(provider.fetch({ url: base + '/external' }), /cross-origin/);
  await assert.rejects(provider.fetch({ url: 'http://0.0.0.0/' }), /blocked address/);
});
