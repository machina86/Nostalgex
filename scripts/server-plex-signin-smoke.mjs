#!/usr/bin/env node
// Fixture provider calls only; temporary local credentials, no real accounts.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPlexSignIn } from '../server/plex-signin.mjs';
import { createPlexPairingAdapters } from '../server/plex-pairing.mjs';
import { bootstrapAdministrator, openCredentialStore } from '../server/credentials.mjs';
import { createDeviceRenewalHandler } from '../server/device-renewal-http.mjs';
import { createIngressPolicy } from '../server/ingress.mjs';

let checks = 0;
const equal = (a, b) => { assert.deepEqual(a, b); checks++; };
const rejects = async (fn, code) => { await assert.rejects(async () => fn(), (e) => e.code === code); checks++; };
const response = (value) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
const pin = (extra = {}) => ({ id: 17, code: 'fixtureStrongCode', expiresIn: 900, authToken: null, ...extra });
const outcome = (p) => p.then((value) => ({ value }), (error) => ({ error }));
function gate() { let release; const wait = new Promise((r) => { release = r; }); return { wait, release }; }
function fixture({ handler } = {}) {
  let time = 1800000000, mono = 0, generation = 'admin-fixture', active = true;
  const contexts = new Map(), calls = [];
  const credentials = { isAvailable: () => active, authenticate: (s) => s === generation ? { role: 'admin', id: generation } : s === 'device' ? { role: 'device' } : null,
    isAdministratorId: (id) => active && id === generation };
  const signIn = createPlexSignIn({ credentials, clientId: 'client-fixture', now: () => time, monotonicNow: () => mono,
    requestContext: (id) => contexts.get(id), fetch: async (url, options) => {
      calls.push({ url, options });
      return handler ? handler(url, options) : response(pin({ authToken: options.method === 'POST' ? null : 'fixture-account-token' }));
    } });
  return { signIn, calls, contexts, credentials,
    add(id = 'request-fixture', seconds = 300) { contexts.set(id, { requestId: id, state: 'pending', expiresAt: time + seconds, expiresMono: mono + seconds }); return id; },
    advance(seconds) { time += seconds; mono += seconds; }, mono(seconds) { mono += seconds; }, wall(seconds) { time += seconds; },
    rotate() { generation = 'admin-new'; }, unavailable() { active = false; } };
}
async function ready(f) { const id = f.add(); await f.signIn.start(id, 'admin-fixture'); f.advance(5); await f.signIn.poll(id, 'admin-fixture'); return id; }
const f = fixture(), id = f.add();
for (const method of ['start', 'poll']) {
  await rejects(() => f.signIn[method](id, 'wrong'), 'admin_required');
  await rejects(() => f.signIn[method](id, 'device'), 'admin_required');
}
equal(f.calls.length, 0);
await rejects(() => f.signIn.start('unknown', 'admin-fixture'), 'pairing_not_pending');
const start = await f.signIn.start(id, 'admin-fixture');
equal(start.requestId, id); equal(start.expiresIn, 300); equal(start.interval, 5);
const auth = new URL(start.authorizationUrl);
equal(auth.origin, 'https://app.plex.tv'); equal(auth.pathname, '/auth');
const params = new URLSearchParams(auth.hash.slice(2));
equal(params.get('clientID'), 'client-fixture'); equal(params.get('code'), pin().code); equal(params.has('forwardUrl'), false);
equal(f.calls[0].url, 'https://plex.tv/api/v2/pins?strong=true'); equal(f.calls[0].options.method, 'POST');
equal(f.calls[0].options.headers['X-Plex-Token'], undefined); equal(f.calls[0].options.redirect, 'error'); equal(f.calls[0].options.signal instanceof AbortSignal, true);
await rejects(() => f.signIn.start(id, 'admin-fixture'), 'signin_already_started');
await rejects(() => f.signIn.poll(id, 'admin-fixture'), 'slow_down');
equal(f.signIn.getProof(id), null); f.advance(5);
const polled = await f.signIn.poll(id, 'admin-fixture'); equal(polled.state, 'proof_ready');
equal(JSON.stringify([start, polled]).includes('fixture-account-token'), false);
equal(f.signIn.getProof(id), { requestId: id, accountToken: 'fixture-account-token', expiresAt: 1800000300 });
equal(Object.isFrozen(f.signIn.getProof(id)), true); equal(f.signIn.getProof('other'), null);
await f.signIn.poll(id, 'admin-fixture'); equal(f.calls.length, 2);
equal(f.signIn.cancel(id, 'admin-fixture'), { state: 'cancelled' }); equal(f.signIn.getProof(id), null);
await rejects(() => f.signIn.poll(id, 'admin-fixture'), 'signin_invalidated'); await f.signIn.close();
await rejects(() => f.signIn.start(id, 'admin-fixture'), 'signin_unavailable');

const pending = fixture({ handler: () => response(pin()) }); const pendingId = pending.add();
await pending.signIn.start(pendingId, 'admin-fixture'); pending.advance(5);
equal((await pending.signIn.poll(pendingId, 'admin-fixture')).state, 'pending'); equal(pending.signIn.getProof(pendingId), null);
await rejects(() => pending.signIn.poll(pendingId, 'admin-fixture'), 'slow_down'); await pending.signIn.close();

for (const action of [(g, request) => g.contexts.delete(request), (g, request) => { g.contexts.get(request).state = 'issuing'; },
  (g, request) => { g.contexts.get(request).state = 'approved'; }, (g) => g.rotate(), (g) => g.advance(300), (g) => g.mono(300), (g) => g.wall(300), (g) => g.unavailable()]) {
  const g = fixture(); const request = await ready(g); action(g, request); equal(g.signIn.getProof(request), null); await g.signIn.close();
}
const approving = fixture(); const approvingId = await ready(approving); approving.contexts.get(approvingId).state = 'approving';
equal(approving.signIn.getProof(approvingId)?.requestId, approvingId);
await rejects(() => approving.signIn.start(approving.add('approved'), 'wrong'), 'admin_required'); await approving.signIn.close();

for (const bad of [null, {}, pin({ id: '../bad' }), pin({ id: 0 }), pin({ code: 'bad&redirect=x' }), pin({ expiresIn: 0 }), pin({ expiresIn: 1.5 }), pin({ expiresIn: 86401 }), pin({ authToken: 'unexpected' })]) {
  const g = fixture({ handler: () => response(bad) }); const request = g.add();
  await rejects(() => g.signIn.start(request, 'admin-fixture'), 'provider_unavailable'); equal(g.signIn.getProof(request), null); await g.signIn.close();
}
for (const bad of [pin({ id: 18 }), pin({ code: 'wrongCode' }), pin({ authToken: {} }), pin({ authToken: 'bad\nsecret' })]) {
  const g = fixture({ handler: (_, options) => response(options.method === 'POST' ? pin() : bad) }); const request = g.add();
  await g.signIn.start(request, 'admin-fixture'); g.advance(5);
  await rejects(() => g.signIn.poll(request, 'admin-fixture'), 'provider_unavailable'); equal(g.signIn.getProof(request), null); await g.signIn.close();
}
for (const badResponse of [() => new Response('{}', { status: 302 }), () => new Response('secret', { status: 401 }),
  () => new Response('{}', { headers: { 'content-type': 'text/html' } }), () => new Response('{bad', { headers: { 'content-type': 'application/json' } }),
  () => new Response('{}', { headers: { 'content-type': 'application/json', 'content-length': '524289' } }), () => { throw new Error('private provider body'); }]) {
  const g = fixture({ handler: badResponse }); const request = g.add();
  const result = await outcome(g.signIn.start(request, 'admin-fixture'));
  equal(['provider_auth_failed', 'provider_unavailable'].includes(result.error.code), true);
  equal(result.error.message.includes('private'), false); equal(g.signIn.getProof(request), null); await g.signIn.close();
}
// A transient poll outage keeps the original PIN and backoff, never extends TTL.
let pollAttempts = 0;
const transient = fixture({ handler: (_, options) => options.method === 'POST' ? response(pin()) : ++pollAttempts === 1 ? new Response('hidden', { status: 503 }) : response(pin({ authToken: 'fixture-token' })) });
const transientId = transient.add(); await transient.signIn.start(transientId, 'admin-fixture'); transient.advance(5);
await rejects(() => transient.signIn.poll(transientId, 'admin-fixture'), 'provider_unavailable');
await rejects(() => transient.signIn.poll(transientId, 'admin-fixture'), 'slow_down'); transient.advance(5);
equal((await transient.signIn.poll(transientId, 'admin-fixture')).expiresIn, 290); await transient.signIn.close();
const separate = fixture(); const first = separate.add('first'), second = separate.add('second');
await separate.signIn.start(first, 'admin-fixture'); await separate.signIn.start(second, 'admin-fixture'); separate.advance(5);
await separate.signIn.poll(first, 'admin-fixture'); equal(separate.signIn.getProof(second), null);
await separate.signIn.poll(second, 'admin-fixture'); separate.signIn.cancel(first, 'admin-fixture');
equal(separate.signIn.getProof(first), null); equal(separate.signIn.getProof(second)?.requestId, second); await separate.signIn.close();
// Native lifetime includes time spent waiting for the create-PIN response.
let delayed;
delayed = fixture({ handler: () => { delayed.advance(4); return response(pin({ expiresIn: 6 })); } });
equal((await delayed.signIn.start(delayed.add(), 'admin-fixture')).expiresIn, 2); delayed.advance(2);
equal(delayed.signIn.getProof('request-fixture'), null); await delayed.signIn.close();
const short = fixture({ handler: (_, options) => response(pin({ expiresIn: 6, authToken: options.method === 'POST' ? null : 'fixture-token' })) });
const shortId = await ready(short); equal(short.signIn.getProof(shortId).expiresAt, 1800000006); short.advance(1); equal(short.signIn.getProof(shortId), null); await short.signIn.close();

// Cancellation/rotation/expiry while a real async provider call is suspended.
for (const stage of ['start', 'poll']) for (const action of ['cancel', 'rotation', 'expiry', 'pairing_cancel', 'close']) {
  const held = gate(); let entered = false;
  const g = fixture({ handler: async (_, options) => {
    if ((stage === 'start') === (options.method === 'POST')) { entered = true; await held.wait; }
    return response(pin({ authToken: options.method === 'POST' ? null : 'fixture-token' }));
  } });
  const request = g.add();
  if (stage === 'poll') { await g.signIn.start(request, 'admin-fixture'); g.advance(5); }
  const result = outcome(g.signIn[stage](request, 'admin-fixture')); equal(entered, true);
  await rejects(() => g.signIn.poll(request, 'admin-fixture'), 'signin_in_progress');
  let closing;
  if (action === 'cancel') g.signIn.cancel(request, 'admin-fixture');
  if (action === 'rotation') g.rotate();
  if (action === 'expiry') g.advance(300);
  if (action === 'pairing_cancel') g.contexts.delete(request);
  if (action === 'close') closing = g.signIn.close();
  held.release(); equal((await result).error.code, 'signin_invalidated'); equal(g.signIn.getProof(request), null);
  await (closing || g.signIn.close());
}
const capGate = gate();
const capacity = fixture({ handler: async () => { await capGate.wait; return response(pin()); } });
const inFlight = [];
for (let i = 0; i < 32; i++) { const request = capacity.add('request-' + i); inFlight.push(outcome(capacity.signIn.start(request, 'admin-fixture'))); capacity.signIn.cancel(request, 'admin-fixture'); }
await rejects(() => capacity.signIn.start(capacity.add('over-cap'), 'admin-fixture'), 'signin_capacity');
capGate.release(); await Promise.all(inFlight);
await rejects(() => capacity.signIn.start(capacity.add('rate-limit'), 'admin-fixture'), 'signin_rate_limited');
capacity.advance(60); await capacity.signIn.start(capacity.add('after-window'), 'admin-fixture'); await capacity.signIn.close();

if (process.platform === 'linux') {
  const temporary = await mkdtemp(join(tmpdir(), 'nx-plex-signin-'));
  let store, adapters, renewalServer;
  try {
    let time = 1800000000, mono = 0, accountId = 'principal-fixture', heldSections;
    const now = () => time, directory = join(temporary, 'data'), key = join(temporary, 'admin.key');
    await bootstrapAdministrator({ dataDirectory: directory, tokenFile: key, now });
    const admin = (await readFile(key, 'utf8')).trim();
    store = await openCredentialStore({ dataDirectory: directory, now });
    const target = 'https://media.example.test:32400', calls = [];
    const options = { credentials: store, now, monotonicNow: () => mono,
      plex: { serverUrl: target, providerServerId: 'server-fixture', indexerPrincipalId: accountId, libraryIds: ['1'], clientId: 'client-fixture' },
      fetch: async (url, options) => {
        calls.push({ url, options });
        const path = new URL(url).pathname;
        if (path === '/api/v2/pins') return response(pin());
        if (path === '/api/v2/pins/17') return response(pin({ authToken: 'fixture-account-token' }));
        if (path === '/api/v2/user') return response({ uuid: accountId });
        if (path === '/api/v2/resources') return response([{ clientIdentifier: 'server-fixture', provides: 'server', accessToken: 'fixture-server-token', connections: [{ uri: target }] }]);
        if (path === '/identity') return response({ MediaContainer: { machineIdentifier: 'server-fixture' } });
        if (path === '/library/sections') { if (heldSections) await heldSections.wait; return response({ MediaContainer: { Directory: [{ key: '1', type: 'movie' }] } }); }
        throw new Error('unexpected fixture endpoint');
      } };
    adapters = createPlexPairingAdapters(options);
    const { pairing, signIn } = adapters;
    const request = pairing.begin({ label: 'Fixture TV' });
    equal(pairing.requestContext(request.requestId).state, 'pending');
    await rejects(() => pairing.approve(request.userCode, admin), 'provider_access_unverified'); equal(calls.length, 0);
    await signIn.start(request.requestId, admin); time += 5; mono += 5; await signIn.poll(request.requestId, admin);
    await pairing.approve(request.userCode, admin); equal(pairing.requestContext(request.requestId).state, 'approved');
    const issued = await pairing.issue(request.deviceCode); equal(store.authenticate(issued.token)?.id, issued.deviceId);
    equal(store.authorizeLibrary(issued.token, { providerKind: 'plex', providerServerId: 'server-fixture', principalId: 'principal-fixture', libraryId: '1' }), true);
    equal(signIn.getProof(request.requestId), null); equal(pairing.requestContext(request.requestId), null);
    equal(calls.filter((c) => new URL(c.url).pathname === '/identity')[0].options.headers['X-Plex-Token'], undefined);
    equal(calls.filter((c) => new URL(c.url).pathname === '/library/sections')[0].options.headers['X-Plex-Token'], 'fixture-server-token');
    equal((await readFile(join(directory, 'credentials.json'), 'utf8')).includes('fixture-account-token'), false);
    const other = pairing.begin({ label: 'Fixture TV' }); await signIn.start(other.requestId, admin); time += 5; mono += 5; await signIn.poll(other.requestId, admin);
    accountId = 'other-principal'; await rejects(() => pairing.approve(other.userCode, admin), 'provider_access_unverified'); accountId = 'principal-fixture';
    equal(store.listDevices(admin).length, 1);
    heldSections = gate();
    const approval = outcome(pairing.approve(other.userCode, admin));
    // Wait for the fixture sections request, with bounded event-loop turns.
    for (let i = 0; i < 50 && calls.filter((c) => new URL(c.url).pathname === '/library/sections').length < 2; i++) await new Promise((r) => setImmediate(r));
    equal(calls.filter((c) => new URL(c.url).pathname === '/library/sections').length, 2);
    signIn.cancel(other.requestId, admin); heldSections.release();
    equal((await approval).error.code, 'provider_access_unverified');
    await rejects(() => pairing.issue(other.deviceCode), 'authorization_pending'); equal(store.listDevices(admin).length, 1);

    await adapters.close();
    const scope = { configRevision: randomUUID(), scopeEpoch: randomUUID() };
    let verified = true;
    const canonical = {
      base: () => ({ ...scope }),
      getVerifiedLineup: () => verified ? { ...scope, consent: { accountToken: 'canonical-token-must-not-be-used',
        sources: [{ serverUrl: target, allowLanHttp: false, grant: { providerKind: 'plex', providerServerId: 'server-fixture',
          principalId: 'principal-fixture', libraryIds: ['1'] } }] } } : null,
      isVerifiedLineup: candidate => verified && candidate.configRevision === scope.configRevision && candidate.scopeEpoch === scope.scopeEpoch,
    };
    adapters = createPlexPairingAdapters({ ...options, plex: { clientId: options.plex.clientId }, canonical });
    const managed = adapters.pairing;
    await rejects(() => managed.begin({ label: 'Unknown source', providerServerId: 'unconfigured' }), 'pairing_unavailable');
    const next = managed.begin({ label: 'Fixture managed TV', providerServerId: 'server-fixture' });
    await rejects(() => managed.approve(next.userCode, admin), 'provider_access_unverified');
    await rejects(() => managed.proveDevice(next.userCode, { accountToken: 'fixture-device-account' }), 'invalid_device_code');
    accountId = 'restricted-principal';
    await rejects(() => managed.proveDevice(next.deviceCode, { accountToken: 'fixture-device-account' }), 'provider_access_unverified');
    await rejects(() => managed.approve(next.userCode, admin), 'provider_access_unverified');
    accountId = 'principal-fixture';
    equal(await managed.proveDevice(next.deviceCode, { accountToken: 'fixture-device-account' }), { state: 'provider_verified' });
    await managed.approve(next.userCode, admin);
    const device = await managed.issue(next.deviceCode);
    equal(store.getScopedDevice(device.token).scopeEpoch, scope.scopeEpoch);
    equal(calls.some(call => call.options.headers['X-Plex-Token'] === 'canonical-token-must-not-be-used'), false);
    equal(calls.some(call => call.options.headers['X-Plex-Token'] === 'fixture-device-account' && new URL(call.url).hostname === 'plex.tv'), true);
    equal(calls.some(call => call.options.headers['X-Plex-Token'] === 'fixture-device-account' && new URL(call.url).origin === target), false);
    equal((await readFile(join(directory, 'credentials.json'), 'utf8')).includes('fixture-device-account'), false);

    const pending = managed.begin({ label: 'Cancelled proof', providerServerId: 'server-fixture' });
    heldSections = gate();
    const previousCalls = calls.filter(call => new URL(call.url).pathname === '/library/sections').length;
    const proving = outcome(managed.proveDevice(pending.deviceCode, { accountToken: 'fixture-device-account' }));
    for (let i = 0; i < 50 && calls.filter((c) => new URL(c.url).pathname === '/library/sections').length === previousCalls; i++) {
      await new Promise(resolve => setImmediate(resolve));
    }
    equal(calls.filter(call => new URL(call.url).pathname === '/library/sections').length, previousCalls + 1);
    await rejects(() => managed.approve(pending.userCode, admin), 'approval_in_progress');
    await managed.cancel(pending.deviceCode);
    heldSections.release();
    equal((await proving).error.code, 'authorization_changed');

    time += 301; mono += 301; heldSections = undefined;
    equal(store.getScopedDevice(device.token), null);
    equal(store.getScopedDevice(device.token, { forRenewal: true }).id, device.deviceId);
    await rejects(() => adapters.renew(issued.token, 'fixture-device-account'), 'device_authentication_required');
    accountId = 'restricted-principal';
    await rejects(() => adapters.renew(device.token, 'fixture-device-account'), 'provider_access_denied');
    equal(store.getScopedDevice(device.token), null);
    accountId = 'principal-fixture';

    let renewHandler;
    renewalServer = createServer(async (request, response) => {
      if (!await renewHandler(request, response)) response.writeHead(404).end();
    });
    renewalServer.listen(0, '127.0.0.1');
    await once(renewalServer, 'listening');
    const host = '127.0.0.1:' + renewalServer.address().port;
    const ingress = createIngressPolicy({ origins: ['https://' + host, 'http://' + host],
      allowLanHttp: true, trustedProxyAddresses: ['127.0.0.1'] });
    renewHandler = createDeviceRenewalHandler({ ingress, credentials: store, renew: adapters.renew });
    const url = 'http://' + host + '/api/v1/device/';
    const send = (token, { protocol = 'https', path = 'renew', suffix = '', body = { accountToken: 'fixture-device-account' }, extraHeaders = {} } = {}) =>
      fetch(url + path + suffix, { method: 'POST', headers: { 'X-Forwarded-For': '192.168.1.5',
        'X-Forwarded-Proto': protocol, 'Content-Type': 'application/json', Authorization: 'Bearer ' + token, ...extraHeaders },
      body: JSON.stringify(body) });
    const authorization = { path: 'renew-authorization', body: {} };
    const proof = device.token + '.fixture-device-account';
    equal((await send(proof, authorization)).status, 404);
    renewHandler = createDeviceRenewalHandler({ ingress, credentials: store, renew: adapters.renew, enableAuthorizationRenewal: true });
    const beforeDenied = calls.length;
    const unsecured = await send(device.token, { protocol: 'http' });
    equal(unsecured.status, 403);
    equal(await unsecured.json(), { error: { code: 'provider_proof_requires_https' } });
    equal((await send(device.token, { suffix: '?token=ignored' })).status, 400);
    equal((await send(device.token, { body: { accountToken: 'fixture-device-account', scopeEpoch: scope.scopeEpoch } })).status, 400);
    equal((await send(issued.token)).status, 401);
    equal((await send(proof, { ...authorization, protocol: 'http' })).status, 403);
    equal((await send(device.token, authorization)).status, 401);
    equal((await send(issued.token + '.fixture-device-account', authorization)).status, 401);
    equal((await send(proof, { ...authorization, body: { accountToken: 'fixture-device-account' } })).status, 400);
    equal((await send(proof, { ...authorization, extraHeaders: { 'X-Plex-Token': 'fixture-device-account' } })).status, 400);
    equal((await send(proof, { ...authorization, extraHeaders: { Cookie: 'fixture=session' } })).status, 400);
    equal(calls.length, beforeDenied);
    accountId = 'restricted-principal';
    equal((await send(proof, authorization)).status, 403);
    equal(store.getScopedDevice(device.token), null);
    accountId = 'principal-fixture';
    const renewed = await send(proof, authorization);
    equal(renewed.status, 200);
    equal(renewed.headers.get('cache-control'), 'no-store');
    equal(await renewed.json(), { validUntil: time + 300 });
    equal(await (await send(proof, authorization)).json(), { validUntil: time + 300 }); // Retry after a lost response.
    equal(await (await send(device.token)).json(), { validUntil: time + 300 });
    verified = false;
    equal((await send(proof, authorization)).status, 503);
    verified = true;
    equal(store.getScopedDevice(device.token).id, device.deviceId);
    equal(store.getScopedDevice(device.token).scopeEpoch, scope.scopeEpoch);
    equal((await readFile(join(directory, 'credentials.json'), 'utf8')).includes('fixture-device-account'), false);
    await new Promise(resolve => renewalServer.close(resolve)); renewalServer = undefined;
    await adapters.close();
    await store.close();
    store = await openCredentialStore({ dataDirectory: directory, now });
    equal(store.getScopedDevice(device.token).grantValidUntil, time + 300);
    adapters = createPlexPairingAdapters({ ...options, credentials: store, plex: { clientId: options.plex.clientId }, canonical });

    heldSections = gate();
    const beforeRevoke = calls.filter(call => new URL(call.url).pathname === '/library/sections').length;
    const renewing = outcome(adapters.renew(device.token, 'fixture-device-account'));
    for (let i = 0; i < 50 && calls.filter(call => new URL(call.url).pathname === '/library/sections').length === beforeRevoke; i++) {
      await new Promise(resolve => setImmediate(resolve));
    }
    equal(calls.filter(call => new URL(call.url).pathname === '/library/sections').length, beforeRevoke + 1);
    await rejects(() => adapters.renew(device.token, 'fixture-device-account'), 'device_renewal_busy');
    try { equal(await store.revokeDevice(admin, device.deviceId), true); }
    finally { heldSections.release(); }
    equal((await renewing).error.code, 'device_scope_changed');
    await rejects(() => adapters.renew(device.token, 'fixture-device-account'), 'device_authentication_required');
    verified = false;
    await rejects(() => adapters.pairing.begin({ label: 'Unverified lineup', providerServerId: 'server-fixture' }), 'pairing_unavailable');
  } finally {
    if (renewalServer) await new Promise(resolve => renewalServer.close(resolve));
    await adapters?.close(); await store?.close(); await rm(temporary, { recursive: true, force: true });
  }
} else console.log('Plex pairing persistence checks: NOT RUN (Linux required)');
console.log(`server Plex sign-in smoke: ${checks} checks passed (fixture PIN, isolation, cancellation, bounds and durable issuance)`);
