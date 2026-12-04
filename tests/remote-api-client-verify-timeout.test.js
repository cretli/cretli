/**
 * A full verify catalog can outlast the bridge budget while the run continues
 * on the server: the bridge answers "still running" with the next step instead
 * of an opaque "request timed out" error. Other tools keep failing loudly.
 */
import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { CretliApiClient } from '../lib/remote-api-client.js';

test('delegation_verify bridge timeout returns a still-running result; other tools still throw', async () => {
  const original = http.ClientRequest.prototype.setTimeout;
  // Shrink every budget so the hanging bridge call times out at once.
  http.ClientRequest.prototype.setTimeout = function patched(_ms, ...rest) {
    return original.call(this, this.path === '/api/mcp/bridge/call' ? 50 : 5000, ...rest);
  };
  const server = http.createServer((req, res) => {
    req.resume();
    if (req.url === '/api/login') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'cr_session=t; Path=/' });
      res.end(JSON.stringify({ ok: true, csrfToken: 'c' }));
    }
    // Bridge calls never answer.
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const client = new CretliApiClient({ baseUrl: `http://127.0.0.1:${server.address().port}`, password: 'good' });
  try {
    const result = await client.callMcpBridgeTool('mcp__cretli_builtincretl__delegation_verify', { delegation_id: 'job-1' });
    assert.equal(result.isError, false);
    assert.equal(result.structuredContent.verify_result.status, 'running');
    assert.equal(result.structuredContent.delegation_id, 'job-1');
    assert.match(result.content[0].text, /Call delegation_verify again/);
    await assert.rejects(
      client.callMcpBridgeTool('mcp__cretli_builtincretl__delegation_show', {}),
      /request timed out/,
    );
  } finally {
    http.ClientRequest.prototype.setTimeout = original;
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});
