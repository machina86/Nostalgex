#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { createServer as createTlsServer, request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAdministratorAuthorizer } from '../server/admin-authorization.mjs';
import { createAdminSessions } from '../server/admin-sessions.mjs';
import { bootstrapAdministrator, openCredentialStore } from '../server/credentials.mjs';
import { createIngressPolicy } from '../server/ingress.mjs';
import { createGuideHandler } from '../server/guide-http.mjs';
import { createPairingHandler } from '../server/pairing-http.mjs';
import { createPairingService } from '../server/pairing-service.mjs';
import { createDeviceRenewalHandler } from '../server/device-renewal-http.mjs';

if (process.platform !== 'linux') {
  console.log('server pairing HTTP smoke: NOT RUN (Linux storage/IPC target required)');
  process.exit(0);
}
const root = await mkdtemp(join(tmpdir(), 'nx-pairing-http-'));
const dataDirectory = join(root, 'data'), tokenFile = join(root, 'administrator.key');
let time = 1800000000, tick = 0, ingressTick = 0;
const options = { dataDirectory, now: () => time };
const grant = { providerKind: 'plex', providerServerId: 'fixture-plex', principalId: 'fixture-account', libraryIds: ['1'] };
let scope = Object.freeze({ scopeEpoch: randomUUID(), configRevision: randomUUID(), providerServerId: grant.providerServerId });
const scopeAuthority = { capture: input => input.providerServerId === scope.providerServerId ? scope : null, isCurrent: expected => scope === expected };
let store, pairing, sessions, server, tlsServer, address, browserOrigin, tls, adminHeaders, lanAdminHeaders, proofs = 0, checks = 0;
const equal = (actual, expected) => { assert.deepEqual(actual, expected); checks++; };
async function start(admin, { enableAuthorizationPairing = false } = {}) {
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
  if (tls) {
    tlsServer = createTlsServer(tls, (request, response) => void handle(request, response));
    tlsServer.listen(0, '127.0.0.1');
    await once(tlsServer, 'listening');
  }
  browserOrigin = 'https://127.0.0.1:' + (tlsServer ?? server).address().port;
  const ingress = createIngressPolicy({ origins: [browserOrigin, 'http://' + address], allowLanHttp: true,
    trustedProxyAddresses: tls ? [] : ['127.0.0.1'], now: () => ingressTick });
  const pair = createPairingHandler({ ingress, sessions, pairing, credentials: store, enableAuthorizationPairing });
  const guide = createGuideHandler({ ingress, credentials: store, async readGuide() { return { airings: [] }; } });
  const device = createDeviceRenewalHandler({ ingress, credentials: store, enableAuthorizationRenewal: enableAuthorizationPairing });
  handle = async (request, response) => {
    if (await pair(request, response) || await guide(request, response) || await device(request, response)) return;
    response.writeHead(404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end('{}');
  };
  const session = sessions.start({ administratorSecret: admin, origin: browserOrigin, encrypted: true });
  adminHeaders = { Origin: browserOrigin, Cookie: '__Host-nostalgex_admin=' + session.sessionToken, 'X-Nostalgex-CSRF': session.csrfToken };
  const lanOrigin = 'http://' + address;
  const lanSession = sessions.start({ administratorSecret: admin, origin: lanOrigin, encrypted: false });
  lanAdminHeaders = { Origin: lanOrigin, Cookie: 'nostalgex_admin=' + lanSession.sessionToken, 'X-Nostalgex-CSRF': lanSession.csrfToken };
}
async function close() {
  if (server) await new Promise(resolve => server.close(resolve));
  if (tlsServer) await new Promise(resolve => tlsServer.close(resolve));
  sessions?.close();
  await pairing?.close();
  await store?.close();
  server = tlsServer = sessions = pairing = store = undefined;
}
async function send(action, body, { browser = false, headers, protocol = 'https', method = 'POST' } = {}) {
  const base = browser ? '/api/v1/admin/pairing/' : '/api/v1/pairing/';
  const path = action.startsWith('/') ? action : base + action;
  const administratorHeaders = protocol === 'https' ? adminHeaders : lanAdminHeaders;
  if (tls) {
    const protectedRequest = protocol === 'https';
    const url = (protectedRequest ? browserOrigin : 'http://' + address) + path;
    const request = protectedRequest ? httpsRequest : httpRequest;
    return new Promise((resolve, reject) => {
      const outgoing = request(url, { method, ...(protectedRequest && { ca: tls.cert }),
        headers: { 'Content-Type': 'application/json', ...(browser && administratorHeaders), ...headers },
      }, response => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', chunk => { text += chunk; });
        response.on('end', () => {
          equal(response.headers['cache-control'], 'no-store');
          resolve({ status: response.statusCode, body: JSON.parse(text) });
        });
      });
      outgoing.on('error', reject);
      outgoing.end(method === 'POST' ? JSON.stringify(body) : undefined);
    });
  }
  const reply = await fetch('http://' + address + path, { method,
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '192.168.1.7', 'X-Forwarded-Proto': protocol,
      ...(browser && administratorHeaders), ...headers }, body: method === 'POST' ? JSON.stringify(body) : undefined });
  equal(reply.headers.get('cache-control'), 'no-store');
  return { status: reply.status, body: await reply.json() };
}
try {
  if (process.argv.includes('--tls')) {
    const key = join(root, 'fixture-tls.key'), cert = join(root, 'fixture-tls.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'ignore' });
    tls = { key: await readFile(key), cert: await readFile(cert) };
  }
  await bootstrapAdministrator({ ...options, tokenFile });
  const admin = (await readFile(tokenFile, 'utf8')).trim();
  await start(admin);
  const deviceCodeOperations = ['poll', 'token', 'cancel', 'recover'];
  for (const operation of ['proof', ...deviceCodeOperations]) equal((await send(operation + '-authorization', {})).status, 404);
  equal((await send('token-managed-authorization', {})).status, 404);
  equal((await send('/api/v1/device/revoke-authorization', {})).status, 404);
  await close();
  await start(admin, { enableAuthorizationPairing: true });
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
  const proofHeader = { Authorization: `Bearer ${deviceCode}.fixture-plex-proof` };
  equal((await send('proof-authorization', {}, { headers: proofHeader, protocol: 'http' })).status, 403);
  equal((await send('proof-authorization', {})).status, 401);
  equal((await send('proof-authorization', {}, { headers: { Authorization: 'Bearer fixture-plex-proof' } })).status, 401);
  equal((await send('proof-authorization', {}, { headers: { Authorization: proofHeader.Authorization + ', Bearer other' } })).status, 401);
  equal((await send('proof-authorization', {}, { headers: { ...proofHeader, Cookie: 'session=fixture' } })).status, 400);
  equal((await send('proof-authorization', {}, { headers: { ...proofHeader, 'X-Plex-Token': 'fixture-plex-proof' } })).status, 400);
  equal((await send('proof-authorization', { deviceCode }, { headers: proofHeader })).status, 400);
  equal((await send('proof-authorization', { deviceCode, accountToken: 'fixture-plex-proof' }, { headers: proofHeader })).status, 400);
  equal((await send('proof', { deviceCode, accountToken: 'fixture-plex-proof' }, { headers: proofHeader })).status, 400);
  equal((await send('proof-authorization', {}, { headers: proofHeader, method: 'GET' })).status, 405);
  equal(proofs, 0);
  ingressTick += 60_000;
  const deviceCodeHeaders = { Authorization: 'Bearer ' + deviceCode };
  for (const operation of deviceCodeOperations) {
    const route = operation + '-authorization';
    equal((await send(route, { deviceCode })).status, 401);
    equal((await send(route, { deviceCode }, { headers: deviceCodeHeaders })).status, 400);
    equal((await send(route, {}, { headers: proofHeader })).status, 401);
    equal((await send(route, {}, { protocol: 'http', headers: deviceCodeHeaders })).status, 403);
  }
  ingressTick += 60_000;
  equal((await send('review', { userCode }, { browser: true, headers: { Cookie: '' } })).status, 401);
  equal((await send('approve', { userCode }, { browser: true, headers: { 'X-Nostalgex-CSRF': '' } })).status, 403);
  equal((await send('approve', { userCode }, { browser: true })).status, 403);
  equal((await send('token', { deviceCode })).status, 409);
  equal(await send('poll-authorization', {}, { headers: deviceCodeHeaders }), { status: 200, body: { state: 'pending', interval: 5 } });
  equal((await send('poll-authorization', {}, { headers: deviceCodeHeaders })).status, 429);
  equal(await send('proof-authorization', {}, { headers: proofHeader }), { status: 200, body: { state: 'provider_verified' } });
  equal(await send('review', { userCode }, { browser: true }), {
    status: 200, body: { label: 'Living Room TV', expiresAt: time + 300, state: 'provider_verified' },
  });
  equal(await send('approve', { userCode }, { browser: true, protocol: tls ? 'http' : 'https' }), {
    status: 200, body: { state: 'approved' },
  });
  const issued = await send('token-authorization', {}, { headers: deviceCodeHeaders });
  equal(issued.status, 201);
  equal(issued.body.expiresAt, time + 150);
  equal(store.getScopedDevice(issued.body.token).scopeEpoch, scope.scopeEpoch);
  if (tls) {
    const window = { fromSec: time, toSec: time + 60, channelIds: [1] };
    equal(await send('/api/v1/guide', window, { protocol: 'http', headers: { Authorization: 'Bearer ' + issued.body.token } }),
      { status: 200, body: { airings: [] } });
    equal((await send('/api/v1/guide', window, { protocol: 'http' })).status, 401);
  }
  equal((await send('token-authorization', {}, { headers: deviceCodeHeaders })).status, 404);
  equal((await readFile(join(dataDirectory, 'credentials.json'), 'utf8')).includes('fixture-plex-proof'), false);
  await close();

  await start(admin, { enableAuthorizationPairing: true });
  equal(store.authenticate(issued.body.token).id, issued.body.deviceId);
  equal(await send('recover-authorization', {}, { headers: deviceCodeHeaders }), { status: 200, body: { state: 'recovered' } });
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
  const cancellation = { headers: { Authorization: 'Bearer ' + previous.deviceCode } };
  equal((await send('cancel-authorization', {}, cancellation)).body, { state: 'cancelled' });
  equal((await send('poll-authorization', {}, cancellation)).status, 404);
  ingressTick += 60_000;
  const managed = (await send('requests', input)).body;
  const managedHeaders = { headers: { Authorization: 'Bearer ' + managed.deviceCode } };
  equal((await send('proof-authorization', {}, { headers: { Authorization: 'Bearer ' + managed.deviceCode + '.fixture-plex-proof' } })).status, 200);
  equal((await send('approve', { userCode: managed.userCode }, { browser: true })).status, 200);
  const linked = await send('token-managed-authorization', {}, managedHeaders);
  equal(linked.status, 201);
  equal(linked.body.expiresAt, time + 30 * 86400);
  const linkedHeaders = { headers: { Authorization: 'Bearer ' + linked.body.token } };
  const revoke = '/api/v1/device/revoke-authorization';
  equal((await send(revoke, {}, { ...linkedHeaders, protocol: 'http' })).status, 403);
  equal((await send(revoke, { deviceId: linked.body.deviceId }, linkedHeaders)).status, 400);
  time += 301;
  const removed = await send(revoke, {}, linkedHeaders);
  equal(removed.body, { state: 'revoked' });
  equal((await send(revoke, {}, linkedHeaders)).status, 401);
  console.log(`server pairing HTTP smoke: ${checks} checks passed (${tls ? 'native TLS with LAN HTTP guide reads' : 'trusted proxy transport'}, browser approval, scoped issuance and durable lost-reply recovery)`);
} finally {
  await close();
  await rm(root, { recursive: true, force: true });
}
