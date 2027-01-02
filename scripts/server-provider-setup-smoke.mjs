#!/usr/bin/env node
// Actual setup/vault/runtime with deterministic provider fixtures, never accounts.
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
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
import { openRokuMessage, sealRokuMessage } from '../server/roku-http-channel.mjs';
import { createLineupDraftValidator } from '../server/lineup-draft.mjs';
import { createLineupStaging } from '../server/lineup-staging.mjs';
import { createPlexLineupConsent } from '../server/plex-lineup-consent.mjs';

const temporary = await mkdtemp(join(tmpdir(), 'nx-provider-setup-')), fixtures = [], gates = [];
let checks = 0, serial = 0, runtime;
const equal = (a, b) => { assert.deepEqual(a, b); checks++; };
const rejects = async (fn, codes) => { await assert.rejects(async () => fn(), (e) => codes.includes(e.code)); checks++; };
const outcome = (p) => p.then((value) => ({ value }), (error) => ({ error }));
function gate() { let release; const wait = new Promise((done) => { release = done; }); const g = { wait, release }; gates.push(g); return g; }
const origin = 'http://nostalgex.example.test:8080', media = 'https://media.example.test:32400';
const response = (value) => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });
const catalog = JSON.parse(await readFile(new URL('../channels.json', import.meta.url), 'utf8'));
const draft = { schemaVersion: 1, providerKind: 'plex', sources: [
  { providerServerId: 'second-source', libraryIds: ['1'] }, { providerServerId: 'server-fixture', libraryIds: ['2', '1'] },
], lineup: { catalogVersion: catalog.version, channels: [], collections: [], enabledBundleIds: [], enabledFranchiseIds: [],
  disabledFranchiseIds: [], schedule: { timezone: 'UTC', episodeOrder: 'classic', watershed: false } } };
const stageBody = { expectedRevision: null, draft };
const firstRoute = 'https://first-consent.example.test', secondRoute = 'https://second-consent.example.test';
function useLineupProvider(f) {
  const originalFetch = f.fetch;
  f.fetch = async (url, options) => {
    const { origin, pathname } = new URL(url);
    const libraryItems = /^\/library\/sections\/\d+\/all$/.test(pathname);
    const collections = pathname === '/library/sections/1/collections' || pathname === '/library/collections/400/children';
    if (!libraryItems && !collections && !['/api/v2/resources', '/identity', '/library/sections'].includes(pathname)) return originalFetch(url, options);
    f.calls.push({ url, options }); if (f.hook) await f.hook(url, options);
    if (pathname === '/api/v2/resources') {
      const resource = (clientIdentifier, accessToken, connections) => ({ clientIdentifier, provides: 'server', accessToken, connections });
      const first = resource('server-fixture', 'fixture-first-resource', [{ uri: firstRoute }, { uri: 'http://10.40.0.8:32400', local: true }]);
      const second = resource('second-source', 'fixture-second-resource', f.mode === 'http-only'
        ? [{ uri: 'http://10.40.0.9:32400', local: true }, { uri: 'http://198.51.100.9' }]
        : [{ uri: secondRoute, local: f.mode !== 'try-other-route' }, { uri: 'https://mismatch.example.test', local: f.mode === 'try-other-route' }]);
      const extra = resource('extra-source', 'fixture-extra-resource', [{ uri: 'https://extra.example.test' }]);
      return response([first, extra, ...(f.mode === 'missing-source' ? [] : f.mode === 'duplicate-source' ? [second, second] : [second])]);
    }
    const isFirst = [firstRoute, 'http://10.40.0.8:32400'].includes(origin);
    if (pathname === '/identity') {
      equal(options.headers['X-Plex-Token'], undefined);
      if (origin === firstRoute && f.mode === 'tls-error') throw new TypeError('fixture TLS error');
      if (f.mode === 'no-dns' || f.mode === 'tls-hostname') {
        const code = f.mode === 'no-dns' ? 'ENOTFOUND' : 'ERR_TLS_CERT_ALTNAME_INVALID';
        throw new TypeError('fixture connection failure', { cause: { code } });
      }
      const id = origin === 'https://mismatch.example.test' ? 'unexpected-source' : isFirst ? 'server-fixture'
        : f.mode === 'wrong-identity' ? 'wrong-source' : f.mode === 'no-identity' ? undefined : 'second-source';
      return response({ MediaContainer: { machineIdentifier: id } });
    }
    equal(options.headers['X-Plex-Token'], isFirst ? 'fixture-first-resource' : 'fixture-second-resource');
    const fixtureMovies = ['Distant Horizon', 'Autumn Letters', 'Midnight Bicycle'].map((title, index) => ({
      ratingKey: String(100 + index), title, type: 'movie', duration: 90000,
    }));
    if (collections) return response({ MediaContainer: { librarySectionID: '1', Metadata: pathname.endsWith('/collections')
      ? [{ ratingKey: '400', type: 'collection', title: 'Fixture Picks' }] : fixtureMovies } });
    if (libraryItems) {
      const section = pathname.split('/')[3], type = new URL(url).searchParams.get('type');
      const rows = type === '1' ? (isFirst ? fixtureMovies.slice(0, 1) : fixtureMovies) : type === '2'
        ? [{ ratingKey: '200', type: 'show' }] : [{ ratingKey: '201', type: 'episode', duration: 90000, grandparentRatingKey: '200' }];
      return response({ MediaContainer: { librarySectionID: section, Metadata: rows, totalSize: rows.length } });
    }
    const rows = [{ key: '1', type: 'movie' }, { key: '2', type: 'show' }, { key: '99', type: 'show' }];
    return response({ MediaContainer: { Directory: f.mode === 'missing-library' && !isFirst ? rows.slice(1)
      : f.mode === 'duplicate-library' && !isFirst ? [rows[0], rows[0]] : rows } });
  };
}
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
  const f = { directory, keyFile, secret, credentials, vault, sessions, authorization, now, monotonicNow, calls: [], mode: 'ok', workers: [],
    advance(seconds) { time += seconds; mono += seconds; },
    login() { const input = { ...sessions.start({ administratorSecret: secret, origin, encrypted: false }), origin, encrypted: false };
      return { input, capability: sessions.createAuthorization(input), logout: () => sessions.logout(input) }; },
    async fetch(url, options) {
      f.calls.push({ url, options }); if (f.hook) await f.hook(url, options);
      const path = new URL(url).pathname;
      if (path === '/api/v2/pins') return response({ id: 7, code: 'FixtureStrongCode', expiresIn: 900 });
      if (path === '/api/v2/pins/7') return response({ id: 7, code: 'FixtureStrongCode', authToken: 'fixture-account-token' });
      if (path === '/api/v2/user') return response({ uuid: f.mode === 'principal' ||
        options.headers['X-Plex-Token'] === 'fixture-other-editor-proof' ? 'other-principal' : 'principal-fixture' });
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
  for (const [code, expected] of [['ERR_TLS_CERT_ALTNAME_INVALID', 'provider_tls_hostname_mismatch'],
    ['ENOTFOUND', 'provider_dns_unavailable'], ['EAI_AGAIN', 'provider_dns_unavailable']]) {
    const beforeFailure = f.calls.length;
    f.hook = url => {
      if (url === media + '/identity') throw new TypeError('fetch failed', { cause: { code } });
    };
    await rejects(() => f.setup.libraries(id, https.id, true, owner.capability), [expected]);
    equal(f.calls.slice(beforeFailure).filter(c => c.url.endsWith('/identity')).map(c => c.url), [media + '/identity']);
    equal(f.calls.slice(beforeFailure).some(c => c.url.endsWith('/library/sections')), false);
  }
  f.hook = undefined;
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

  const lineup = await fixture(); useLineupProvider(lineup);
  const staging = createLineupStaging({ administratorAuthorization: lineup.authorization,
    validate: createLineupDraftValidator({ catalog, providerKind: 'plex' }),
    now: () => lineup.now() * 1000, monotonicNow: () => lineup.monotonicNow() * 1000 });
  const consent = createPlexLineupConsent({ ...lineup, clientId: 'client-fixture', staging, administratorAuthorization: lineup.authorization });
  lineup.workers.push(consent);
  const ownerLineup = lineup.login(), foreign = lineup.login(), capability = ownerLineup.capability;
  let staged = staging.begin(capability)(stageBody);
  const startLineup = async (allowLanHttp = false) => (await consent.start(staged.draftId, capability, allowLanHttp)).requestId;
  const pollLineup = async id => { lineup.advance(5); equal((await consent.poll(id, capability)).state, 'proof_ready'); };
  lineup.advance(15);
  const lineupId = await startLineup();
  equal(consent.resume(capability).expiresIn, 285);
  equal(consent.resume(foreign.capability), { state: 'idle' });
  await rejects(() => consent.poll(lineupId, foreign.capability), ['lineup_consent_invalidated']);
  await rejects(() => consent.verify(lineupId, capability), ['provider_proof_required']);
  await pollLineup(lineupId);
  for (const [mode, code] of Object.entries({ 'missing-source': 'provider_access_denied', 'duplicate-source': 'provider_unavailable',
    'wrong-identity': 'provider_access_denied', 'no-identity': 'provider_access_denied', 'missing-library': 'provider_access_denied',
    'no-dns': 'provider_dns_unavailable', 'tls-hostname': 'provider_tls_hostname_mismatch',
    'duplicate-library': 'provider_unavailable', 'http-only': 'lan_http_confirmation_required' })) {
    lineup.mode = mode; lineup.calls.length = 0;
    await rejects(() => consent.verify(lineupId, capability), [code]);
    await rejects(() => consent.getVerified(lineupId, capability), ['provider_proof_required']);
    if (['wrong-identity', 'no-identity', 'missing-source', 'duplicate-source', 'no-dns', 'tls-hostname'].includes(mode)) {
      equal(lineup.calls.some(c => c.url === secondRoute + '/library/sections'), false);
    }
    equal(lineup.calls.some(c => c.url.startsWith('https://extra.example.test') || c.url.startsWith('http:')), false);
  }
  lineup.mode = 'try-other-route';
  equal(await consent.verify(lineupId, capability), { state: 'verified', sources: 2, expiresIn: 280 });
  const verified = consent.getVerified(lineupId, capability);
  equal(verified.draft, draft);
  equal(verified.sources.map(({ grant }) => grant), draft.sources.map(source => ({ providerKind: 'plex', principalId: 'principal-fixture', ...source })));
  equal(verified.sources.map(({ serverUrl }) => serverUrl), [secondRoute, firstRoute]);
  equal(lineup.vault.readForRevalidation(), null);
  equal(consent.cancel(lineupId, capability), { state: 'cancelled' });

  const lanId = await startLineup(true); await pollLineup(lanId);
  lineup.mode = 'http-only'; await consent.verify(lanId, capability);
  equal(consent.getVerified(lanId, capability).sources.map(source => source.allowLanHttp), [true, false]);
  lineup.mode = 'tls-error'; lineup.calls.length = 0;
  await rejects(() => consent.verify(lanId, capability), ['provider_access_denied']);
  equal(lineup.calls.some(call => call.url.startsWith('http:')), false);
  await rejects(() => consent.getVerified(lanId, capability), ['provider_proof_required']);
  consent.cancel(lanId, capability);
  lineup.mode = 'ok';

  for (const change of ['cancel', 'replace', 'expiry', 'logout']) {
    staged = staging.begin(lineup.sessions.createAuthorization(ownerLineup.input))(stageBody);
    const id = await startLineup(); await pollLineup(id);
    const entered = gate(), release = gate();
    lineup.hook = async url => { if (url === secondRoute + '/library/sections') { entered.release(); await release.wait; } };
    const result = outcome(consent.verify(id, capability)); await entered.wait;
    if (change === 'cancel') consent.cancel(id, capability);
    if (change === 'replace') staging.begin(capability)(stageBody);
    if (change === 'expiry') { lineup.advance(290); lineup.sessions.createAuthorization(ownerLineup.input); lineup.advance(5); }
    if (change === 'logout') ownerLineup.logout();
    release.release(); lineup.hook = undefined;
    equal((await result).error.code, 'lineup_consent_invalidated');
    await rejects(() => consent.getVerified(id, capability), [change === 'logout' ? 'admin_required' : 'lineup_consent_invalidated']);
  }
  staging.close();

  // Mount the actual runtime and complete one full API flow. Only the existing
  // five-second native PIN poll interval uses real time; no provider account.
  const web = await fixture(); await web.setup.close(); web.sessions.close(); await web.vault.close(); await web.credentials.close();
  runtime = await createServerRuntime({ env: { NOSTALGEX_SERVER_MODE: 'on', NOSTALGEX_ADMIN_MODE: 'on', NOSTALGEX_ALLOW_LAN_HTTP: 'on',
    NOSTALGEX_SERVER_DATA_DIR: web.directory, NOSTALGEX_SERVER_ORIGINS: JSON.stringify([origin]), NOSTALGEX_PROVIDER_MODE: 'on', NOSTALGEX_PROVIDER_KEY_FILE: web.keyFile }, fetch: web.fetch });
  runtime.server.listen(0, '127.0.0.1'); await once(runtime.server, 'listening');
  async function ask(path, headers = {}, body, method = 'POST') {
    return new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: runtime.server.address().port, path, method, agent: false,
        // The editor and administrator model separate ingress peers.
        localAddress: headers['X-Forwarded-Proto'] ? '127.0.0.3' :
          headers.Host === 'localhost:8080' ? '127.0.0.2' :
          headers.Host === '192.168.40.2:8080' ? '127.0.0.4' : '127.0.0.1',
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
  const selectConnection = { requestId, connectionId: servers.body.connections.find((c) => !c.requiresLanHttp).id, allowLanHttp: false };
  web.hook = url => {
    if (url === media + '/identity') throw new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } });
  };
  const dnsFailure = await ask(base + 'libraries', headers, selectConnection);
  equal(dnsFailure.status, 502); equal(dnsFailure.body, { error: { code: 'provider_dns_unavailable' } });
  web.hook = undefined;
  equal((await ask(base + 'libraries', headers, selectConnection)).status, 200);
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

  const consentWeb = await fixture(); useLineupProvider(consentWeb);
  await consentWeb.setup.close(); consentWeb.sessions.close(); await consentWeb.vault.close(); await consentWeb.credentials.close();
  const loopback = { Host: 'localhost:8080', Origin: 'http://localhost:8080' };
  const rokuOrigin = 'https://sync.example.test';
  const rokuIngress = { Host: 'sync.example.test', Origin: rokuOrigin, 'X-Forwarded-For': '192.168.1.10', 'X-Forwarded-Proto': 'https' };
  const httpOrigin = 'http://192.168.40.2:8080';
  const httpHeaders = { Host: '192.168.40.2:8080', Origin: httpOrigin };
  const consentEnv = { NOSTALGEX_SERVER_MODE: 'on', NOSTALGEX_ADMIN_MODE: 'on', NOSTALGEX_ALLOW_LAN_HTTP: 'on',
    NOSTALGEX_ALLOW_HTTP_ADMIN: 'on',
    NOSTALGEX_SERVER_DATA_DIR: consentWeb.directory, NOSTALGEX_SERVER_ORIGINS: JSON.stringify([origin, loopback.Origin, rokuOrigin, httpOrigin]),
    NOSTALGEX_ROKU_HTTP_ORIGIN: httpOrigin,
    NOSTALGEX_PROVIDER_MODE: 'on', NOSTALGEX_ROKU_PAIRING: 'on', NOSTALGEX_TRUSTED_PROXY_ADDRESSES: '["127.0.0.3"]',
    NOSTALGEX_PROVIDER_KEY_FILE: consentWeb.keyFile };
  runtime = await createServerRuntime({ env: consentEnv, fetch: consentWeb.fetch });
  runtime.server.listen(0, '127.0.0.1'); await once(runtime.server, 'listening');
  async function webLogin() {
    const result = await ask('/api/v1/admin/session', {}, { administratorSecret: consentWeb.secret });
    equal(result.status, 201);
    return { Cookie: result.headers['set-cookie'][0].split(';')[0], 'X-Nostalgex-CSRF': result.body.csrfToken };
  }
  const consentHeaders = await webLogin(), foreignHeaders = await webLogin(), consentPath = '/api/v1/admin/lineup/consent/';
  const currentPath = '/api/v1/admin/lineup/current', publishPath = '/api/v1/admin/lineup/publish';
  const setupStatus = await ask('/api/v1/status', rokuIngress, undefined, 'GET');
  equal(setupStatus.body.capabilities, ['roku_pairing']);
  equal(setupStatus.body.pairing.available, false);
  const indexPath = '/api/v1/admin/lineup/index-status';
  const schedulePath = '/api/v1/admin/lineup/schedule-status';
  equal((await ask(currentPath)).status, 401);
  equal((await ask(indexPath)).status, 401);
  equal((await ask(currentPath, consentHeaders)).body.configRevision, null);
  const collectionDraft = structuredClone(stageBody);
  collectionDraft.draft.lineup.collections.push({ providerServerId: 'second-source', collectionId: '400' });
  const webDraft = await ask('/api/v1/admin/lineup/stage', consentHeaders, collectionDraft);
  const draftId = webDraft.body.draftId;
  equal(webDraft.status, 201);
  equal((await ask(consentPath + 'start', foreignHeaders, { draftId, allowLanHttp: false })).status, 410);
  equal((await ask(consentPath + 'start', consentHeaders, { draftId, allowLanHttp: false, serverUrl: firstRoute })).status, 400);
  const began = await ask(consentPath + 'start', consentHeaders, { draftId, allowLanHttp: false });
  equal(began.status, 201); equal(new URL(began.body.authorizationUrl).origin, 'https://app.plex.tv');
  const requestBody = { requestId: began.body.requestId };
  equal((await ask(consentPath + 'resume', foreignHeaders)).body, { state: 'idle' });
  equal((await ask(consentPath + 'resume', consentHeaders)).body.draftId, draftId);
  equal((await ask(publishPath, consentHeaders, { ...requestBody, confirm: true })).status, 409);
  equal((await ask(consentPath + 'verify', consentHeaders, { ...requestBody, confirm: true, grants: [] })).status, 400);
  await delay(5100);
  equal((await ask(consentPath + 'poll', consentHeaders, requestBody)).body.state, 'proof_ready');
  const webVerified = await ask(consentPath + 'verify', consentHeaders, { ...requestBody, confirm: true });
  equal(webVerified.status, 200); equal(webVerified.body.state, 'verified'); equal(webVerified.body.sources, 2);
  equal(Object.keys(webVerified.body).sort(), ['expiresIn', 'sources', 'state']);
  equal((await ask(consentPath + 'resume', consentHeaders)).body.state, 'verified');
  equal((await ask(publishPath, foreignHeaders, { ...requestBody, confirm: true })).status, 410);
  equal((await ask(publishPath, consentHeaders, { ...requestBody, confirm: false })).status, 400);
  const published = await ask(publishPath, consentHeaders, { ...requestBody, confirm: true });
  equal(published.status, 200); equal(published.body.state, 'published');
  equal(Object.keys(published.body).sort(), ['configRevision', 'scopeEpoch', 'state', 'verificationRequired']);
  equal((await ask(publishPath, consentHeaders, { ...requestBody, confirm: true })).status, 409);
  equal((await ask(consentPath + 'resume', consentHeaders)).body, { state: 'idle' });
  equal((await ask('/api/v1/admin/lineup/cancel', consentHeaders, { draftId })).status, 200);
  equal((await ask('/api/v1/admin/provider/status', consentHeaders, undefined, 'GET')).body.state, 'not_configured');
  // Keep the two readiness probes within the seven attempts left in this peer's ingress window.
  let indexed;
  for (let i = 0; i < 3; i++) {
    const reply = await ask(indexPath, consentHeaders);
    assert.equal(reply.status, 200);
    indexed = reply.body;
    if (indexed.state === 'ready') break;
    await delay(250);
  }
  equal(indexed.state, 'ready'); equal(indexed.items, 5);
  let scheduled;
  for (let i = 0; i < 4; i++) {
    const reply = await ask(schedulePath, consentHeaders);
    assert.equal(reply.status, 200);
    scheduled = reply.body;
    if (scheduled.state === 'prepared') break;
    await delay(500);
  }
  equal(scheduled.state, 'prepared'); equal(scheduled.channels, 1);
  const readyStatus = await ask('/api/v1/status', rokuIngress, undefined, 'GET');
  equal(readyStatus.body.server.id, setupStatus.body.server.id);
  equal(readyStatus.body.pairing.available, true);
  equal(readyStatus.body.readiness, { state: 'ready', ready: true });
  const httpStatus = await ask('/api/v1/status', httpHeaders, undefined, 'GET');
  equal(httpStatus.body.capabilities, ['roku_http_pairing']);
  equal(httpStatus.body.pairing.available, true);
  const operator = await ask('/api/v1/admin/session', rokuIngress, { administratorSecret: consentWeb.secret });
  equal(operator.status, 201);
  const operatorHeaders = { ...rokuIngress, Cookie: operator.headers['set-cookie'][0].split(';')[0], 'X-Nostalgex-CSRF': operator.body.csrfToken };
  const setupCode = 'a1b2c3d4'.repeat(4);
  const proxiedRoku = { ...httpHeaders, 'X-Forwarded-For': '192.168.40.8', 'X-Forwarded-Proto': 'http' };
  for (let attempt = 0; attempt < 30; attempt++) {
    const challenge = await ask('/api/v1/roku/http-challenge', proxiedRoku, {});
    if (challenge.status === 429) break;
    equal(challenge.status, 200);
  }
  const limitedChallenge = await ask('/api/v1/roku/http-challenge', proxiedRoku, {});
  equal(limitedChallenge.status, 429);
  equal(Number(limitedChallenge.headers['retry-after']) >= 1 && Number(limitedChallenge.headers['retry-after']) <= 60, true);
  equal((await ask('/api/v1/admin/roku/invite', operatorHeaders, { code: '123456' })).status, 400);
  const invite = await ask('/api/v1/admin/roku/invite', operatorHeaders, { code: setupCode });
  equal(invite.status, 201);
  equal(invite.body, { origin: httpOrigin, state: 'registered' });
  const insecureOperator = await ask('/api/v1/admin/session', httpHeaders, { administratorSecret: consentWeb.secret });
  equal(insecureOperator.status, 201);
  const insecureInvite = await ask('/api/v1/admin/roku/invite', { ...httpHeaders,
    Cookie: insecureOperator.headers['set-cookie'][0].split(';')[0], 'X-Nostalgex-CSRF': insecureOperator.body.csrfToken }, { code: 'e5f6a7b8'.repeat(4) });
  equal(insecureInvite.status, 201);
  equal(insecureInvite.body, { origin: httpOrigin, state: 'registered' });
  const inviteKey = createHash('sha256').update('nostalgex-http-key:' + setupCode).digest();
  const inviteHandle = createHash('sha256').update('nostalgex-http-id:' + setupCode).digest('hex').slice(0, 32);
  const httpSession = { key: inviteKey, handle: inviteHandle };
  const exchangePath = '/api/v1/roku/http-exchange';
  async function encryptedPacket(transport, path, authorization, body) {
    const nonce = transport.next ?? (await ask('/api/v1/roku/http-challenge', httpHeaders, {})).body.nonce;
    return { handle: transport.handle, nonce, sealed: sealRokuMessage(transport.key, {
      direction: 'request', origin: httpOrigin, serverId: httpStatus.body.server.id, nonce, path, authorization, body,
    }) };
  }
  async function exchange(transport, path, authorization = '', body = {}) {
    const packet = await encryptedPacket(transport, path, authorization, body);
    const result = await ask(exchangePath, httpHeaders, packet);
    equal(result.status, 200);
    const data = openRokuMessage(transport.key, result.body.sealed);
    equal(data.direction, 'response');
    equal(data.nonce, packet.nonce);
    transport.next = data.next;
    return { ...data, packet, raw: result.text };
  }
  // The published collection channel uses the second source's library.
  const httpStarted = await exchange(httpSession, '/api/v1/pairing/requests', '', { providerServerId: 'second-source', label: 'Roku fixture' });
  equal(httpStarted.code, 201);
  equal((await ask(exchangePath, httpHeaders, httpStarted.packet)).status, 401);
  const httpProof = httpStarted.value.deviceCode + '.fixture-account-token';
  const altered = await encryptedPacket(httpSession, '/api/v1/pairing/proof-authorization', httpProof, {});
  const offset = altered.sealed.lastIndexOf('.') + 1;
  altered.sealed = altered.sealed.slice(0, offset) + (altered.sealed[offset] === 'A' ? 'B' : 'A') + altered.sealed.slice(offset + 1);
  equal((await ask(exchangePath, httpHeaders, altered)).status, 401);
  equal((await ask('/api/v1/pairing/proof-authorization', { ...httpHeaders, Authorization: 'Bearer ' + httpProof }, {})).status, 403);
  const waiting = await exchange(httpSession, '/api/v1/pairing/poll-authorization', httpStarted.value.deviceCode);
  equal(waiting.code, 200);
  equal(waiting.value.state, 'pending');
  equal((await exchange(httpSession, '/api/v1/pairing/token-managed-authorization', httpStarted.value.deviceCode)).code, 409);
  const proved = await exchange(httpSession, '/api/v1/pairing/proof-authorization', httpProof);
  equal(proved.code, 200);
  equal(proved.value, { state: 'provider_verified', approved: true });
  equal(proved.packet.sealed.includes('fixture-account-token'), false);
  const approved = await exchange(httpSession, '/api/v1/pairing/poll-authorization', httpStarted.value.deviceCode);
  equal(approved.code, 200);
  equal(approved.value.state, 'approved');
  const enrolled = await exchange(httpSession, '/api/v1/pairing/token-managed-authorization', httpStarted.value.deviceCode);
  equal(enrolled.code, 201);
  equal(enrolled.raw.includes(enrolled.value.token), false);
  const pairedHttp = { key: Buffer.from(enrolled.value.httpKey, 'hex'), handle: enrolled.value.httpTicket };
  const pairedToken = enrolled.value.token;
  const firstGuideTime = Math.floor(Date.now() / 1000);
  const firstGuide = await exchange({ ...pairedHttp }, '/api/v1/guide', pairedToken,
    { fromSec: firstGuideTime, toSec: firstGuideTime + 1800, allChannels: true });
  equal(firstGuide.code, 200);
  equal(firstGuide.value.airings.length > 0, true);
  const leaving = await ask('/api/v1/admin/session', rokuIngress, { administratorSecret: consentWeb.secret });
  equal(leaving.status, 201);
  const leavingHeaders = { ...rokuIngress, Cookie: leaving.headers['set-cookie'][0].split(';')[0], 'X-Nostalgex-CSRF': leaving.body.csrfToken };
  const revokedCode = 'd4c3b2a1'.repeat(4);
  equal((await ask('/api/v1/admin/roku/invite', leavingHeaders, { code: revokedCode })).status, 201);
  const revokedInvite = { key: createHash('sha256').update('nostalgex-http-key:' + revokedCode).digest(),
    handle: createHash('sha256').update('nostalgex-http-id:' + revokedCode).digest('hex').slice(0, 32) };
  const revokedPair = await exchange(revokedInvite, '/api/v1/pairing/requests', '', { providerServerId: 'second-source', label: 'Roku fixture' });
  equal(revokedPair.code, 201);
  equal((await ask('/api/v1/admin/session', leavingHeaders, undefined, 'DELETE')).status, 200);
  const revokedProof = await exchange(revokedInvite, '/api/v1/pairing/proof-authorization', revokedPair.value.deviceCode + '.fixture-account-token');
  equal(revokedProof.code, 409);
  equal(revokedProof.value.error.code, 'roku_approval_failed');
  equal((await exchange(revokedInvite, '/api/v1/pairing/token-managed-authorization', revokedPair.value.deviceCode)).code, 409);
  await runtime.close(); runtime = undefined;
  const startupCalls = consentWeb.calls.length;
  runtime = await createServerRuntime({ env: consentEnv, fetch: consentWeb.fetch });
  runtime.server.listen(0, '127.0.0.1'); await once(runtime.server, 'listening');
  const afterRestart = await webLogin();
  let afterVerification;
  for (let attempt = 0; attempt < 8; attempt++) {
    afterVerification = (await ask(currentPath, afterRestart)).body;
    if (afterVerification.verificationState === 'verified') break;
    await delay(25);
  }
  equal(afterVerification, { ...published.body, verificationRequired: false, verificationState: 'verified', rokuHttpOrigin: httpOrigin });
  equal(consentWeb.calls.slice(startupCalls).filter(c => new URL(c.url).pathname === '/library/sections').length, 2);
  const renewal = await exchange(pairedHttp, '/api/v1/device/renew-authorization', pairedToken + '.fixture-account-token');
  equal(renewal.code, 200);
  const nowSec = Math.floor(Date.now() / 1000);
  const read = await exchange(pairedHttp, '/api/v1/guide', pairedToken, { fromSec: nowSec, toSec: nowSec + 1800, allChannels: true });
  equal(read.code, 200);
  equal(read.value.airings.length > 0, true);
  equal((await exchange(pairedHttp, '/api/v1/device/revoke-authorization', pairedToken)).code, 200);
  equal((await exchange(pairedHttp, '/api/v1/guide', pairedToken, { fromSec: nowSec, toSec: nowSec + 1800 })).code, 401);
  equal((await ask(indexPath, afterRestart)).body, indexed);
  equal((await ask(schedulePath, afterRestart)).body, scheduled);
  equal(consentWeb.calls.slice(startupCalls).some(c => new URL(c.url).pathname.endsWith('/all')), false);
  equal((await ask('/api/v1/admin/lineup/stage', afterRestart, stageBody)).status, 409);
  equal((await ask('/api/v1/admin/lineup/stage', afterRestart, { ...stageBody, expectedRevision: published.body.configRevision })).status, 201);
  equal((await ask('/api/v1/admin/lineup/revalidate', afterRestart)).status, 429);
  const updatePath = '/api/v1/admin/lineup/update';
  const browserSession = '/api/v1/browser/guide-session', browserEditor = '/api/v1/browser/lineup/editor';
  const browserUpdate = '/api/v1/browser/lineup/update';
  const signedBrowser = (proof, headers = loopback) => ask(browserSession, { ...headers, Authorization: 'Bearer ' + proof }, {});
  // Open a copy of the published volume with the root Compose LAN policy.
  const oldRuntime = runtime;
  const lanDirectory = join(temporary, 'lan-browser-runtime');
  await cp(consentWeb.directory, lanDirectory, { recursive: true });
  let lanRuntime;
  try {
    lanRuntime = await createServerRuntime({ env: { ...consentEnv, NOSTALGEX_SERVER_DATA_DIR: lanDirectory,
      NOSTALGEX_BROWSER_LOOPBACK_ORIGIN: loopback.Origin, NOSTALGEX_ALLOW_HTTP_ADMIN: undefined,
      NOSTALGEX_LAN_HTTP_SUBNETS: 'auto,10.20.30.0/24' }, fetch: consentWeb.fetch });
    runtime = lanRuntime;
    runtime.server.listen(0, '127.0.0.1'); await once(runtime.server, 'listening');
    const home = { ...httpHeaders, 'X-Forwarded-Proto': 'http', 'X-Forwarded-For': '192.168.40.88' };
    const admittedVlan = { ...home, 'X-Forwarded-For': '10.20.30.40' };
    const other = { ...home, 'X-Forwarded-For': '192.168.41.88' };
    equal((await ask(browserSession, home)).body.error.code, 'browser_plex_access_required');
    equal((await ask(browserSession, admittedVlan)).body.error.code, 'browser_plex_access_required');
    equal((await ask(browserSession, other)).body.error.code, 'lan_http_subnet_denied');
    equal((await ask('/api/v1/admin/session', other, { administratorSecret: consentWeb.secret })).status, 403);
    const lanAdmin = await ask('/api/v1/admin/session', admittedVlan, { administratorSecret: consentWeb.secret });
    equal(lanAdmin.status, 201);
    const lanAdminHeaders = { ...admittedVlan, Cookie: lanAdmin.headers['set-cookie'][0].split(';')[0],
      'X-Nostalgex-CSRF': lanAdmin.body.csrfToken };
    let invitation;
    for (let attempt = 0; attempt < 6; attempt++) {
      invitation = await ask('/api/v1/admin/roku/invite', lanAdminHeaders, { code: 'f9e8d7c6'.repeat(4) });
      if (invitation.status !== 409) break;
      await delay(35);
    }
    equal(invitation.status, 201);
    const lanViewer = await signedBrowser('fixture-account-token', home);
    equal(lanViewer.status, 200);
    equal(lanViewer.body.view.configRevision, published.body.configRevision);
    equal(lanViewer.body.view.providerServerIds.toSorted(), collectionDraft.draft.sources.map(source => source.providerServerId).toSorted());
    equal(lanViewer.headers['set-cookie'], undefined);
    equal((await signedBrowser('fixture-other-editor-proof', home)).body.error.code, 'browser_plex_access_required');
    const window = { fromSec: nowSec, toSec: nowSec + 1800, allChannels: true };
    const viewerHeaders = { Authorization: 'Bearer ' + lanViewer.body.token };
    const lanGuide = await ask('/api/v1/browser/guide', { ...home, ...viewerHeaders }, window);
    equal(lanGuide.status, 200);
    equal(lanGuide.body.airings.length > 0, true);
    equal((await ask('/api/v1/browser/guide', { ...other, ...viewerHeaders }, window)).body.error.code, 'lan_http_subnet_denied');
    equal((await signedBrowser('fixture-account-token', { ...rokuIngress, 'X-Forwarded-For': '203.0.113.20' })).status, 200);
  } finally {
    await lanRuntime?.close();
    runtime = oldRuntime;
  }
  equal((await signedBrowser('fixture-other-editor-proof')).body.error.code, 'browser_plex_access_required');
  const browser = await signedBrowser('fixture-account-token');
  equal(browser.status, 200);
  equal(browser.headers['set-cookie'], undefined);
  const writeHeaders = { ...loopback, Authorization: 'Bearer ' + browser.body.editorToken };
  const viewHeaders = { ...loopback, Authorization: 'Bearer ' + browser.body.token };
  const policyEdit = { configRevision: published.body.configRevision, scopeEpoch: published.body.scopeEpoch,
    draft: structuredClone(collectionDraft.draft) };
  policyEdit.draft.lineup.schedule.episodeOrder = policyEdit.draft.lineup.schedule.episodeOrder === 'classic' ? 'shuffle' : 'classic';
  const expanded = structuredClone(policyEdit);
  expanded.draft.sources[0].libraryIds.push('new-library');
  equal((await ask(browserUpdate, writeHeaders, expanded)).body.error.code, 'lineup_scope_requires_consent');
  equal((await ask(updatePath, { Cookie: afterRestart.Cookie }, policyEdit)).status, 403);
  equal((await ask(browserUpdate, viewHeaders, policyEdit)).status, 401);
  equal((await ask(browserUpdate, { ...writeHeaders, Host: 'nostalgex.example.test:8080', Origin: origin }, policyEdit)).status, 403);
  equal((await ask('/api/v1/admin/lineup/disable', writeHeaders, {
    configRevision: policyEdit.configRevision, scopeEpoch: policyEdit.scopeEpoch, confirm: true,
  })).status, 400);
  equal((await ask('/api/v1/admin/lineup/editor', writeHeaders)).status, 400);
  const beforeEdit = await ask(browserEditor, writeHeaders);
  equal(beforeEdit.body.scopeEpoch, policyEdit.scopeEpoch);
  equal(beforeEdit.body.configRevision, policyEdit.configRevision);
  equal(beforeEdit.text.includes('fixture-account-token'), false);
  const updateCalls = consentWeb.calls.length;
  const updated = await ask(browserUpdate, writeHeaders, policyEdit);
  equal(updated.status, 200);
  equal(updated.body.scopeEpoch, policyEdit.scopeEpoch);
  equal(updated.body.configRevision === policyEdit.configRevision, false);
  equal((await ask(updatePath, afterRestart, policyEdit)).body.error.code, 'lineup_revision_conflict');
  const editorPath = '/api/v1/admin/lineup/editor';
  equal((await ask(editorPath)).status, 401);
  const editor = await ask(editorPath, afterRestart);
  equal(editor.body, { configRevision: updated.body.configRevision, scopeEpoch: updated.body.scopeEpoch, draft: policyEdit.draft });
  for (let attempt = 0; attempt < 8; attempt++) {
    if ((await ask(currentPath, afterRestart)).body.verificationState === 'verified') break;
    await delay(25);
  }
  equal((await ask(browserUpdate, writeHeaders, policyEdit)).body.error.code, 'lineup_revision_conflict');
  equal((await ask(indexPath, afterRestart)).body, indexed);
  equal(consentWeb.calls.slice(updateCalls).some(c => new URL(c.url).pathname.endsWith('/all')), false);
  const disablePath = '/api/v1/admin/lineup/disable';
  const disable = { configRevision: updated.body.configRevision, scopeEpoch: updated.body.scopeEpoch, confirm: true };
  equal((await ask(disablePath, { Cookie: afterRestart.Cookie }, disable)).status, 403);
  const disabled = await ask(disablePath, afterRestart, disable);
  equal(disabled.status, 200); equal(disabled.body.state, 'disabled'); equal(disabled.body.scopeEpoch === disable.scopeEpoch, false);
  equal((await ask(browserEditor, writeHeaders)).body.error.code, 'browser_lineup_access_required');
  equal((await ask(disablePath, afterRestart, disable)).status, 409);
  equal((await ask(currentPath, afterRestart)).body, disabled.body);
  equal((await ask(indexPath, afterRestart)).body, { state: 'verification_required' });
  equal((await ask(schedulePath, afterRestart)).body, { state: 'index_required' });
  equal((await ask('/api/v1/admin/lineup/revalidate', afterRestart)).status, 409);
  equal((await ask('/api/v1/status', {}, undefined, 'GET')).body.pairing.available, false);
  equal((await ask('/api/v1/status', rokuIngress, undefined, 'GET')).body.pairing.available, false);
  await runtime.close(); runtime = undefined;
  console.log(`server-provider-setup smoke: ${checks} checks passed (independent consent, registered choices, real runtime API, fixture Plex)`);
} finally {
  for (const g of gates) g.release(); await runtime?.close();
  for (const f of fixtures) { await f.setup.close().catch(() => {}); for (const worker of f.workers) await worker.close().catch(() => {});
    f.sessions.close(); await f.vault.close(); await f.credentials.close(); }
  await rm(temporary, { recursive: true, force: true });
}
