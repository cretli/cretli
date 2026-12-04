import assert from 'node:assert/strict';
import test from 'node:test';
import { createFixture, ctxFor, EXT_ID, OWNER } from './helpers/chrome-ext-fixture.js';

test('no first message within the auth timeout closes with 4401', async () => {
  const fx = await createFixture({ authTimeoutMs: 100 });
  try {
    const client = fx.client();
    await client.open();
    assert.equal((await client.closed).code, 4401);
  } finally { await fx.close(); }
});

test('wrong origin and missing origin are refused before any message', async () => {
  const fx = await createFixture();
  try {
    for (const origin of ['https://evil.example', 'null', `chrome-extension://${'z'.repeat(32)}`]) {
      const client = fx.client({ origin });
      await client.open();
      assert.equal((await client.closed).code, 4403, origin);
    }
  } finally { await fx.close(); }
});

test('bad token, binary first frame, unknown first message: 4403', async () => {
  const fx = await createFixture();
  try {
    const paired = await fx.pairedClient();
    const bad = fx.client();
    await bad.open();
    bad.json({ type: 'auth', installId: paired.paired.installId, token: 'nope' });
    assert.equal((await bad.closed).code, 4403);
    const binary = fx.client();
    await binary.open();
    binary.ws.send(Buffer.from([1, 2, 3]), { binary: true });
    assert.equal((await binary.closed).code, 4403);
    const unknown = fx.client();
    await unknown.open();
    unknown.json({ type: 'cmd' });
    assert.equal((await unknown.closed).code, 4403);
    assert.equal(fx.bridge.status(OWNER).connected, true);
    await paired.close();
  } finally { await fx.close(); }
});

test('malformed unauthenticated frame is closed safely and does not emit an unhandled server error', async () => {
  const fx = await createFixture();
  let fatal = null;
  const onFatal = (error) => { fatal = error; };
  process.on('uncaughtException', onFatal);
  try {
    const client = fx.client();
    await client.open();
    client.ws.send('{malformed');
    const result = await Promise.race([
      client.closed,
      new Promise((resolve) => setTimeout(() => resolve(null), 250)),
    ]);
    assert.equal(result?.code, 4403);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(fatal, null);
    assert.equal(fx.bridge.status(OWNER).connected, false);
  } finally {
    process.off('uncaughtException', onFatal);
    await fx.close();
  }
});

test('invalid UTF-8 in an unauthenticated text frame closes the transport safely', async () => {
  const fx = await createFixture();
  try {
    const client = fx.client();
    await client.open();
    client.ws.send(Buffer.from([0xc3, 0x28]), { binary: false });
    assert.equal((await client.closed).code, 1007);
    const healthy = await fx.pairedClient();
    assert.equal(fx.bridge.status(OWNER).connected, true);
    await healthy.close();
  } finally { await fx.close(); }
});

test('socket error before pairing is handled and cleaned up', async () => {
  const fx = await createFixture();
  try {
    const client = fx.client();
    await client.open();
    fx.serverSockets()[0].emit('error', new Error('simulated transport failure'));
    assert.equal((await client.closed).code, 1011);
    assert.equal(fx.bridge.status(OWNER).connected, false);
  } finally { await fx.close(); }
});

test('hostile pairing fields close safely and a healthy pairing still works', async () => {
  const fx = await createFixture();
  try {
    for (const payload of [
      { type: 'pair', code: { toString: null }, extensionId: EXT_ID },
      { type: 'pair', code: 'ABCD', extensionId: EXT_ID, label: { toString: null } },
      { type: 'auth', installId: { toString: null }, token: 'x' },
      { type: 'auth', installId: 'x', token: { toString: null } },
    ]) {
      const client = fx.client();
      await client.open();
      client.json(payload);
      assert.equal((await client.closed).code, 4403);
    }
    const healthy = await fx.pairedClient();
    assert.equal(fx.bridge.status(OWNER).connected, true);
    await healthy.close();
  } finally { await fx.close(); }
});

test('hostile authenticated results fail the active command safely and preserve later connections', async () => {
  const fx = await createFixture();
  try {
    const client = await fx.pairedClient();
    fx.store.approveDomain(OWNER, 'shop.example.com');
    const opened = fx.bridge.execute(ctxFor(), 'open_url', { url: 'https://shop.example.com/' });
    const command = await client.next('cmd');
    client.json({ type: 'result', id: command.id, ok: false, error: { code: { toString: null } } });
    assert.equal((await opened).error.code, 'E_INTERNAL');
    await client.close();
    const next = await fx.pairedClient();
    assert.equal(fx.bridge.status(OWNER).connected, true);
    await next.close();
  } finally { await fx.close(); }
});

test('extension socket receives missed-pong keepalive and disconnects', async () => {
  const fx = await createFixture({ keepaliveOptions: { intervalMs: 20, maxMissed: 1 } });
  try {
    const client = fx.client();
    await client.open();
    const socket = fx.serverSockets()[0];
    // The keepalive is the only server-side 'pong' listener; dropping it makes the
    // pongs invisible, as with a half-open extension, so the socket must be terminated.
    assert.ok(socket.listenerCount('pong') > 0, 'keepalive must be attached to /ws-chrome-ext');
    socket.removeAllListeners('pong');
    assert.equal((await client.closed).code, 1006);
  } finally { await fx.close(); }
});

test('deferred authorization rechecks disconnect, kill and replacement before sending', async () => {
  for (const change of ['disconnect', 'kill', 'replacement']) {
    const fx = await createFixture();
    try {
      const first = await fx.pairedClient();
      fx.store.approveDomain(OWNER, 'shop.example.com');
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      let calls = 0;
      const running = fx.bridge.execute(ctxFor({ authorize: async () => { calls += 1; if (calls === 2) await gate; } }), 'open_url', { url: 'https://shop.example.com/' });
      while (calls < 2) await new Promise((resolve) => setImmediate(resolve));
      if (change === 'disconnect') first.ws.terminate();
      if (change === 'kill') fx.bridge.setKilled(OWNER, true);
      if (change === 'replacement') {
        const replacement = fx.client();
        await replacement.open();
        replacement.json({ type: 'auth', installId: first.paired.installId, token: first.paired.token });
        await replacement.next('authed');
      }
      release();
      const result = await running;
      assert.equal(result.error.code, change === 'kill' ? 'E_KILLED' : 'E_DISCONNECTED');
      assert.equal(first.messages.some((message) => message.type === 'cmd'), false);
    } finally { await fx.close(); }
  }
});

test('kill switch refuses commands with E_KILLED, closes the socket and refuses reconnects', async () => {
  const fx = await createFixture();
  try {
    const client = await fx.pairedClient();
    fx.bridge.setKilled(OWNER, true);
    assert.equal((await client.closed).code, 4403);
    const outcome = await fx.bridge.execute(ctxFor(), 'open_url', { url: 'https://shop.example.com' });
    assert.equal(outcome.error.code, 'E_KILLED');
    const again = fx.client();
    await again.open();
    again.json({ type: 'auth', installId: client.paired.installId, token: client.paired.token });
    assert.equal((await again.closed).code, 4403);
    // The kill switch deleted the token hash: turning it off does not revive the old token.
    assert.equal(fx.store.getInstallForOwner(OWNER), null);
    fx.bridge.setKilled(OWNER, false);
    const old = fx.client();
    await old.open();
    old.json({ type: 'auth', installId: client.paired.installId, token: client.paired.token });
    assert.equal((await old.closed).code, 4403);
    assert.equal((await fx.bridge.execute(ctxFor(), 'open_url', { url: 'https://shop.example.com' })).error.code, 'E_NOT_PAIRED');
    // Pairing is refused while killed, and works again after a re-pair once the switch is off.
    fx.bridge.setKilled(OWNER, true);
    const blocked = fx.client();
    await blocked.open();
    blocked.json({ type: 'pair', code: fx.store.createPairingCode(OWNER).code, extensionId: EXT_ID });
    assert.equal((await blocked.closed).code, 4403);
    assert.equal(fx.store.getInstallForOwner(OWNER), null);
    fx.bridge.setKilled(OWNER, false);
    const repaired = await fx.pairedClient();
    assert.equal(fx.bridge.status(OWNER).connected, true);
    await repaired.close();
  } finally { await fx.close(); }
});

test('reconnect after a dropped socket restores the connection; disconnect fails the running command', async () => {
  const fx = await createFixture();
  try {
    fx.store.approveDomain(OWNER, 'shop.example.com');
    const client = await fx.pairedClient();
    client.respondWith(() => null); // never answers
    const running = fx.bridge.execute(ctxFor(), 'open_url', { url: 'https://shop.example.com/' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    client.ws.terminate();
    assert.equal((await running).error.code, 'E_DISCONNECTED');
    assert.equal(fx.bridge.status(OWNER).connected, false);
    assert.equal((await fx.bridge.execute(ctxFor(), 'open_url', { url: 'https://shop.example.com/' })).error.code, 'E_DISCONNECTED');
    const back = fx.client();
    await back.open();
    back.json({ type: 'auth', installId: client.paired.installId, token: client.paired.token });
    const authed = await back.next('authed');
    assert.deepEqual(authed.allowed, ['shop.example.com']);
    assert.equal(fx.bridge.status(OWNER).connected, true);
    back.json({ type: 'ping' });
    assert.equal((await back.next('pong')).type, 'pong');
    await back.close();
  } finally { await fx.close(); }
});

test('a cookie-less extension is never answered with auth.loginRequired', async () => {
  const fx = await createFixture();
  try {
    const client = fx.client();
    await client.open();
    // Still open: the router handed the socket to the bridge instead of closing it for missing cookies.
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(client.closeInfo, null);
    client.ws.terminate();
  } finally { await fx.close(); }
});

test('commands without a pairing report E_NOT_PAIRED', async () => {
  const fx = await createFixture();
  try {
    assert.equal((await fx.bridge.execute(ctxFor(), 'open_url', { url: 'https://a.example.com' })).error.code, 'E_NOT_PAIRED');
    assert.ok(EXT_ID);
  } finally { await fx.close(); }
});
