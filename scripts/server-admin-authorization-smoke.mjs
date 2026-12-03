#!/usr/bin/env node
// Opaque session authority and real disposable stores; all Plex replies fixtures.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { bootstrapAdministrator, openCredentialStore } from '../server/credentials.mjs';
import { initializeProviderVault, openProviderVault } from '../server/provider-vault.mjs';
import { createAdminSessions } from '../server/admin-sessions.mjs';
import { createAdministratorAuthorizer } from '../server/admin-authorization.mjs';
import { createPlexIndexerSetup } from '../server/plex-indexer.mjs';
import { createPlexPairingAdapters } from '../server/plex-pairing.mjs';
import { createPairingService } from '../server/pairing-service.mjs';
import { createAdminRequestAuthorizer } from '../server/admin-session-http.mjs';
import { createIngressPolicy } from '../server/ingress.mjs';

let checks = 0, serial = 0;
const equal = (a, b) => { assert.deepEqual(a, b); checks++; };
const outcome = (p) => p.then((value) => ({ value }), (error) => ({ error }));
const rejects = async (fn, codes) => { await assert.rejects(async () => fn(), (e) => codes.includes(e.code)); checks++; };
const temporary = await mkdtemp(join(tmpdir(), 'nx-admin-authority-')), fixtures = [], gates = [];
function gate() { let release; const wait = new Promise((done) => { release = done; }); const g = { wait, release }; gates.push(g); return g; }
const context = { origin: 'http://nostalgex.example.test:8080', encrypted: false };
const grant = { providerKind: 'plex', providerServerId: 'server-fixture', principalId: 'principal-fixture', libraryIds: ['1'] };
const plex = { serverUrl: 'https://media.example.test:32400', providerServerId: grant.providerServerId, indexerPrincipalId: grant.principalId, libraryIds: grant.libraryIds, clientId: 'client-fixture' };
const response = (value) => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });
async function fixture() {
  const directory = join(temporary, 'data-' + serial++), tokenFile = directory + '.admin', keyFile = directory + '.vault-key';
  let time = 1800000000, mono = 0;
  const now = () => time, monotonicNow = () => mono;
  await bootstrapAdministrator({ dataDirectory: directory, tokenFile, now });
  const secret = (await readFile(tokenFile, 'utf8')).trim();
  const credentials = await openCredentialStore({ dataDirectory: directory, now });
  await initializeProviderVault({ dataDirectory: directory, keyFile });
  const vault = await openProviderVault({ dataDirectory: directory, keyFile, now });
  const sessions = createAdminSessions({ credentials, now: () => time * 1000, monotonicNow: () => mono * 1000 });
  let rootChecks = 0;
  const authorization = createAdministratorAuthorizer({ sessions, credentials: { ...credentials, authenticate() { rootChecks++; throw new Error('Root proof must not be reused'); } } });
  const f = { directory, keyFile, secret, credentials, vault, sessions, authorization, now, monotonicNow, closers: [], calls: [],
    advance(seconds) { time += seconds; mono += seconds; }, rootChecks: () => rootChecks,
    login() { const session = sessions.start({ administratorSecret: secret, ...context }); const input = { ...session, ...context };
      return { input, capability: sessions.createAuthorization(input), logout: () => sessions.logout(input) }; },
    async rotate() { await credentials.rotateAdministrator(secret, directory + '.rotated'); },
    async fetch(url, options) {
      f.calls.push({ url, options });
      if (f.hook) { const result = await f.hook(url, options); if (result) return result; }
      const path = new URL(url).pathname;
      if (path === '/api/v2/pins') return response({ id: 1, code: 'FixtureStrongCode', expiresIn: 900 });
      if (path === '/api/v2/pins/1') return response({ id: 1, code: 'FixtureStrongCode', authToken: 'fixture-account-token' });
      if (path === '/api/v2/user') return response({ uuid: grant.principalId });
      if (path === '/api/v2/resources') return response([{ clientIdentifier: grant.providerServerId, provides: 'server', accessToken: 'fixture-resource-token', connections: [{ uri: plex.serverUrl }] }]);
      if (path === '/identity') return response({ MediaContainer: { machineIdentifier: grant.providerServerId } });
      if (path === '/library/sections') return response({ MediaContainer: { Directory: [{ key: '1', type: 'movie' }] } });
      throw new Error('Unexpected fixture request');
    } };
  fixtures.push(f); return f;
}
function setup(f, vault = f.vault) {
  const result = createPlexIndexerSetup({ credentials: f.credentials, administratorAuthorization: f.authorization, vault,
    clientId: plex.clientId, selection: plex, fetch: f.fetch, now: f.now, monotonicNow: f.monotonicNow });
  f.closers.push(() => result.close()); return result;
}
function pairing(f, credentials = f.credentials, resolveAccessProof = async ({ requestId }) => ({ requestId, grant, verifiedUntil: f.now() + 300 })) {
  const result = createPairingService({ credentials, administratorAuthorization: f.authorization, resolveAccessProof, now: f.now, monotonicNow: f.monotonicNow });
  f.closers.push(() => result.close()); return result;
}
async function consent(f, worker, login) {
  const started = await worker.start(login.capability); f.advance(5);
  equal((await worker.poll(started.requestId, login.capability)).state, 'proof_ready'); return started.requestId;
}
async function approved(f, worker, login) {
  const request = worker.begin({ label: 'Fixture TV' }); await worker.approve(request.userCode, login.capability); return request;
}
try {
  const f = await fixture(), a = f.login(), b = f.login();
  const actor = f.authorization.authenticate(a.capability);
  equal(actor.id, f.credentials.authenticate(f.secret).id); equal(actor.isCurrent(), true); equal(Object.isFrozen(actor), true);
  equal(f.sessions.createAuthorization(a.input), a.capability);
  equal(actor.binding === f.authorization.authenticate(b.capability).binding, false);
  equal(JSON.stringify(a.capability), '{}'); equal(Object.isFrozen(a.capability), true);
  for (const input of [f.secret, a.input.sessionToken, a.input.csrfToken, {}, { role: 'admin', id: actor.id }, JSON.parse(JSON.stringify(a.capability)), null]) {
    equal(f.authorization.authenticate(input), null);
  }
  equal(f.rootChecks(), 0);
  await rejects(() => f.sessions.createAuthorization({ ...a.input, csrfToken: b.input.csrfToken }), ['csrf_required']);
  await rejects(() => f.sessions.createAuthorization({ ...a.input, origin: 'http://evil.example.test' }), ['admin_authentication_required']);
  const other = await fixture(); equal(other.authorization.authenticate(a.capability), null);
  const authorizeRequest = createAdminRequestAuthorizer({ sessions: f.sessions,
    ingress: createIngressPolicy({ origins: [context.origin], allowLanHttp: true }) });
  function httpInput(extra = {}) {
    const headers = { host: 'nostalgex.example.test:8080', origin: context.origin,
      cookie: 'nostalgex_admin=' + a.input.sessionToken, 'x-nostalgex-csrf': a.input.csrfToken, ...extra };
    return { socket: { remoteAddress: '10.20.30.40' }, method: 'POST', url: '/api/v1/admin/provider/setup', headers, rawHeaders: Object.entries(headers).flat() };
  }
  equal(authorizeRequest(httpInput()).authorization, a.capability);
  for (const [extra, code] of [[{ 'x-nostalgex-csrf': 'invalid' }, 'csrf_required'],
    [{ origin: 'http://evil.example.test' }, 'origin_denied'], [{ authorization: 'Bearer ' + f.secret }, 'authorization_header_not_allowed'],
    [{ cookie: 'nostalgex_admin=' + f.secret }, 'admin_authentication_required']]) {
    await rejects(() => authorizeRequest(httpInput(extra)), [code]);
  }
  a.logout(); equal(actor.isCurrent(), false); equal(f.authorization.authenticate(a.capability), null);
  equal(f.authorization.authenticate(b.capability).isCurrent(), true);
  const legacy = createAdministratorAuthorizer({ credentials: f.credentials }).authenticate(f.secret);
  equal(legacy.isCurrent(), true); equal(JSON.stringify(legacy).includes(f.secret), false);
  await f.rotate(); equal(legacy.isCurrent(), false); equal(f.authorization.authenticate(b.capability), null);

  const idle = await fixture(), idleLogin = idle.login(), idleActor = idle.authorization.authenticate(idleLogin.capability);
  idle.advance(299); equal(idleActor.isCurrent(), true); idle.advance(1); equal(idleActor.isCurrent(), false); // No background idle renewal.
  const closed = await fixture(), closedLogin = closed.login(); closed.sessions.close(); equal(closed.authorization.authenticate(closedLogin.capability), null);

  const normal = await fixture(), owner = normal.login(), foreign = normal.login(), indexer = setup(normal);
  await rejects(() => indexer.start(normal.secret), ['admin_required']); equal(normal.calls.length, 0);
  const id = await consent(normal, indexer, owner);
  await rejects(() => indexer.poll(id, foreign.capability), ['indexer_setup_invalidated']);
  await rejects(() => indexer.cancel(id, foreign.capability), ['indexer_setup_invalidated']);
  const configured = await indexer.complete(id, owner.capability); equal(configured.state, 'configured');
  equal(normal.rootChecks(), 0);
  for (const hidden of [normal.secret, owner.input.sessionToken, owner.input.csrfToken, 'fixture-account-token']) equal(JSON.stringify(configured).includes(hidden), false);
  owner.logout(); equal(normal.vault.getVerifiedProfile().grant.principalId, grant.principalId);
  equal((await indexer.revalidate()).state, 'configured'); // Committed headless consent outlives a browser session.

  const pin = await fixture(), pinOwner = pin.login(), pinEntered = gate(), pinHeld = gate();
  pin.hook = async (url) => { if (new URL(url).pathname === '/api/v2/pins') { pinEntered.release(); await pinHeld.wait; } };
  const pinWorker = setup(pin), pinStart = outcome(pinWorker.start(pinOwner.capability));
  await pinEntered.wait; pinOwner.logout(); pinHeld.release();
  equal((await pinStart).error.code, 'signin_invalidated'); equal(pin.vault.getVerifiedProfile(), null);

  for (const action of ['logout', 'rotate', 'expiry']) {
    const g = await fixture(), login = g.login(), worker = setup(g), requestId = await consent(g, worker, login);
    const entered = gate(), held = gate();
    g.hook = async (url) => { if (new URL(url).pathname === '/library/sections') { entered.release(); await held.wait; } };
    const finishing = outcome(worker.complete(requestId, login.capability)); await entered.wait;
    if (action === 'logout') login.logout();
    if (action === 'rotate') await g.rotate();
    if (action === 'expiry') g.advance(300);
    held.release(); equal(['indexer_setup_invalidated', 'provider_proof_required'].includes((await finishing).error.code), true);
    equal(g.vault.getVerifiedProfile(), null); equal(g.vault.readForRevalidation(), null);
  }
  // A vault decision must recheck authority in its serialized write and after
  // persistence. Revocation before write is clean; after write is uncertain.
  for (const phase of ['before', 'after']) {
    const g = await fixture(), login = g.login();
    const worker = setup(g, { ...g.vault, saveVerifiedProfile: (profile, options) => g.vault.saveVerifiedProfile(profile, {
      authorize: (point) => { if (point === phase) login.logout(); return options.authorize(point); },
    }) });
    const requestId = await consent(g, worker, login);
    await rejects(() => worker.complete(requestId, login.capability), ['provider_authorization_changed']);
    equal(g.vault.getVerifiedProfile(), null); equal(g.vault.isAvailable(), phase === 'before');
  }

  // PIN proof cannot be adopted by another session of the same administrator.
  const assembly = await fixture(), assemblyOwner = assembly.login(), assemblyForeign = assembly.login();
  const adapters = createPlexPairingAdapters({ credentials: assembly.credentials, administratorAuthorization: assembly.authorization, plex, fetch: assembly.fetch, now: assembly.now, monotonicNow: assembly.monotonicNow });
  assembly.closers.push(() => adapters.close());
  const request = adapters.pairing.begin({ label: 'TV' }); await adapters.signIn.start(request.requestId, assemblyOwner.capability);
  assembly.advance(5);
  await rejects(() => adapters.signIn.poll(request.requestId, assemblyForeign.capability), ['signin_invalidated']);
  await adapters.signIn.poll(request.requestId, assemblyOwner.capability);
  const count = assembly.calls.length;
  await rejects(() => adapters.pairing.approve(request.userCode, assemblyForeign.capability), ['provider_access_unverified']);
  equal(assembly.calls.length, count);
  await adapters.pairing.approve(request.userCode, assemblyOwner.capability);
  const issued = await adapters.pairing.issue(request.deviceCode); equal(assembly.credentials.authenticate(issued.token).role, 'device');

  const revoked = await fixture(), revokedOwner = revoked.login(), revokedService = pairing(revoked);
  const revokedRequest = await approved(revoked, revokedService, revokedOwner); revokedOwner.logout();
  await rejects(() => revokedService.issue(revokedRequest.deviceCode), ['authorization_changed']);
  equal(revoked.credentials.listDevices(revoked.secret).length, 0);

  // Target the final synchronous domain guard, after the provider coordinator
  // has returned its proof but before the domain publishes the approval.
  const late = await fixture(), lateLogin = late.login();
  const lateService = pairing(late, late.credentials, async ({ requestId }) => {
    queueMicrotask(() => queueMicrotask(() => lateLogin.logout()));
    return { requestId, grant, verifiedUntil: late.now() + 300 };
  });
  const lateRequest = lateService.begin({ label: 'TV' });
  await rejects(() => lateService.approve(lateRequest.userCode, lateLogin.capability), ['authorization_changed']);
  equal(lateService.poll(lateRequest.deviceCode).state, 'pending');
  const denied = await fixture(), denyLogin = denied.login(), denyService = pairing(denied);
  const denyRequest = denyService.begin({ label: 'TV' }), denying = outcome(denyService.deny(denyRequest.userCode, denyLogin.capability));
  denyLogin.logout(); equal((await denying).error.code, 'authorization_changed'); equal(denyService.poll(denyRequest.deviceCode).state, 'pending');

  const prewrite = await fixture(), prewriteLogin = prewrite.login(), prewriteActor = prewrite.authorization.authenticate(prewriteLogin.capability);
  const before = await readFile(join(prewrite.directory, 'credentials.json'), 'utf8'); let firstCheck = true;
  await rejects(() => prewrite.credentials.issueVerifiedDevice({ deviceCode: randomBytes(32).toString('base64url'), label: 'TV', grant,
    pairingExpiresAt: prewrite.now() + 300, grantValidUntil: prewrite.now() + 300, administratorId: prewriteActor.id,
    authorize() { if (firstCheck) { firstCheck = false; queueMicrotask(() => prewriteLogin.logout()); } return prewriteActor.isCurrent(); },
  }), ['admin_authorization_changed']);
  equal(await readFile(join(prewrite.directory, 'credentials.json'), 'utf8'), before); equal(prewrite.credentials.isAvailable(), true);

  // Check revocation before queued persistence and after persistence but before
  // delivery. The latter durably discards the new credential, retaining receipt.
  for (const phase of ['queued', 'persisted']) {
    const g = await fixture(), login = g.login(), entered = gate(), held = gate(); let captured;
    const wrapped = { ...g.credentials, issueVerifiedDevice: async (options) => {
      if (phase === 'persisted') captured = await g.credentials.issueVerifiedDevice(options);
      entered.release(); await held.wait;
      return phase === 'persisted' ? captured : g.credentials.issueVerifiedDevice(options);
    } };
    const worker = pairing(g, wrapped), req = await approved(g, worker, login), issuing = outcome(worker.issue(req.deviceCode));
    await entered.wait; login.logout(); held.release();
    equal((await issuing).error.code, phase === 'queued' ? 'admin_authorization_changed' : 'authorization_changed');
    equal(g.credentials.listDevices(g.secret).length, 0);
    if (captured) {
      equal(g.credentials.authenticate(captured.token), null);
      equal(g.credentials.findIssuedDevice(g.secret, req.deviceCode), { deviceId: captured.deviceId, active: false });
      await worker.close(); await g.credentials.close();
      const reopened = await openCredentialStore({ dataDirectory: g.directory, now: g.now });
      equal(reopened.authenticate(captured.token), null); await reopened.close();
    }
  }
  console.log(`server-admin-authorization smoke: ${checks} checks passed (opaque session authority, fixture Plex, real vault/issuance races)`);
} finally {
  for (const g of gates) g.release();
  for (const f of fixtures) {
    for (const close of f.closers) await close().catch(() => {});
    f.sessions.close(); await f.vault.close(); await f.credentials.close();
  }
  await rm(temporary, { recursive: true, force: true });
}
