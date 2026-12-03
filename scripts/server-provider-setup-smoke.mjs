#!/usr/bin/env node
// Actual setup/vault/runtime with deterministic provider fixtures, never accounts.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { bootstrapAdministrator, openCredentialStore } from '../server/credentials.mjs';
import { initializeProviderVault, openProviderVault } from '../server/provider-vault.mjs';
import { createAdminSessions } from '../server/admin-sessions.mjs';
import { createAdministratorAuthorizer } from '../server/admin-authorization.mjs';
import { createPlexIndexerSetup } from '../server/plex-indexer.mjs';
import { createPlexProfileRevalidator } from '../server/plex-profile.mjs';
import { createProviderMaintenance } from '../server/provider-maintenance.mjs';
import { createServerRuntime } from '../server/runtime.mjs';

const temporary = await mkdtemp(join(tmpdir(), 'nx-provider-setup-')), fixtures = [], gates = [];
let checks = 0, serial = 0, runtime;
const equal = (a, b) => { assert.deepEqual(a, b); checks++; };
const rejects = async (fn, codes) => { await assert.rejects(async () => fn(), (e) => codes.includes(e.code)); checks++; };
const outcome = (p) => p.then((value) => ({ value }), (error) => ({ error }));
function gate() { let release; const wait = new Promise((done) => { release = done; }); const g = { wait, release }; gates.push(g); return g; }
const origin = 'http://nostalgex.example.test:8080', media = 'https://media.example.test:32400';
const response = (value) => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });
async function fixture() {
  const directory = join(temporary, 'data-' + serial++), keyFile = directory + '.key', tokenFile = directory + '.admin';
  let time = 1800000000, mono = 0;
  const now = () => time, monotonicNow = () => mono;
  await bootstrapAdministrator({ dataDirectory: directory, tokenFile, now });
  const secret = (await readFile(tokenFile, 'utf8')).trim(), credentials = await openCredentialStore({ dataDirectory: directory, now });
  await initializeProviderVault({ dataDirectory: directory, keyFile });
  const vault = await openProviderVault({ dataDirectory: directory, keyFile, now });
  const sessions = createAdminSessions({ credentials, now: () => time * 1000, monotonicNow: () => mono * 1000 });
  const authorization = createAdministratorAuthorizer({ credentials, sessions });
  const f = { directory, keyFile, secret, credentials, vault, sessions, now, monotonicNow, calls: [], mode: 'ok', workers: [],
    advance(seconds) { time += seconds; mono += seconds; },
    login() { const input = { ...sessions.start({ administratorSecret: secret, origin, encrypted: false }), origin, encrypted: false };
      return { input, capability: sessions.createAuthorization(input), logout: () => sessions.logout(input) }; },
    async fetch(url, options) {
      f.calls.push({ url, options }); if (f.hook) await f.hook(url, options);
      const path = new URL(url).pathname;
      if (path === '/api/v2/pins') return response({ id: 7, code: 'FixtureStrongCode', expiresIn: 900 });
      if (path === '/api/v2/pins/7') return response({ id: 7, code: 'FixtureStrongCode', authToken: 'fixture-account-token' });
      if (path === '/api/v2/user') return response({ uuid: f.mode === 'principal' ? 'other-principal' : 'principal-fixture' });
      if (path === '/api/v2/resources') {
        const resource = { name: 'Fixture media', clientIdentifier: 'server-fixture', provides: 'server', accessToken: 'fixture-resource-token',
          connections: f.mode === 'origin' ? [{ uri: 'https://other.example.test' }] : [{ uri: media }, { uri: media + '/' },
            { uri: 'http://10.20.30.40:32400' }, { uri: 'http://192.0.2.1:32400' }, { uri: 'https://user:private@bad.example.test' }, { uri: media + '/path' }, { uri: 'file:///tmp' }] };
        return response(f.mode === 'duplicate' ? [resource, resource] : [resource]);
      }
      if (path === '/identity') return response({ MediaContainer: { machineIdentifier: f.mode === 'identity' ? 'wrong-server' : 'server-fixture' } });
      if (path === '/library/sections') return response({ MediaContainer: { Directory: [
        { key: f.mode === 'library-object' ? {} : '1', title: 'Films', type: 'movie' }, { key: '2', title: 'Shows', type: 'show' }, { key: '3', title: 'Music', type: 'artist' },
      ] } });
      throw new Error('Unexpected fixture URL');
    } };
  f.setup = createPlexIndexerSetup({ credentials, vault, clientId: 'client-fixture', administratorAuthorization: authorization, fetch: f.fetch, now, monotonicNow });
  fixtures.push(f); return f;
}
async function proof(f, login) { const start = await f.setup.start(login.capability); f.advance(5); await f.setup.poll(start.requestId, login.capability); return start.requestId; }
async function select(f, login, id, libraryIds = ['2']) {
  const choices = await f.setup.resources(id, login.capability);
  const choice = choices.connections.find((c) => !c.requiresLanHttp);
  await f.setup.libraries(id, choice.id, false, login.capability);
  return f.setup.complete(id, login.capability, libraryIds);
}
try {
  const expired = await fixture(), expiryOwner = expired.login();
  await expired.setup.start(expiryOwner.capability);
  expired.advance(299); expired.sessions.authorize(expiryOwner.input); expired.advance(2);
  equal(expired.setup.resume(expiryOwner.capability), { state: 'idle' });
  expiryOwner.logout(); await rejects(() => expired.setup.resume(expiryOwner.capability), ['admin_required']);
  const interfaces = await fixture(), interfaceOwner = interfaces.login();
  const ordinaryFetch = interfaces.fetch;
  const manySetup = createPlexIndexerSetup({ credentials: interfaces.credentials, vault: interfaces.vault, clientId: 'many-interfaces',
    administratorAuthorization: createAdministratorAuthorizer({ credentials: interfaces.credentials, sessions: interfaces.sessions }),
    now: interfaces.now, monotonicNow: interfaces.monotonicNow,
    fetch: async (url, options) => new URL(url).pathname === '/api/v2/resources' ? response([{ provides: 'server', clientIdentifier: 'server-fixture',
      accessToken: 'fixture-resource-token', connections: Array.from({ length: 12 }, (_, i) => ({ uri: `https://interface-${i}.example.test` })) }]) : ordinaryFetch(url, options) });
  interfaces.workers.push(manySetup);
  const manyStart = await manySetup.start(interfaceOwner.capability); interfaces.advance(5);
  await manySetup.poll(manyStart.requestId, interfaceOwner.capability);
  const manyServers = await manySetup.resources(manyStart.requestId, interfaceOwner.capability);
  equal(manyServers.connections.length, 8);
  equal(JSON.stringify(manyServers).includes('fixture-resource-token'), false);
  const f = await fixture(), owner = f.login(), other = f.login();
  equal(f.setup.resume(owner.capability), { state: 'idle' });
  const start = await f.setup.start(owner.capability), id = start.requestId;
  const resumeCalls = f.calls.length;
  equal(f.setup.resume(owner.capability), { state: 'pending', requestId: id, expiresIn: 300, interval: 5 });
  equal(f.setup.resume(other.capability), { state: 'idle' });
  equal(f.calls.length, resumeCalls);
  await rejects(() => f.setup.resources(id, owner.capability), ['provider_proof_required']);
  f.advance(5); equal(f.setup.resume(owner.capability).expiresIn, 295);
  equal((await f.setup.poll(id, owner.capability)).state, 'proof_ready');
  await rejects(() => f.setup.complete(id, owner.capability, ['1']), ['provider_selection_required']);
  const before = f.calls.length;
  await rejects(() => f.setup.resources(id, other.capability), ['indexer_setup_invalidated']); equal(f.calls.length, before);
  const choices = await f.setup.resources(id, owner.capability); equal(choices.connections.length, 2);
  equal(choices.connections.map((c) => c.origin).sort(), [media, 'http://10.20.30.40:32400'].sort());
  equal(f.calls.filter((c) => new URL(c.url).pathname === '/identity').length, 0); // No probing until explicit choice.
  for (const hidden of ['fixture-account-token', 'fixture-resource-token', 'principal-fixture', 'server-fixture', 'private@']) equal(JSON.stringify(choices).includes(hidden), false);
  const http = choices.connections.find((c) => c.requiresLanHttp), https = choices.connections.find((c) => !c.requiresLanHttp);
  const beforeHttp = f.calls.length;
  await rejects(() => f.setup.libraries(id, http.id, false, owner.capability), ['lan_http_confirmation_required']); equal(f.calls.length, beforeHttp);
  equal((await f.setup.libraries(id, http.id, true, owner.capability)).libraries.length, 2); // Routed private HTTP works with explicit opt-in.
  await rejects(() => f.setup.libraries(id, 'https://attacker.example.test', true, owner.capability), ['invalid_provider_selection']);
  await rejects(() => f.setup.complete(id, owner.capability, ['1']), ['provider_selection_required']);
  const libs = await f.setup.libraries(id, https.id, false, owner.capability);
  equal(libs.libraries, [{ id: '1', name: 'Films', type: 'movie' }, { id: '2', name: 'Shows', type: 'show' }]);
  for (const ids of [[], ['3'], ['1', '1'], ['unknown'], [{ id: '1' }]]) await rejects(() => f.setup.complete(id, owner.capability, ids), ['invalid_provider_selection']);
  const done = await f.setup.complete(id, owner.capability, ['2']); equal(done.state, 'configured');
  equal(f.vault.getVerifiedProfile().grant.libraryIds, ['2']); equal(f.vault.getVerifiedProfile().serverUrl, media);
  equal(f.calls.filter((c) => new URL(c.url).pathname === '/identity').every((c) => c.options.headers['X-Plex-Token'] === undefined), true);
  equal(f.calls.filter((c) => new URL(c.url).pathname === '/library/sections').every((c) => c.options.headers['X-Plex-Token'] === 'fixture-resource-token'), true);
  equal((await readFile(join(f.directory, 'provider-vault.json'), 'utf8')).includes('fixture-account-token'), false);

  for (const mode of ['principal', 'origin', 'identity']) {
    const g = await fixture(), login = g.login(), requestId = await proof(g, login);
    const row = (await g.setup.resources(requestId, login.capability)).connections.find((c) => !c.requiresLanHttp);
    g.mode = mode; await rejects(() => g.setup.libraries(requestId, row.id, false, login.capability), ['provider_access_denied']);
    equal(g.vault.getVerifiedProfile(), null); equal(g.calls.filter((c) => new URL(c.url).pathname === '/library/sections').length, 0);
  }
  const dup = await fixture(), dupLogin = dup.login(), dupId = await proof(dup, dupLogin); dup.mode = 'duplicate';
  await rejects(() => dup.setup.resources(dupId, dupLogin.capability), ['provider_unavailable']);
  const stale = await fixture(), staleLogin = stale.login(), staleId = await proof(stale, staleLogin);
  const old = (await stale.setup.resources(staleId, staleLogin.capability)).connections[0];
  await stale.setup.resources(staleId, staleLogin.capability);
  await rejects(() => stale.setup.libraries(staleId, old.id, false, staleLogin.capability), ['invalid_provider_selection']);
  const malformed = await fixture(), malformedLogin = malformed.login(), malformedId = await proof(malformed, malformedLogin);
  const malformedChoice = (await malformed.setup.resources(malformedId, malformedLogin.capability)).connections[0]; malformed.mode = 'library-object';
  await rejects(() => malformed.setup.libraries(malformedId, malformedChoice.id, false, malformedLogin.capability), ['provider_unavailable']);

  const cancelled = await fixture(), cancelLogin = cancelled.login(), cancelId = await proof(cancelled, cancelLogin), entered = gate(), held = gate();
  cancelled.hook = async () => { entered.release(); await held.wait; };
  const listing = outcome(cancelled.setup.resources(cancelId, cancelLogin.capability)); await entered.wait; cancelLogin.logout(); held.release();
  equal((await listing).error.code, 'indexer_setup_invalidated'); equal(cancelled.vault.readForRevalidation(), null);

  // A newer explicit setup must keep its verified status even if an older
  // background refresh finishes afterward against the previous generation.
  const concurrent = await fixture(), concurrentLogin = concurrent.login();
  await select(concurrent, concurrentLogin, await proof(concurrent, concurrentLogin), ['1']);
  const timers = new Map();
  const maintenance = createProviderMaintenance({ vault: concurrent.vault,
    revalidator: createPlexProfileRevalidator({ credentials: concurrent.credentials, vault: concurrent.vault, fetch: concurrent.fetch, now: concurrent.now, monotonicNow: concurrent.monotonicNow }),
    now: concurrent.now, monotonicNow: concurrent.monotonicNow, setTimer(fn) { const timer = { fn }; timers.set(timer, timer); return timer; }, clearTimer(t) { timers.delete(t); } });
  concurrent.workers.push(maintenance); await maintenance.start(); concurrent.advance(120);
  const oldEntered = gate(), oldHeld = gate(); let hold = true;
  concurrent.hook = async () => { if (hold) { hold = false; oldEntered.release(); await oldHeld.wait; } };
  maintenance.refresh(); await oldEntered.wait;
  const changed = await select(concurrent, concurrentLogin, await proof(concurrent, concurrentLogin), ['2']);
  maintenance.configurationChanged(changed); oldHeld.release(); await maintenance.start();
  equal(maintenance.status().state, 'verified'); equal(concurrent.vault.getVerifiedProfile().grant.libraryIds, ['2']); equal(timers.size, 1);

  // Mount the actual runtime and complete one full API flow. Only the existing
  // five-second native PIN poll interval uses real time; no provider account.
  const web = await fixture(); await web.setup.close(); web.sessions.close(); await web.vault.close(); await web.credentials.close();
  runtime = await createServerRuntime({ env: { NOSTALGEX_SERVER_MODE: 'on', NOSTALGEX_ADMIN_MODE: 'on', NOSTALGEX_ALLOW_LAN_HTTP: 'on',
    NOSTALGEX_SERVER_DATA_DIR: web.directory, NOSTALGEX_SERVER_ORIGINS: JSON.stringify([origin]), NOSTALGEX_PROVIDER_MODE: 'on', NOSTALGEX_PROVIDER_KEY_FILE: web.keyFile }, fetch: web.fetch });
  runtime.server.listen(0, '127.0.0.1'); await once(runtime.server, 'listening');
  async function ask(path, headers = {}, body, method = 'POST') {
    return new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: runtime.server.address().port, path, method, agent: false,
        headers: { Host: 'nostalgex.example.test:8080', Origin: origin, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers } }, (res) => {
        let text = ''; res.setEncoding('utf8'); res.on('data', (part) => text += part);
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(text), text }));
      }); req.on('error', reject); req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  }
  const session = await ask('/api/v1/admin/session', {}, { administratorSecret: web.secret }); equal(session.status, 201);
  const headers = { Cookie: session.headers['set-cookie'][0].split(';')[0], 'X-Nostalgex-CSRF': session.body.csrfToken };
  const base = '/api/v1/admin/provider/setup/';
  equal((await ask(base + 'resume')).status, 401);
  equal((await ask(base + 'resume', { Cookie: headers.Cookie })).status, 403);
  equal((await ask(base + 'resume', headers, {})).status, 413);
  equal((await ask(base + 'resume?fixture=query', headers)).status, 400);
  equal((await ask(base + 'resume', headers, undefined, 'GET')).status, 405);
  equal((await ask(base + 'resume', headers)).body, { state: 'idle' });
  equal((await ask(base + 'start')).status, 401);
  equal((await ask(base + 'start', { Cookie: headers.Cookie })).status, 403);
  equal((await ask(base + 'start?token=fixture', headers)).status, 400);
  const started = await ask(base + 'start', headers); equal(started.status, 201);
  const requestId = started.body.requestId;
  const resumed = await ask(base + 'resume', headers);
  equal(resumed.body.state, 'pending'); equal(resumed.body.requestId, requestId);
  equal((await ask(base + 'poll', headers, { requestId })).status, 429);
  await delay(5100);
  equal((await ask(base + 'poll', headers, { requestId })).body.state, 'proof_ready');
  const servers = await ask(base + 'resources', headers, { requestId }); equal(servers.status, 200);
  equal((await ask(base + 'libraries', headers, { requestId, connectionId: servers.body.connections.find((c) => !c.requiresLanHttp).id, allowLanHttp: false })).status, 200);
  equal((await ask(base + 'complete', headers, { requestId, libraryIds: ['2'], confirm: false })).status, 400);
  equal((await ask(base + 'complete', headers, { requestId, libraryIds: ['2'], confirm: true, accountToken: 'client-must-not-supply' })).status, 400);
  const committed = await ask(base + 'complete', headers, { requestId, libraryIds: ['2'], confirm: true }); equal(committed.status, 200); equal(committed.body.state, 'configured');
  equal(Object.keys(committed.body).sort(), ['state', 'verifiedUntil']);
  for (const value of [web.secret, 'fixture-account-token', 'fixture-resource-token']) equal(committed.text.includes(value), false);
  equal((await ask('/api/v1/admin/provider/status', headers, undefined, 'GET')).body.state, 'verified');
  equal((await ask('/api/v1/status', {}, undefined, 'GET')).body.pairing.available, false);
  equal((await ask(base + 'resume', headers)).body, { state: 'idle' });
  const abandoned = await ask(base + 'start', headers);
  equal((await ask(base + 'cancel', headers, { requestId: abandoned.body.requestId })).body.state, 'cancelled');
  equal((await ask('/api/v1/admin/provider/status', headers, undefined, 'GET')).body.state, 'verified');
  const slowStart = await ask(base + 'start', headers); equal(slowStart.status, 201);
  const arrived = once(runtime.server, 'request'); let upload;
  const slowReply = new Promise((resolve, reject) => {
    upload = request({ host: '127.0.0.1', port: runtime.server.address().port, path: base + 'cancel', method: 'POST', agent: false,
      headers: { Host: 'nostalgex.example.test:8080', Origin: origin, 'Content-Type': 'application/json', ...headers } }, (res) => {
      res.resume(); res.on('end', () => resolve(res.statusCode));
    }); upload.on('error', reject); upload.write('{"requestId":');
  });
  await arrived; equal((await ask('/api/v1/admin/session', headers, undefined, 'DELETE')).status, 200);
  upload.end(JSON.stringify(slowStart.body.requestId) + '}'); equal(await slowReply, 401);
  await runtime.close(); runtime = undefined;
  const saved = await openProviderVault({ dataDirectory: web.directory, keyFile: web.keyFile });
  equal(saved.getVerifiedProfile(), null); equal(saved.readForRevalidation().grant.libraryIds, ['2']); await saved.close();
  console.log(`server-provider-setup smoke: ${checks} checks passed (independent consent, registered choices, real runtime API, fixture Plex)`);
} finally {
  for (const g of gates) g.release(); await runtime?.close();
  for (const f of fixtures) { await f.setup.close().catch(() => {}); for (const worker of f.workers) await worker.close().catch(() => {});
    f.sessions.close(); await f.vault.close(); await f.credentials.close(); }
  await rm(temporary, { recursive: true, force: true });
}
