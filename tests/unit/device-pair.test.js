import { ISOLATED_DATA_DIR } from '../helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import { createHash, X509Certificate } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import test, { after, beforeEach } from 'node:test';
import express from 'express';

const auth = await import('../../lib/auth.js');
const { BROWSER_AGENT_PAGE_HEADER, getBrowserAgentPageToken } = await import('../../lib/local-login.js');
const {
  DEVICE_PAIR_MAX_PENDING_CODES,
  DEVICE_PAIR_QR_PREFIX,
  DEVICE_PAIR_TTL_MS,
  __getPendingCodeEntriesForTest,
  __resetDevicePairCodesForTest,
  consumeDevicePairCode,
  createDevicePairCode,
  formatDevicePairQrPayload,
  parseDevicePairQrPayload,
} = await import('../../lib/device-pair-codes.js');
const {
  registerAuthRoutes,
  __resetAuthRateLimitForTest,
} = await import('../../lib/routes/auth-routes.js');
const {
  registerTlsSettingsRoutes,
  resolveCanonicalHttpsOriginForCertificate,
  selectPinnedCaFromChain,
} = await import('../../lib/routes/tls-settings-routes.js');
const {
  registerDevicePairRoutes,
  __resetDevicePairRateLimitsForTest,
} = await import('../../lib/routes/device-pair-routes.js');
const { installWidgetApiGate } = await import('../../lib/widget/widget-http.ts');
const companionDevices = await import('../../lib/companion/companion-devices.js');
const widgets = await import('../../lib/widget/widget-installations.ts');
const { mintMcpIntegrationToken } = await import('../../lib/mcp/mcp-integration-token.js');

const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-device-pair-certs-'));

function runOpenssl(args) {
  const res = spawnSync('openssl', args, { encoding: 'utf8' });
  assert.equal(res.status, 0, `openssl ${args.join(' ')} failed: ${res.stderr}`);
}

function makeCa(name) {
  const key = path.join(certDir, `${name}.key`);
  const cert = path.join(certDir, `${name}.pem`);
  runOpenssl([
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-keyout', key, '-out', cert, '-days', '3',
    '-subj', `/CN=${name}`,
    '-addext', 'basicConstraints=critical,CA:TRUE',
    '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
  ]);
  return { key, cert, pem: fs.readFileSync(cert, 'utf8'), x509: new X509Certificate(fs.readFileSync(cert, 'utf8')) };
}

function makeSignedCert(name, issuer, extContent) {
  const key = path.join(certDir, `${name}.key`);
  const csr = path.join(certDir, `${name}.csr`);
  const ext = path.join(certDir, `${name}.ext`);
  const cert = path.join(certDir, `${name}.pem`);
  runOpenssl([
    'req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-keyout', key, '-out', csr, '-subj', `/CN=${name}`,
  ]);
  fs.writeFileSync(ext, extContent);
  runOpenssl([
    'x509', '-req', '-in', csr,
    '-CA', issuer.cert, '-CAkey', issuer.key, '-CAcreateserial',
    '-out', cert, '-days', '3', '-extfile', ext,
  ]);
  return { key, cert, pem: fs.readFileSync(cert, 'utf8'), x509: new X509Certificate(fs.readFileSync(cert, 'utf8')) };
}

function makeSelfSignedCnOnly(name) {
  const key = path.join(certDir, `${name}.key`);
  const cert = path.join(certDir, `${name}.pem`);
  runOpenssl([
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-keyout', key, '-out', cert, '-days', '3',
    '-subj', `/CN=${name}`,
  ]);
  return { key, cert, pem: fs.readFileSync(cert, 'utf8'), x509: new X509Certificate(fs.readFileSync(cert, 'utf8')) };
}

const LEAF_SAN_EXT = 'basicConstraints=critical,CA:FALSE\nsubjectAltName=DNS:localhost,DNS:*.wild.test,DNS:foo*.part.test,IP:127.0.0.1,IP:192.0.2.10,IP:::1\n';
const CA_EXT = 'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n';
const NOT_CA_EXT = 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,keyCertSign,cRLSign\n';

const rootCa = makeCa('TestRootCA');
const unrelatedCa = makeCa('UnrelatedCA');
const intermediateCa = makeSignedCert('TestIntermediateCA', rootCa, CA_EXT);
const leafViaIntermediate = makeSignedCert('leaf-int', intermediateCa, LEAF_SAN_EXT);
const leafViaRoot = makeSignedCert('leaf-root', rootCa, LEAF_SAN_EXT);
const fakeIntermediate = makeSignedCert('FakeIntermediate', rootCa, NOT_CA_EXT);
const leafViaFakeIntermediate = makeSignedCert('leaf-fake-int', fakeIntermediate, LEAF_SAN_EXT);
const cnOnlyCert = makeSelfSignedCnOnly('localhost');
const cnOnlyViaRoot = makeSignedCert('localhost', rootCa, 'basicConstraints=critical,CA:FALSE\n');

const sha256DerHex = (x509) => createHash('sha256').update(x509.raw).digest('hex');

const chainLeafIntRoot = `${leafViaIntermediate.pem}\n${intermediateCa.pem}\n${rootCa.pem}`;
const chainLeafInt = `${leafViaIntermediate.pem}\n${intermediateCa.pem}`;
const chainLeafRoot = `${leafViaRoot.pem}\n${rootCa.pem}`;
const chainLeafRootWithKey = `${fs.readFileSync(rootCa.key, 'utf8')}\n${leafViaRoot.pem}\n${rootCa.pem}`;

auth.setPassword('device-pair-test-password');
const companionPairing = companionDevices.createCompanionPairingCode({ createdBy: 'owner' });
const companionPaired = companionDevices.pairCompanionDevice({ code: companionPairing.code, name: 'Test Phone' });
const widgetInstall = widgets.createWidgetInstallation({
  name: 'Pair Test Widget',
  workspaceFile: '/work/pair.code-workspace',
  workspaceFolder: '/work/pair',
  allowedOrigins: ['https://widget.example.test'],
  permissions: ['context'],
  enabled: true,
});
const widgetToken = widgets.createWidgetAccessToken({
  installationId: widgetInstall.id,
  origin: 'https://widget.example.test',
  pageSessionId: 'pair-page-1',
});
const mcpToken = mintMcpIntegrationToken({
  sessionId: 'mcp-s1',
  chatId: 'mcp-c1',
  workspaceFolder: '/work/pair',
  harness: 'claude',
  incarnation: 'i1',
});

beforeEach(() => {
  __resetDevicePairCodesForTest();
  __resetDevicePairRateLimitsForTest();
  __resetAuthRateLimitForTest();
});

after(() => {
  fs.rmSync(certDir, { recursive: true, force: true });
});

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function closeServer(server) {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(resolve));
}

function httpsReq(port, method, reqPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = https.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      rejectUnauthorized: false,
      agent: false,
      headers: {
        ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
        ...headers,
      },
    }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          text,
          json: () => JSON.parse(text),
        });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

function httpReq(port, method, reqPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      agent: false,
      headers: {
        ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
        ...headers,
      },
    }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          text,
          json: () => JSON.parse(text),
        });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

function makeOwnerHeaders() {
  const token = auth.createSession();
  const csrf = auth.getCsrfTokenForSessionToken(token);
  return {
    token,
    csrf,
    headers: {
      cookie: `${auth.AUTH_COOKIE_NAME}=${encodeURIComponent(token)}`,
      [auth.AUTH_CSRF_HEADER]: csrf,
    },
  };
}

function createHttpsStack({
  certPem = chainLeafRoot,
  keyPath = leafViaRoot.key,
  useWidgetGate = true,
  createSessionImpl,
  mintRateLimitMax,
  mintRateLimitWindowMs,
  now,
} = {}) {
  const keyFile = path.join(certDir, `live-${Math.random().toString(16).slice(2)}.key`);
  const certFile = path.join(certDir, `live-${Math.random().toString(16).slice(2)}.pem`);
  fs.copyFileSync(keyPath, keyFile);
  fs.writeFileSync(certFile, certPem);
  const keyPem = fs.readFileSync(keyFile, 'utf8');

  const app = express();
  app.use(express.json());
  app.use(auth.requireAuth);
  if (useWidgetGate) installWidgetApiGate(app);
  const server = https.createServer({ key: keyPem, cert: certPem }, app);
  registerTlsSettingsRoutes(app, { server, certificate: certPem, keyPath: keyFile, certPath: certFile });
  registerAuthRoutes(app, {
    useHttps: true,
    buildWidgetAuthorizationPayload: () => ({}),
    isWidgetAuthRequest: () => false,
    parseWidgetAuthParams: () => null,
    createSessionImpl,
  });
  registerDevicePairRoutes(app, {
    useHttps: true,
    mintRateLimitMax,
    mintRateLimitWindowMs,
    now,
  });
  return { app, server, keyFile, certFile };
}

test('store: 5-min TTL, SHA-256 hash only, timingSafeEqual single-use, and max 5 pending codes', () => {
  assert.equal(DEVICE_PAIR_TTL_MS, 5 * 60 * 1000);
  assert.equal(DEVICE_PAIR_MAX_PENDING_CODES, 5);

  const t0 = 1_700_000_000_000;
  const minted = [];
  for (let i = 0; i < 5; i += 1) {
    minted.push(createDevicePairCode({ createdBy: 'owner', now: t0 }));
  }
  assert.throws(() => createDevicePairCode({ createdBy: 'owner', now: t0 }), { code: 'tooManyCodes', status: 429 });

  const entries = __getPendingCodeEntriesForTest();
  assert.equal(entries.length, 5);
  for (const row of minted) {
    assert.match(row.code, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(Date.parse(row.expiresAt), t0 + DEVICE_PAIR_TTL_MS);
    const expectedHash = createHash('sha256').update(row.code).digest('hex');
    assert.ok(entries.some((e) => e.codeHash === expectedHash));
    assert.ok(entries.every((e) => !JSON.stringify(e).includes(row.code)), 'plaintext code must never be stored');
  }

  // Wrong code fails without dropping a valid entry.
  assert.deepEqual(consumeDevicePairCode('wrong-code', { now: t0 + 1 }), { ok: false, code: 'invalidCode' });
  // Consuming one frees a slot.
  assert.deepEqual(consumeDevicePairCode(minted[0].code, { now: t0 + 1 }), { ok: true, createdBy: 'owner' });
  assert.deepEqual(consumeDevicePairCode(minted[0].code, { now: t0 + 2 }), { ok: false, code: 'invalidCode' });
  const replacement = createDevicePairCode({ createdBy: 'owner', now: t0 + 3 });
  assert.ok(replacement.code);

  // Expiry at exactly TTL prunes pending entries and allows minting again.
  assert.deepEqual(consumeDevicePairCode(minted[1].code, { now: t0 + DEVICE_PAIR_TTL_MS }), { ok: false, code: 'invalidCode' });
  assert.equal(__getPendingCodeEntriesForTest().length, 1);
});

test('payload format and strict parser accept only canonical CRETLI:PAIR:1:<origin>|<caSha256Hex>|<code>', () => {
  const fp = sha256DerHex(rootCa.x509);
  const { code } = createDevicePairCode();
  const payload = formatDevicePairQrPayload({ origin: 'https://192.0.2.10:3011', caFingerprint: fp, code });
  assert.equal(payload, `${DEVICE_PAIR_QR_PREFIX}https://192.0.2.10:3011|${fp}|${code}`);
  assert.deepEqual(parseDevicePairQrPayload(payload), {
    origin: 'https://192.0.2.10:3011',
    caFingerprint: fp,
    code,
  });
  assert.deepEqual(parseDevicePairQrPayload(`${DEVICE_PAIR_QR_PREFIX}https://example.test|${fp}|${code}`), {
    origin: 'https://example.test',
    caFingerprint: fp,
    code,
  });

  const invalid = [
    null,
    '',
    payload.replace('CRETLI:PAIR:1:', 'CRETLI:PAIR:2:'),
    `${payload}|extra`,
    `${DEVICE_PAIR_QR_PREFIX}http://192.0.2.10:3011|${fp}|${code}`,
    `${DEVICE_PAIR_QR_PREFIX}https://192.0.2.10:3011/|${fp}|${code}`,
    `${DEVICE_PAIR_QR_PREFIX}https://192.0.2.10:3011/path|${fp}|${code}`,
    `${DEVICE_PAIR_QR_PREFIX}https://192.0.2.10:3011?q=1|${fp}|${code}`,
    `${DEVICE_PAIR_QR_PREFIX}https://192.0.2.10:3011#frag|${fp}|${code}`,
    `${DEVICE_PAIR_QR_PREFIX}https://u:p@192.0.2.10:3011|${fp}|${code}`,
    `${DEVICE_PAIR_QR_PREFIX}https://example.test:443|${fp}|${code}`,
    `${DEVICE_PAIR_QR_PREFIX}https://EXAMPLE.TEST|${fp}|${code}`,
    `${DEVICE_PAIR_QR_PREFIX}https://192.0.2.10:3011|${fp.toUpperCase()}|${code}`,
    `${DEVICE_PAIR_QR_PREFIX}https://192.0.2.10:3011|${fp.slice(0, 63)}|${code}`,
    `${DEVICE_PAIR_QR_PREFIX}https://192.0.2.10:3011|${fp}|short`,
    `${payload}\n`,
  ];
  for (const candidate of invalid) {
    assert.equal(parseDevicePairQrPayload(candidate), null, `should reject ${String(candidate)}`);
  }
});

test('CA selection walks verified CA:TRUE links and rejects leaf-only, unrelated, or non-CA chains', () => {
  // Leaf + intermediate + root -> root
  const full = selectPinnedCaFromChain(chainLeafIntRoot);
  assert.ok(full);
  assert.equal(full.caFingerprint, sha256DerHex(rootCa.x509));
  assert.equal(sha256DerHex(new X509Certificate(full.caPem)), sha256DerHex(rootCa.x509));

  // Leaf + intermediate -> intermediate
  const partial = selectPinnedCaFromChain(chainLeafInt);
  assert.ok(partial);
  assert.equal(partial.caFingerprint, sha256DerHex(intermediateCa.x509));

  // Leaf + root -> root
  const direct = selectPinnedCaFromChain(chainLeafRoot);
  assert.ok(direct);
  assert.equal(direct.caFingerprint, sha256DerHex(rootCa.x509));

  // Leaf + intermediate + unrelated CA -> stops at verified intermediate
  const withTrailingUnrelated = selectPinnedCaFromChain(`${leafViaIntermediate.pem}\n${intermediateCa.pem}\n${unrelatedCa.pem}`);
  assert.ok(withTrailingUnrelated);
  assert.equal(withTrailingUnrelated.caFingerprint, sha256DerHex(intermediateCa.x509));

  // Leaf only, unrelated CA only, or intermediate lacking CA:TRUE -> null (409 noCaInChain)
  assert.equal(selectPinnedCaFromChain(leafViaRoot.pem), null);
  assert.equal(selectPinnedCaFromChain(cnOnlyCert.pem), null);
  assert.equal(selectPinnedCaFromChain(`${leafViaRoot.pem}\n${unrelatedCa.pem}`), null);
  assert.equal(selectPinnedCaFromChain(`${leafViaFakeIntermediate.pem}\n${fakeIntermediate.pem}\n${rootCa.pem}`), null);

  // Embedded private key block is never included in caPem.
  const stripped = selectPinnedCaFromChain(chainLeafRootWithKey);
  assert.ok(stripped);
  assert.doesNotMatch(stripped.caPem, /PRIVATE KEY/);
});

test('SAN origin validation handles DNS, single-level wildcard, IPv4, IPv6, and rejects CN fallback', () => {
  assert.deepEqual(
    resolveCanonicalHttpsOriginForCertificate(leafViaRoot.x509, 'localhost:3011'),
    { ok: true, origin: 'https://localhost:3011', host: 'localhost' },
  );
  assert.deepEqual(
    resolveCanonicalHttpsOriginForCertificate(leafViaRoot.x509, 'sub.wild.test:3011'),
    { ok: true, origin: 'https://sub.wild.test:3011', host: 'sub.wild.test' },
  );
  assert.deepEqual(
    resolveCanonicalHttpsOriginForCertificate(leafViaRoot.x509, '192.0.2.10:3011'),
    { ok: true, origin: 'https://192.0.2.10:3011', host: '192.0.2.10' },
  );
  assert.deepEqual(
    resolveCanonicalHttpsOriginForCertificate(leafViaRoot.x509, '[::1]:3011'),
    { ok: true, origin: 'https://[::1]:3011', host: '::1' },
  );
  assert.deepEqual(
    resolveCanonicalHttpsOriginForCertificate(leafViaRoot.x509, 'localhost:443'),
    { ok: true, origin: 'https://localhost', host: 'localhost' },
  );

  for (const badHost of [
    'other.test:3011',
    'a.b.wild.test:3011',
    'wild.test:3011',
    'foo1.part.test:3011',
    '192.0.2.99:3011',
    '[2001:db8::2]:3011',
    'localhost/path',
    'user@localhost:3011',
    'localhost:',
    '',
  ]) {
    assert.deepEqual(
      resolveCanonicalHttpsOriginForCertificate(leafViaRoot.x509, badHost),
      { ok: false, error: 'hostNotInCertificate' },
      `should reject host ${badHost}`,
    );
  }

  // CN-only certificate without SAN must fail closed.
  assert.deepEqual(
    resolveCanonicalHttpsOriginForCertificate(cnOnlyViaRoot.x509, 'localhost:3011'),
    { ok: false, error: 'hostNotInCertificate' },
  );
});

test('mint denies companion, MCP, widget, agent session, preview session, and agent-driven Browser pages', async () => {
  for (const useWidgetGate of [true, false]) {
    const stack = createHttpsStack({ useWidgetGate });
    const port = await listen(stack.server);
    try {
      const host = `127.0.0.1:${port}`;
      // Unauthenticated
      assert.equal((await httpsReq(port, 'POST', '/api/auth/device-pair', { headers: { host } })).status, 401);

      // Owner without CSRF
      const owner = makeOwnerHeaders();
      assert.equal((await httpsReq(port, 'POST', '/api/auth/device-pair', {
        headers: { host, cookie: owner.headers.cookie },
      })).status, 403);

      // Bearer tokens: companion, widget, MCP
      for (const bearer of [companionPaired.token, widgetToken, mcpToken]) {
        const res = await httpsReq(port, 'POST', '/api/auth/device-pair', {
          headers: { host, authorization: `Bearer ${bearer}` },
        });
        assert.equal(res.status, 403, `useWidgetGate=${useWidgetGate} bearer rejected`);
      }

      // Agent session (even with valid CSRF)
      const agentTok = auth.createSession({ agentSession: true });
      assert.equal((await httpsReq(port, 'POST', '/api/auth/device-pair', {
        headers: {
          host,
          cookie: `${auth.AUTH_COOKIE_NAME}=${encodeURIComponent(agentTok)}`,
          [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(agentTok),
        },
      })).status, 403);

      // Browser preview session (even with valid CSRF)
      const previewTok = auth.createSession({ browserPreview: true });
      assert.equal((await httpsReq(port, 'POST', '/api/auth/device-pair', {
        headers: {
          host,
          cookie: `${auth.AUTH_COOKIE_NAME}=${encodeURIComponent(previewTok)}`,
          [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(previewTok),
        },
      })).status, 403);

      // Normal session carrying the agent-driven Browser page header is rejected
      const browserOwner = makeOwnerHeaders();
      assert.equal((await httpsReq(port, 'POST', '/api/auth/device-pair', {
        headers: {
          host,
          ...browserOwner.headers,
          [BROWSER_AGENT_PAGE_HEADER]: getBrowserAgentPageToken(),
        },
      })).status, 403);
    } finally {
      await closeServer(stack.server);
    }
  }
});

test('mint, public ca.pem, reload synchronization, and QR fingerprint match DER SHA-256', async () => {
  const stack = createHttpsStack({ certPem: chainLeafIntRootWithKey(chainLeafIntRoot, rootCa.key), keyPath: leafViaIntermediate.key });
  const port = await listen(stack.server);
  try {
    const owner = makeOwnerHeaders();
    const host = `127.0.0.1:${port}`;
    const mintRes = await httpsReq(port, 'POST', '/api/auth/device-pair', { headers: { host, ...owner.headers } });
    assert.equal(mintRes.status, 200, mintRes.text);
    assert.equal(mintRes.headers['cache-control'], 'no-store');
    const mintBody = mintRes.json();
    assert.equal(mintBody.origin, `https://127.0.0.1:${port}`);
    assert.equal(mintBody.caFingerprint, sha256DerHex(rootCa.x509));
    assert.equal(mintBody.ttlMs, DEVICE_PAIR_TTL_MS);
    assert.equal(
      mintBody.qrPayload,
      `${DEVICE_PAIR_QR_PREFIX}${mintBody.origin}|${mintBody.caFingerprint}|${mintBody.code}`,
    );

    // Public ca.pem works without session or CSRF and carries no private key.
    const caRes = await httpsReq(port, 'GET', '/api/tls/ca.pem', { headers: { host } });
    assert.equal(caRes.status, 200);
    assert.equal(caRes.headers['cache-control'], 'no-store');
    assert.doesNotMatch(caRes.text, /PRIVATE KEY/);
    assert.equal((caRes.text.match(/BEGIN CERTIFICATE/g) || []).length, 1);
    const downloadedCa = new X509Certificate(caRes.text);
    assert.equal(sha256DerHex(downloadedCa), mintBody.caFingerprint);

    // Reload TLS to leaf+intermediate chain (no root): both ca.pem and mint switch to intermediate.
    fs.copyFileSync(leafViaIntermediate.key, stack.keyFile);
    fs.writeFileSync(stack.certFile, chainLeafInt);
    const status = (await httpsReq(port, 'GET', '/api/settings/tls', { headers: { host, ...owner.headers } })).json();
    const reloadRes = await httpsReq(port, 'POST', '/api/settings/tls/reload', {
      headers: { host, ...owner.headers },
      body: { revision: status.pending.revision },
    });
    assert.equal(reloadRes.status, 200);

    const caAfterReload = await httpsReq(port, 'GET', '/api/tls/ca.pem', { headers: { host } });
    assert.equal(caAfterReload.status, 200);
    assert.equal(sha256DerHex(new X509Certificate(caAfterReload.text)), sha256DerHex(intermediateCa.x509));

    const mintAfterReload = (await httpsReq(port, 'POST', '/api/auth/device-pair', { headers: { host, ...owner.headers } })).json();
    assert.equal(mintAfterReload.caFingerprint, sha256DerHex(intermediateCa.x509));

    // Wildcard, IPv4, IPv6 SAN matches succeed; outside SAN returns 409 hostNotInCertificate.
    for (const okHost of [`sub.wild.test:${port}`, `192.0.2.10:${port}`, `[::1]:${port}`]) {
      const okRes = await httpsReq(port, 'POST', '/api/auth/device-pair', { headers: { host: okHost, ...owner.headers } });
      assert.equal(okRes.status, 200, `expected 200 for ${okHost}: ${okRes.text}`);
    }
    __resetDevicePairCodesForTest();
    for (const badHost of [`evil.test:${port}`, `a.b.wild.test:${port}`, `192.0.2.99:${port}`]) {
      const badRes = await httpsReq(port, 'POST', '/api/auth/device-pair', { headers: { host: badHost, ...owner.headers } });
      assert.equal(badRes.status, 409, `expected 409 for ${badHost}`);
      assert.equal(badRes.json().error, 'hostNotInCertificate');
    }
  } finally {
    await closeServer(stack.server);
  }
});

function chainLeafIntRootWithKey(chain, keyPath) {
  return `${fs.readFileSync(keyPath, 'utf8')}\n${chain}`;
}

test('409 noCaInChain when chain has no verifying CA, and 409 httpsDisabled / 403 httpsRequired outside HTTPS', async () => {
  // Unrelated CA chain -> 409 noCaInChain for both mint and ca.pem
  const badCaStack = createHttpsStack({ certPem: `${leafViaRoot.pem}\n${unrelatedCa.pem}`, keyPath: leafViaRoot.key });
  const badCaPort = await listen(badCaStack.server);
  try {
    const owner = makeOwnerHeaders();
    const host = `127.0.0.1:${badCaPort}`;
    const caRes = await httpsReq(badCaPort, 'GET', '/api/tls/ca.pem', { headers: { host } });
    assert.equal(caRes.status, 409);
    assert.equal(caRes.json().error, 'noCaInChain');

    const mintRes = await httpsReq(badCaPort, 'POST', '/api/auth/device-pair', { headers: { host, ...owner.headers } });
    assert.equal(mintRes.status, 409);
    assert.equal(mintRes.json().error, 'noCaInChain');
  } finally {
    await closeServer(badCaStack.server);
  }

  // HTTP server with useHttps: false -> 409 httpsDisabled on ca.pem, mint, and consume (burning code)
  const httpApp = express();
  httpApp.use(express.json());
  httpApp.use(auth.requireAuth);
  const httpServer = http.createServer(httpApp);
  registerTlsSettingsRoutes(httpApp, { server: httpServer, certificate: undefined, keyPath: '', certPath: '' });
  registerAuthRoutes(httpApp, {
    useHttps: false,
    buildWidgetAuthorizationPayload: () => ({}),
    isWidgetAuthRequest: () => false,
    parseWidgetAuthParams: () => null,
  });
  registerDevicePairRoutes(httpApp, { useHttps: false });
  const httpPort = await listen(httpServer);
  try {
    const owner = makeOwnerHeaders();
    const host = `127.0.0.1:${httpPort}`;
    assert.equal((await httpReq(httpPort, 'GET', '/api/tls/ca.pem', { headers: { host } })).json().error, 'httpsDisabled');
    const mintRes = await httpReq(httpPort, 'POST', '/api/auth/device-pair', { headers: { host, ...owner.headers } });
    assert.equal(mintRes.status, 409);
    assert.equal(mintRes.json().error, 'httpsDisabled');

    const { code } = createDevicePairCode();
    const consumeHttp = await httpReq(httpPort, 'POST', '/api/auth/device-pair/consume', { headers: { host }, body: { code } });
    assert.equal(consumeHttp.status, 409);
    assert.equal(consumeHttp.json().error, 'httpsDisabled');
    assert.deepEqual(consumeDevicePairCode(code), { ok: false, code: 'invalidCode' }, 'code burned on non-HTTPS attempt');
  } finally {
    await closeServer(httpServer);
  }

  // Plain HTTP socket even when useHttps: true -> 403 httpsRequired (and burns code)
  const mixedApp = express();
  mixedApp.use(express.json());
  mixedApp.use(auth.requireAuth);
  registerAuthRoutes(mixedApp, {
    useHttps: true,
    buildWidgetAuthorizationPayload: () => ({}),
    isWidgetAuthRequest: () => false,
    parseWidgetAuthParams: () => null,
  });
  const mixedServer = http.createServer(mixedApp);
  const mixedPort = await listen(mixedServer);
  try {
    const { code } = createDevicePairCode();
    const consumePlain = await httpReq(mixedPort, 'POST', '/api/auth/device-pair/consume', { body: { code } });
    assert.equal(consumePlain.status, 403);
    assert.equal(consumePlain.json().error, 'httpsRequired');
    assert.deepEqual(consumeDevicePairCode(code), { ok: false, code: 'invalidCode' });
  } finally {
    await closeServer(mixedServer);
  }
});

test('mint rate limit enforces limit per window and resets after the window', async () => {
  let fakeNow = 1_700_000_000_000;
  const stack = createHttpsStack({ mintRateLimitMax: 2, mintRateLimitWindowMs: 60_000, now: () => fakeNow });
  const port = await listen(stack.server);
  try {
    const owner = makeOwnerHeaders();
    const host = `127.0.0.1:${port}`;
    assert.equal((await httpsReq(port, 'POST', '/api/auth/device-pair', { headers: { host, ...owner.headers } })).status, 200);
    assert.equal((await httpsReq(port, 'POST', '/api/auth/device-pair', { headers: { host, ...owner.headers } })).status, 200);
    const limited = await httpsReq(port, 'POST', '/api/auth/device-pair', { headers: { host, ...owner.headers } });
    assert.equal(limited.status, 429);
    assert.equal(limited.json().code, 'rateLimited');

    fakeNow += 60_001;
    assert.equal((await httpsReq(port, 'POST', '/api/auth/device-pair', { headers: { host, ...owner.headers } })).status, 200);
  } finally {
    await closeServer(stack.server);
  }
});

test('consume: single-use (incl. concurrent and after failure), rate limit, and normal human session ignoring x-cretli-agent', async () => {
  let failNextCreate = false;
  const stack = createHttpsStack({
    createSessionImpl: () => {
      if (failNextCreate) throw new Error('simulated session error');
      return auth.createSession();
    },
  });
  const port = await listen(stack.server);
  try {
    const owner = makeOwnerHeaders();
    const host = `127.0.0.1:${port}`;

    // Normal consume with x-cretli-agent: 1 and client flags still creates a human owner session.
    const minted = (await httpsReq(port, 'POST', '/api/auth/device-pair', { headers: { host, ...owner.headers } })).json();
    const consumeRes = await httpsReq(port, 'POST', '/api/auth/device-pair/consume', {
      headers: { host, 'x-cretli-agent': '1' },
      body: { code: minted.code, local: true, browserPreview: true, agentSession: true },
    });
    assert.equal(consumeRes.status, 200, consumeRes.text);
    assert.equal(consumeRes.headers['cache-control'], 'no-store');
    const consumeBody = consumeRes.json();
    assert.equal(consumeBody.ok, true);
    assert.equal(typeof consumeBody.csrfToken, 'string');
    const setCookie = Array.isArray(consumeRes.headers['set-cookie'])
      ? consumeRes.headers['set-cookie'].join('; ')
      : String(consumeRes.headers['set-cookie'] || '');
    assert.match(setCookie, /cr_session=/);
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /Secure/i);
    const sessionReq = { headers: { cookie: setCookie } };
    const sessionId = auth.getSessionIdFromRequest(sessionReq);
    assert.ok(sessionId);
    assert.equal(auth.isAgentSessionRequest(sessionReq), false);
    assert.equal(auth.isBrowserPreviewSession(sessionId), false);
    assert.equal(auth.isBrowserOwnerSessionActive(sessionId), true);
    assert.ok(auth.getHumanIdentity(sessionId));
    auth.__reloadSessionsFromDiskForTest();
    assert.equal(auth.isAgentSessionRequest(sessionReq), false);
    assert.equal(auth.isBrowserPreviewSession(sessionId), false);

    // Second consume of the same code returns 401.
    const second = await httpsReq(port, 'POST', '/api/auth/device-pair/consume', { headers: { host }, body: { code: minted.code } });
    assert.equal(second.status, 401);

    // The session cookie + csrfToken returned by consume work on auth-status and mint.
    const sessionCookie = setCookie.split(';')[0];
    const authStatusRes = await httpsReq(port, 'GET', '/api/auth-status', { headers: { host, cookie: sessionCookie } });
    assert.equal(authStatusRes.status, 200);
    assert.equal(authStatusRes.json().authRequired, false);
    const mintFromConsumed = await httpsReq(port, 'POST', '/api/auth/device-pair', {
      headers: { host, cookie: sessionCookie, [auth.AUTH_CSRF_HEADER]: consumeBody.csrfToken },
    });
    assert.equal(mintFromConsumed.status, 200, mintFromConsumed.text);

    // Expired code returns 401 over HTTPS.
    const expired = createDevicePairCode({ now: Date.now() - DEVICE_PAIR_TTL_MS - 1 });
    const expiredRes = await httpsReq(port, 'POST', '/api/auth/device-pair/consume', {
      headers: { host },
      body: { code: expired.code },
    });
    assert.equal(expiredRes.status, 401);

    // Minting 5 pending codes succeeds over HTTPS and the 6th returns 429 tooManyCodes.
    __resetDevicePairCodesForTest();
    __resetDevicePairRateLimitsForTest();
    for (let i = 0; i < DEVICE_PAIR_MAX_PENDING_CODES; i += 1) {
      const okMint = await httpsReq(port, 'POST', '/api/auth/device-pair', { headers: { host, ...owner.headers } });
      assert.equal(okMint.status, 200, okMint.text);
    }
    const sixthMint = await httpsReq(port, 'POST', '/api/auth/device-pair', { headers: { host, ...owner.headers } });
    assert.equal(sixthMint.status, 429);
    assert.equal(sixthMint.json().code, 'tooManyCodes');
    __resetDevicePairCodesForTest();
    __resetDevicePairRateLimitsForTest();

    // Consume after a failed session creation is still burned (next attempt = 401).
    const mintedFail = (await httpsReq(port, 'POST', '/api/auth/device-pair', { headers: { host, ...owner.headers } })).json();
    failNextCreate = true;
    const failedConsume = await httpsReq(port, 'POST', '/api/auth/device-pair/consume', { headers: { host }, body: { code: mintedFail.code } });
    assert.equal(failedConsume.status, 500);
    failNextCreate = false;
    const retryConsume = await httpsReq(port, 'POST', '/api/auth/device-pair/consume', { headers: { host }, body: { code: mintedFail.code } });
    assert.equal(retryConsume.status, 401);

    // Consume when auth is unconfigured still burns the code.
    const authFile = path.join(ISOLATED_DATA_DIR, 'auth.json');
    const authBackup = fs.readFileSync(authFile);
    const mintedUnconf = (await httpsReq(port, 'POST', '/api/auth/device-pair', { headers: { host, ...owner.headers } })).json();
    try {
      fs.unlinkSync(authFile);
      const unconfRes = await httpsReq(port, 'POST', '/api/auth/device-pair/consume', { headers: { host }, body: { code: mintedUnconf.code } });
      assert.equal(unconfRes.status, 400);
    } finally {
      fs.writeFileSync(authFile, authBackup);
    }
    const afterRestore = await httpsReq(port, 'POST', '/api/auth/device-pair/consume', { headers: { host }, body: { code: mintedUnconf.code } });
    assert.equal(afterRestore.status, 401);

    // Two concurrent consumes -> exactly one 200 and one 401.
    const mintedRace = (await httpsReq(port, 'POST', '/api/auth/device-pair', { headers: { host, ...owner.headers } })).json();
    const [r1, r2] = await Promise.all([
      httpsReq(port, 'POST', '/api/auth/device-pair/consume', { headers: { host }, body: { code: mintedRace.code } }),
      httpsReq(port, 'POST', '/api/auth/device-pair/consume', { headers: { host }, body: { code: mintedRace.code } }),
    ]);
    assert.deepEqual([r1.status, r2.status].sort((a, b) => a - b), [200, 401]);

    // Consume rate limit (shared checkAuthRateLimit: 10 requests/min per IP, shared with /api/login).
    __resetAuthRateLimitForTest();
    for (let i = 0; i < 10; i += 1) {
      const res = await httpsReq(port, 'POST', '/api/auth/device-pair/consume', { headers: { host }, body: { code: 'missing' } });
      assert.equal(res.status, 401);
    }
    const throttled = await httpsReq(port, 'POST', '/api/auth/device-pair/consume', { headers: { host }, body: { code: 'missing' } });
    assert.equal(throttled.status, 429);
    const loginThrottled = await httpsReq(port, 'POST', '/api/login', { headers: { host }, body: { password: 'wrong' } });
    assert.equal(loginThrottled.status, 429);
  } finally {
    await closeServer(stack.server);
  }
});

test('consume burns a valid pairing code even when rejected with 429 rateLimited', async () => {
  const stack = createHttpsStack();
  const port = await listen(stack.server);
  try {
    const owner = makeOwnerHeaders();
    const host = `127.0.0.1:${port}`;
    const mintedLimited = (await httpsReq(port, 'POST', '/api/auth/device-pair', { headers: { host, ...owner.headers } })).json();
    const mintedUntouched = (await httpsReq(port, 'POST', '/api/auth/device-pair', { headers: { host, ...owner.headers } })).json();

    __resetAuthRateLimitForTest();
    for (let i = 0; i < 10; i += 1) {
      const res = await httpsReq(port, 'POST', '/api/auth/device-pair/consume', { headers: { host }, body: { code: 'missing' } });
      assert.equal(res.status, 401);
    }

    const throttledValid = await httpsReq(port, 'POST', '/api/auth/device-pair/consume', {
      headers: { host },
      body: { code: mintedLimited.code },
    });
    assert.equal(throttledValid.status, 429);
    assert.equal(throttledValid.json().code, 'rateLimited');
    assert.equal(throttledValid.headers['set-cookie'], undefined);
    assert.equal(throttledValid.headers['cache-control'], 'no-store');

    const stillLimited = await httpsReq(port, 'POST', '/api/auth/device-pair/consume', {
      headers: { host },
      body: { code: 'still-limited' },
    });
    assert.equal(stillLimited.status, 429);

    __resetAuthRateLimitForTest();
    const afterReset = await httpsReq(port, 'POST', '/api/auth/device-pair/consume', {
      headers: { host },
      body: { code: mintedLimited.code },
    });
    assert.equal(afterReset.status, 401);
    assert.equal(afterReset.json().code, 'invalidCode');
    assert.equal(afterReset.headers['set-cookie'], undefined);

    const untouchedRes = await httpsReq(port, 'POST', '/api/auth/device-pair/consume', {
      headers: { host },
      body: { code: mintedUntouched.code },
    });
    assert.equal(untouchedRes.status, 200);
    assert.equal(untouchedRes.json().ok, true);
  } finally {
    await closeServer(stack.server);
  }
});
