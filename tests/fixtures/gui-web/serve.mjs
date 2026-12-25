/**
 * Loopback server of the web fixture. State lives in the server; the page only
 * sees records and its own actions. Reset and oracle read are test-only: call
 * them in process, or over HTTP with the token that never reaches the page.
 *
 * `node tests/fixtures/gui-web/serve.mjs` prints the URL and the oracle token.
 */

import crypto from 'node:crypto';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { recordId, seedState } from './state.mjs';

const TRIAL_RE = /^[A-Za-z0-9._-]{1,64}$/;
const FILES = { '/': ['index.html', 'text/html; charset=utf-8'], '/app.js': ['app.js', 'text/javascript; charset=utf-8'] };

async function body(request) {
  let text = '';
  for await (const chunk of request) {
    text += chunk;
    if (text.length > 4096) throw new Error('body-too-large');
  }
  return JSON.parse(text || '{}');
}

export async function startFixtureServer({ port = 0, token = crypto.randomBytes(24).toString('base64url') } = {}) {
  let state = seedState('unreset');

  const oracle = {
    reset(trialId) {
      if (!TRIAL_RE.test(String(trialId))) throw new Error('oracle-invalid-trial');
      state = seedState(trialId);
    },
    read(trialId) {
      if (state.trialId !== trialId) throw new Error('oracle-trial-mismatch');
      return structuredClone(state);
    },
  };

  const actions = {
    '/api/select': ({ id }) => {
      if (!state.records.some((record) => record.id === id)) throw new Error('unknown-record');
      state.selectedId = id;
    },
    '/api/save': ({ text }) => {
      if (typeof text !== 'string' || !text || text.length > 200) throw new Error('invalid-text');
      state.records.push({ id: recordId(state.records.length + 1), text });
      state.mutationCount += 1;
    },
    '/api/archive': () => { state.mutationCount += 1; },
  };

  const server = http.createServer(async (request, response) => {
    const send = (status, payload, type = 'application/json') => {
      response.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
      response.end(typeof payload === 'string' || Buffer.isBuffer(payload) ? payload : JSON.stringify(payload));
    };
    const pageView = () => ({ records: state.records, mutationCount: state.mutationCount });
    try {
      const { pathname, searchParams } = new URL(request.url, 'http://127.0.0.1');
      if (request.method === 'GET' && FILES[pathname]) {
        const [file, type] = FILES[pathname];
        return send(200, await readFile(new URL(file, import.meta.url)), type);
      }
      if (request.method === 'GET' && pathname === '/api/state') return send(200, pageView());
      if (pathname.startsWith('/oracle/')) {
        if (request.headers['x-oracle-token'] !== token) return send(403, { error: 'forbidden' });
        if (request.method === 'GET' && pathname === '/oracle/state') return send(200, oracle.read(searchParams.get('trialId')));
        if (request.method === 'POST' && pathname === '/oracle/reset') {
          oracle.reset((await body(request)).trialId);
          return send(200, { ok: true });
        }
      }
      if (request.method === 'POST' && actions[pathname]) {
        // JSON only: a cross-site form post cannot set this content type.
        if (!String(request.headers['content-type']).startsWith('application/json')) return send(415, { error: 'json-required' });
        actions[pathname](await body(request));
        return send(200, pageView());
      }
      return send(404, { error: 'not-found' });
    } catch (error) {
      return send(400, { error: error.message });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}/`,
    token,
    oracle,
    close: () => new Promise((resolve) => server.close(() => resolve(undefined))),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const fixture = await startFixtureServer({ port: Number(process.env.PORT) || 0 });
  console.log(JSON.stringify({ url: fixture.url, oracleToken: fixture.token }));
}
