#!/usr/bin/env node
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAdministratorAuthorizer } from '../server/admin-authorization.mjs';
import { createAdminSessions } from '../server/admin-sessions.mjs';
import { bootstrapAdministrator, openCredentialStore } from '../server/credentials.mjs';
import { createIngressPolicy } from '../server/ingress.mjs';
import { createPairingHandler } from '../server/pairing-http.mjs';
import { createPairingService } from '../server/pairing-service.mjs';

if (process.platform !== 'linux') {
  console.log('server pairing HTTP smoke: NOT RUN (Linux storage/IPC target required)');
  process.exit(0);
}
const root = await mkdtemp(join(tmpdir(), 'nx-pairing-http-'));
const dataDirectory = join(root, 'data'), tokenFile = join(root, 'administrator.key');
let time = 1800000000, tick = 0;
const options = { dataDirectory, now: () => time };
const grant = { providerKind: 'plex', providerServerId: 'fixture-plex', principalId: 'fixture-account', libraryIds: ['1'] };
let scope = Object.freeze({ scopeEpoch: randomUUID(), configRevision: randomUUID(), providerServerId: grant.providerServerId });
const scopeAuthority = { capture: input => input.providerServerId === scope.providerServerId ? scope : null, isCurrent: expected => scope === expected };
let store, pairing, sessions, server, address, adminHeaders, proofs = 0, checks = 0;
const equal = (actual, expected) => { assert.deepEqual(actual, expected); checks++; };
async function start(admin) {
  store = await openCredentialStore(options);
  sessions = createAdminSessions({ credentials: store });
  const administratorAuthorization = createAdministratorAuthorizer({ credentials: store, sessions });
  pairing = createPairingService({ credentials: store, administratorAuthorization, scopeAuthority,
    now: () => time, monotonicNow: () => tick, async verifyDeviceAccess({ requestId }, { accountToken }) {
      proofs++;
      return accountToken === 'fixture-plex-proof' ? { requestId, grant, verifiedUntil: time + 300 } : null;
    },
  });
  let handle;
  server = createServer((request, response) => void handle(request, response));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  address = '127.0.0.1:' + server.address().port;
  const browserOrigin = 'https://' + address;
  const ingress = createIngressPolicy({ origins: [browserOrigin, 'http://' + address], allowLanHttp: true, trustedProxyAddresses: ['127.0.0.1'] });
  handle = createPairingHandler({ ingress, sessions, pairing, credentials: store });
  const session = sessions.start({ administratorSecret: admin, origin: browserOrigin, encrypted: true });
  adminHeaders = { Origin: browserOrigin, Cookie: '__Host-nostalgex_admin=' + session.sessionToken, 'X-Nostalgex-CSRF': session.csrfToken };
}
async function close() {
  if (server) await new Promise(resolve => server.close(resolve));
  sessions?.close();
  await pairing?.close();
  await store?.close();
  server = sessions = pairing = store = undefined;
}
async function send(action, body, { browser = false, headers, protocol = 'https', method = 'POST' } = {}) {
  const base = browser ? '/api/v1/admin/pairing/' : '/api/v1/pairing/';
  const reply = await fetch('http://' + address + base + action, { method,
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '192.168.1.7', 'X-Forwarded-Proto': protocol,
      ...(browser && adminHeaders), ...headers }, body: method === 'POST' ? JSON.stringify(body) : undefined });
  equal(reply.headers.get('cache-control'), 'no-store');
  return { status: reply.status, body: await reply.json() };
}
try {
  await bootstrapAdministrator({ ...options, tokenFile });
  const admin = (await readFile(tokenFile, 'utf8')).trim();
  await start(admin);
  const input = { label: 'Living Room TV', providerServerId: grant.providerServerId };
  equal(await send('requests', input, { protocol: 'http' }), { status: 403, body: { error: { code: 'pairing_requires_https' } } });
  equal((await send('requests', input, { method: 'GET' })).status, 405);
  equal((await send('requests', { ...input, role: 'admin' })).status, 400);
  equal((await send('requests', input, { headers: { Authorization: 'Bearer ' + admin } })).status, 400);
  equal((await send('requests?secret=ignored', input)).status, 400);
  equal((await send('requests', { ...input, providerServerId: 'unconfigured' })).status, 503);
  const opened = await send('requests', input);
  equal(opened.status, 201);
  const { userCode, deviceCode } = opened.body;
  equal(Object.keys(opened.body).sort(), ['deviceCode', 'expiresIn', 'interval', 'requestId', 'userCode']);
  equal((await send('proof', { deviceCode: userCode, accountToken: 'fixture-plex-proof' })).status, 400);
  equal((await send('proof', { deviceCode, accountToken: 'fixture-plex-proof' }, { protocol: 'http' })).status, 403);
  equal(proofs, 0);
  equal((await send('review', { userCode }, { browser: true, headers: { Cookie: '' } })).status, 401);
  equal((await send('approve', { userCode }, { browser: true, headers: { 'X-Nostalgex-CSRF': '' } })).status, 403);
  equal((await send('approve', { userCode }, { browser: true })).status, 403);
  equal((await send('token', { deviceCode })).status, 409);
  equal(await send('poll', { deviceCode }), { status: 200, body: { state: 'pending', interval: 5 } });
  equal((await send('poll', { deviceCode })).status, 429);
  equal(await send('proof', { deviceCode, accountToken: 'fixture-plex-proof' }), { status: 200, body: { state: 'provider_verified' } });
  equal(await send('review', { userCode }, { browser: true }), {
    status: 200, body: { label: 'Living Room TV', expiresAt: time + 300, state: 'provider_verified' },
  });
  equal(await send('approve', { userCode }, { browser: true }), { status: 200, body: { state: 'approved' } });
  const issued = await send('token', { deviceCode });
  equal(issued.status, 201);
  equal(store.getScopedDevice(issued.body.token).scopeEpoch, scope.scopeEpoch);
  equal((await send('token', { deviceCode })).status, 404);
  equal((await readFile(join(dataDirectory, 'credentials.json'), 'utf8')).includes('fixture-plex-proof'), false);
  await close();

  await start(admin);
  equal(store.authenticate(issued.body.token).id, issued.body.deviceId);
  equal(await send('recover', { deviceCode }), { status: 200, body: { state: 'recovered' } });
  equal(store.authenticate(issued.body.token), null);
  equal(await send('recover', { deviceCode }), { status: 200, body: { state: 'recovered' } });
  equal((await send('token', { deviceCode })).status, 404);
  time += 301; tick += 301;
  equal((await send('recover', { deviceCode })).status, 404);
  const pending = (await send('requests', input)).body;
  equal((await send('deny', { userCode: pending.userCode }, { browser: true })).body, { state: 'denied' });
  equal((await send('token', { deviceCode: pending.deviceCode })).status, 403);
  const previous = (await send('requests', input)).body;
  scope = Object.freeze({ ...scope, scopeEpoch: randomUUID() });
  equal((await send('proof', { deviceCode: previous.deviceCode, accountToken: 'fixture-plex-proof' })).status, 409);
  equal((await send('cancel', { deviceCode: previous.deviceCode })).body, { state: 'cancelled' });
  console.log(`server pairing HTTP smoke: ${checks} checks passed (trusted transport, browser approval, scoped issuance and durable lost-reply recovery)`);
} finally {
  await close();
  await rm(root, { recursive: true, force: true });
}
