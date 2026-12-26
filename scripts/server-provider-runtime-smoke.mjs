#!/usr/bin/env node
// Real disposable vault/credentials/runtime; provider network replies are fixtures.
import filter from '../scripts/nostalgex-channel-filter.cjs';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { request } from 'node:http';
import { PassThrough } from 'node:stream';
import { bootstrapAdministrator, openCredentialStore } from '../server/credentials.mjs';
import { initializeProviderVault, openProviderVault } from '../server/provider-vault.mjs';
import { createPlexCanonicalRevalidator, createPlexProfileRevalidator } from '../server/plex-profile.mjs';
import { createProviderMaintenance } from '../server/provider-maintenance.mjs';
import { createServerRuntime, ProvisioningRequiredError, readRuntimeConfiguration } from '../server/runtime.mjs';
import { createLineupDraftValidator, LineupDraftError } from '../server/lineup-draft.mjs';
import { openCanonicalLineup } from '../server/canonical-lineup.mjs';
import { createLineupDraftHandler } from '../server/lineup-draft-http.mjs';
import { createLineupStaging } from '../server/lineup-staging.mjs';
import { createAdminSessions } from '../server/admin-sessions.mjs';
import { createAdministratorAuthorizer } from '../server/admin-authorization.mjs';

const temporary = await mkdtemp(join(tmpdir(), 'nx-provider-runtime-')), fixtures = [], gates = [];
let checks = 0, serial = 0, runtime;
const equal = (a, b) => { assert.deepEqual(a, b); checks++; };
const rejects = async (fn, codes) => { await assert.rejects(async () => fn(), (e) => !codes || codes.includes(e.code)); checks++; };
function gate() { let release; const wait = new Promise((done) => { release = done; }); const g = { wait, release }; gates.push(g); return g; }
const origin = 'http://nostalgex.example.test:8080';
const catalog = filter.withAddOns(JSON.parse(await readFile(new URL('../channels.json', import.meta.url), 'utf8')), ['countries']);
const bundle = catalog.bundles[0];
const stockId = bundle.channelIDs[0];
const draft = {
  schemaVersion: 1, providerKind: 'plex',
  sources: [{ providerServerId: 'fixture-b', libraryIds: ['2', '1'] }, { providerServerId: 'fixture-a', libraryIds: ['1'] }],
  lineup: {
    catalogVersion: catalog.version,
    channels: [{ id: stockId, stock: true, enabled: false }, {
      id: 100000, stock: false, enabled: true, number: 100000, name: 'Fixture Custom', colorHex: '#ABCDEF',
      category: 'general', minItems: 5, rules: { genres: { include: ['Action'] }, yearRange: { min: 1990, max: 1999 } },
    }],
    enabledBundleIds: [bundle.id], enabledFranchiseIds: ['fixture-franchise'], disabledFranchiseIds: [],
    collections: [{ providerServerId: 'fixture-a', collectionId: '1' }],
    schedule: { timezone: 'UTC', episodeOrder: 'shuffle', watershed: true },
  },
};
const response = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
async function fixture(seed = true, allowPlexClaim = false) {
  let time = 1800000000, mono = 0;
  const directory = join(temporary, 'data-' + serial++), keyFile = directory + '.key', tokenFile = directory + '.admin';
  const now = () => time, monotonicNow = () => mono;
  await bootstrapAdministrator({ dataDirectory: directory, tokenFile, allowPlexClaim, now });
  const secret = (await readFile(tokenFile, 'utf8')).trim(), credentials = await openCredentialStore({ dataDirectory: directory, now });
  await initializeProviderVault({ dataDirectory: directory, keyFile });
  let vault = await openProviderVault({ dataDirectory: directory, keyFile, now });
  if (seed) await vault.saveVerifiedProfile({ accountToken: 'fixture-provider-token', allowLanHttp: false, clientId: 'client-fixture',
    grant: { providerKind: 'plex', providerServerId: 'server-fixture', principalId: 'principal-fixture', libraryIds: ['1'] },
    serverUrl: 'https://media.example.test:32400', verifiedAt: time, verifiedUntil: time + 300 }, { authorize: () => true });
  await vault.close(); vault = await openProviderVault({ dataDirectory: directory, keyFile, now });
  const f = { directory, keyFile, secret, credentials, vault, now, monotonicNow, mode: 'ok', calls: [], timers: new Map(),
    advance(seconds) { time += seconds; mono += seconds; }, wall(seconds) { time += seconds; }, monotonic(seconds) { mono += seconds; },
    async fetch(url, options) {
      f.calls.push({ url, options });
      if (f.hook) await f.hook(url, options);
      if (f.mode === 'outage') return response({}, 503);
      if (f.mode === 'revoked') return response({}, 401);
      const path = new URL(url).pathname;
      if (path === '/api/v2/user') return response({ uuid: 'principal-fixture' });
      if (path === '/api/v2/resources') return response([{ clientIdentifier: 'server-fixture', provides: 'server', accessToken: 'fixture-resource-token', connections: [{ uri: 'https://media.example.test:32400' }] }]);
      if (path === '/identity') return response({ MediaContainer: { machineIdentifier: 'server-fixture' } });
      if (path === '/library/sections') return response({ MediaContainer: { Directory: f.mode === 'restricted' ? [] : [{ key: '1', type: 'movie' }] } });
      throw new Error('Unexpected fixture request');
    },
    env: { NOSTALGEX_SERVER_MODE: 'on', NOSTALGEX_ADMIN_MODE: 'on', NOSTALGEX_ALLOW_LAN_HTTP: 'on',
      NOSTALGEX_SERVER_DATA_DIR: directory, NOSTALGEX_SERVER_ORIGINS: JSON.stringify([origin]),
      NOSTALGEX_PROVIDER_MODE: 'on', NOSTALGEX_PROVIDER_KEY_FILE: keyFile },
  };
  fixtures.push(f); return f;
}
function maintenance(f, vault = f.vault) {
  const revalidator = createPlexProfileRevalidator({ credentials: f.credentials, vault, fetch: f.fetch, now: f.now, monotonicNow: f.monotonicNow });
  const worker = createProviderMaintenance({ vault, revalidator, now: f.now, monotonicNow: f.monotonicNow,
    setTimer(fn, ms) { const timer = { fn, due: f.monotonicNow() + ms / 1000, unref() {} }; f.timers.set(timer, timer); return timer; },
    clearTimer(timer) { f.timers.delete(timer); },
  });
  f.worker = worker;
  f.fire = async () => { const timer = [...f.timers.values()][0]; assert.ok(timer); f.timers.delete(timer);
    f.advance(Math.max(0, timer.due - f.monotonicNow())); timer.fn(); return worker.start(); };
  return worker;
}
async function runtimeFor(f) {
  await f.vault.close(); await f.credentials.close();
  runtime = await createServerRuntime({ env: f.env, fetch: f.fetch });
  runtime.server.listen(0, '127.0.0.1'); await once(runtime.server, 'listening');
}
function ask(path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: runtime.server.address().port, path, method, agent: false,
      headers: { Host: 'nostalgex.example.test:8080', Origin: origin, ...headers } }, (res) => {
      let text = ''; res.setEncoding('utf8'); res.on('data', (part) => text += part);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(text), text }));
    }); req.on('error', reject); req.end(body);
  });
}
async function login(f) {
  const result = await ask('/api/v1/admin/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ administratorSecret: f.secret }) });
  equal(result.status, 201); return { Cookie: result.headers['set-cookie'][0].split(';')[0], 'X-Nostalgex-CSRF': result.body.csrfToken };
}
try {
  const validate = createLineupDraftValidator({ catalog, providerKind: 'plex' });
  const normalized = validate(draft);
  equal(normalized, draft); // Server and library order survives, even when library IDs repeat across servers.
  normalized.sources[0].libraryIds.pop();
  normalized.lineup.channels[1].rules.genres.include.push('Drama');
  equal(validate(draft).sources[0].libraryIds, ['2', '1']);
  equal(validate(draft).lineup.channels[1].rules.genres.include, ['Action']);
  for (const mutate of [
    d => { d.accountToken = 'must-not-echo'; },
    d => { d.providerKind = 'emby'; },
    d => { d.sources = []; },
    d => { d.sources[0].libraryIds = []; },
    d => { d.sources[0].libraryIds.push('1'); },
    d => { d.sources[0].libraryIds = Array.from({ length: 129 }, (_, i) => String(i)); },
    d => { d.sources = Array.from({ length: 33 }, (_, i) => ({ providerServerId: String(i), libraryIds: ['1'] })); },
    d => { d.sources[1].providerServerId = d.sources[0].providerServerId; },
    d => { d.sources[0].connectionUrl = 'https://private.example.test'; },
    d => { d.lineup.channels[0].rules = {}; },
    d => { d.lineup.channels[0].id = 999999; },
    d => { d.lineup.channels[1].id = stockId; },
    d => { d.lineup.channels[1].number = catalog.channels.find(channel => channel.id === stockId).number ?? stockId; },
    d => { d.lineup.channels[1].rules = { token: 'must-not-echo' }; },
    d => { d.lineup.channels[1].rules.yearRange = { min: 2000, max: 1999 }; },
    d => { d.lineup.channels[1].rules.watchedOnly = 'true'; },
    d => { d.lineup.enabledBundleIds = ['missing']; },
    d => { d.lineup.enabledBundleIds = []; },
    d => { d.lineup.disabledFranchiseIds = [...d.lineup.enabledFranchiseIds]; },
    d => { d.lineup.collections[0].providerServerId = 'missing'; },
    d => { d.lineup.collections.push(d.lineup.collections[0]); },
    d => { d.lineup.schedule.timezone = '+01:00'; },
    d => { d.lineup.schedule.timezone = 'Etc/Does_Not_Exist'; },
    d => { d.lineup.schedule.episodeOrder = 'invalid'; },
  ]) {
    const invalid = structuredClone(draft); mutate(invalid);
    assert.throws(() => validate(invalid), { code: 'invalid_lineup_draft', status: 400 }); checks++;
  }
  assert.throws(() => validate({ ...draft, schemaVersion: 2 }), { code: 'lineup_schema_mismatch', status: 409 }); checks++;
  assert.throws(() => validate({ ...draft, lineup: { ...draft.lineup, catalogVersion: catalog.version + 1 } }),
    { code: 'lineup_catalog_mismatch', status: 409 }); checks++;

  // Pause an upload after its initial authorization, then expire that authority.
  const upload = new PassThrough();
  Object.assign(upload, { url: '/api/v1/admin/lineup/validate', method: 'POST', headers: {},
    rawHeaders: ['Content-Type', 'application/json'] });
  let current = true, authorized = false, statusCode, reply;
  const handler = createLineupDraftHandler({
    ingress: { authorize: () => ({ origin, encrypted: false }) },
    sessions: { createAuthorization() { authorized = true; return {}; }, resolveAuthorization: () => current ? {} : null },
    validate() { assert.fail('Draft validation ran under an expired session'); },
  });
  const pendingUpload = handler(upload, {
    writeHead(status) { statusCode = status; },
    end(text) { reply = JSON.parse(text); },
  });
  equal(authorized, true);
  current = false;
  upload.end(Buffer.from(JSON.stringify(draft)));
  equal(await pendingUpload, true);
  equal(statusCode, 401);
  equal(reply, { error: { code: 'admin_authentication_required' } });

  const stageBody = { expectedRevision: null, draft };
  let utc = 1800000000000, monotonic = 0, administratorId = 'first';
  const clock = { now: () => utc, monotonicNow: () => monotonic };
  const fixtureCredentials = { authenticate: () => ({ role: 'admin', id: administratorId }),
    isAdministratorId: id => id === administratorId, isAvailable: () => true };
  const draftSessions = createAdminSessions({ credentials: fixtureCredentials, ...clock });
  const administratorAuthorization = createAdministratorAuthorizer({ credentials: fixtureCredentials, sessions: draftSessions });
  const staging = createLineupStaging({ administratorAuthorization, validate, ...clock });
  function fixtureSession() {
    const context = { origin, encrypted: false };
    return { ...context, ...draftSessions.start(context) };
  }
  const stageSession = fixtureSession();
  const otherSession = fixtureSession();
  const stageOwner = draftSessions.createAuthorization(stageSession);
  const otherOwner = draftSessions.createAuthorization(otherSession);
  const firstStage = staging.begin(stageOwner)(stageBody);
  equal(firstStage.draft, draft);
  firstStage.draft.sources[0].libraryIds.pop();
  equal(staging.get(stageOwner, firstStage.draftId).draft, draft);
  const stagingThrows = (fn, code) => { assert.throws(fn, { code }); checks++; };
  const invalidated = 'lineup_draft_invalidated';
  stagingThrows(() => staging.get(otherOwner, firstStage.draftId), invalidated);
  stagingThrows(() => staging.cancel(otherOwner, firstStage.draftId), invalidated);
  stagingThrows(() => staging.get({}, firstStage.draftId), 'admin_authentication_required');
  const staleUpload = staging.begin(stageOwner);
  const newUpload = staging.begin(stageOwner);
  stagingThrows(() => staleUpload(stageBody), invalidated);
  const secondStage = newUpload(stageBody);
  stagingThrows(() => newUpload(stageBody), invalidated);
  stagingThrows(() => staging.get(stageOwner, firstStage.draftId), invalidated);
  stagingThrows(() => staging.cancel(stageOwner, firstStage.draftId), invalidated);
  stagingThrows(() => staging.begin(stageOwner)({ expectedRevision: 'other', draft }), 'lineup_revision_conflict');
  stagingThrows(() => staging.begin(stageOwner)({ ...stageBody, unexpected: true }), 'invalid_lineup_draft');
  stagingThrows(() => staging.begin(stageOwner)({ ...stageBody, draft: {} }), 'invalid_lineup_draft');
  equal(staging.get(stageOwner, secondStage.draftId), secondStage);
  const cancelledUpload = staging.begin(stageOwner);
  staging.cancel(stageOwner, secondStage.draftId);
  stagingThrows(() => cancelledUpload(stageBody), invalidated);
  stagingThrows(() => staging.get(stageOwner, secondStage.draftId), invalidated);

  // Renew the session independently so the draft deadline wins on either clock.
  for (const advance of [ms => { utc += ms; }, ms => { monotonic += ms; }]) {
    const startedUtc = utc, startedMono = monotonic;
    const delayedStage = staging.begin(draftSessions.createAuthorization(stageSession));
    const expiring = staging.begin(draftSessions.createAuthorization(otherSession));
    advance(200000);
    draftSessions.createAuthorization(stageSession);
    draftSessions.createAuthorization(otherSession);
    const stored = delayedStage(stageBody);
    equal(stored.expiresUtc, startedUtc + 300000);
    equal(stored.expiresMono, startedMono + 300000);
    advance(100000);
    stagingThrows(() => staging.get(stageOwner, stored.draftId), invalidated);
    stagingThrows(() => expiring(stageBody), invalidated);
  }

  const beforeRotation = staging.begin(stageOwner)(stageBody);
  const rotatedUpload = staging.begin(stageOwner);
  administratorId = 'second';
  stagingThrows(() => rotatedUpload(stageBody), 'admin_authentication_required');
  stagingThrows(() => staging.get(draftSessions.createAuthorization(fixtureSession()), beforeRotation.draftId), invalidated);
  staging.close();
  stagingThrows(() => staging.begin(stageOwner), 'lineup_staging_unavailable');
  draftSessions.close();

  const capacityStaging = createLineupStaging({ validate, ...clock,
    administratorAuthorization: { authenticate: owner => owner } });
  const capacityOwners = Array.from({ length: 33 }, () => ({ binding: {}, isCurrent: () => true }));
  const retained = capacityOwners.slice(0, 32).map(owner => capacityStaging.begin(owner)(stageBody));
  stagingThrows(() => capacityStaging.begin(capacityOwners[32])(stageBody), 'lineup_draft_capacity');
  equal(capacityStaging.get(capacityOwners[0], retained[0].draftId), retained[0]);
  const replaced = capacityStaging.begin(capacityOwners[0])(stageBody);
  capacityStaging.cancel(capacityOwners[0], replaced.draftId);
  equal(capacityStaging.begin(capacityOwners[32])(stageBody).draft, draft);
  capacityStaging.close();

  const durable = await fixture(); // A legacy single-profile vault does not seed the lineup.
  const storage = durable.vault.openLineupStorage();
  let uncertain = false;
  const canonical = await openCanonicalLineup({ storage: { ...storage, async write(...args) {
    await storage.write(...args);
    if (uncertain) throw new Error('fixture uncertainty after rename');
  } }, validate, catalog, now: durable.now });
  const canonicalFile = join(durable.directory, 'canonical-lineup.json');
  const legacyFile = join(durable.directory, 'provider-vault.json');
  const oldLegacy = await readFile(legacyFile);
  equal(canonical.status(), { state: 'not_configured', configRevision: null, scopeEpoch: null, verificationRequired: true });
  const verifiedLineup = () => ({ draft: structuredClone(draft), verificationId: randomUUID(), expectedRevision: canonical.base().configRevision,
    expectedScopeEpoch: canonical.base().scopeEpoch, proof: { accountToken: 'fixture-canonical-token', expiresAt: durable.now() + 90 },
    sources: draft.sources.map(source => ({ grant: { ...source, providerKind: 'plex', principalId: 'fixture-canonical-principal' },
      serverUrl: `https://${source.providerServerId}.example.test`, allowLanHttp: false })).reverse() });
  for (const change of [v => v.sources.pop(), v => v.sources.push(v.sources[0]), v => v.sources[1] = v.sources[0],
    v => v.sources[0].grant.libraryIds = ['different'], v => v.sources[0].grant.principalId = 'different',
    v => v.sources[0].serverUrl = 'http://198.51.100.9', v => v.proof.expiresAt = durable.now()]) {
    const candidate = verifiedLineup(); change(candidate);
    await rejects(() => canonical.publish(() => candidate), ['invalid_lineup_consent']);
  }
  const accepted = verifiedLineup(), concurrentEdit = verifiedLineup();
  const [winner, loser] = await Promise.allSettled([canonical.publish(() => accepted), canonical.publish(() => concurrentEdit)]);
  equal(winner.status, 'fulfilled'); equal(loser.reason.code, 'lineup_revision_conflict');
  equal(canonical.status(), winner.value);
  equal(await readFile(legacyFile), oldLegacy);
  const prior = await readFile(canonicalFile);
  for (const privateValue of ['fixture-canonical-token', 'fixture-canonical-principal', 'fixture-a.example.test']) {
    equal(prior.includes(privateValue), false);
  }
  const decoded = await storage.read();
  equal(decoded.consent.sources.map(({ grant }) => grant.providerServerId), draft.sources.map(({ providerServerId }) => providerServerId));
  equal(decoded.omittedPackagedStockIds, bundle.channelIDs.filter(id => id !== stockId).sort((a, b) => a - b));
  let checksBeforePublish = 0;
  const rejectedEdit = verifiedLineup();
  await rejects(() => canonical.publish(() => {
    if (++checksBeforePublish > 1) throw new LineupDraftError('lineup_consent_invalidated', 410);
    return rejectedEdit;
  }), ['lineup_consent_invalidated']);
  equal(await readFile(canonicalFile), prior);
  equal((await readdir(durable.directory)).some(name => name.endsWith('.tmp')), false);
  equal(canonical.status(), winner.value);
  const sameConfig = verifiedLineup(), staleEpoch = verifiedLineup();
  const refreshed = await canonical.publish(() => sameConfig);
  equal(refreshed.configRevision, winner.value.configRevision);
  equal(refreshed.scopeEpoch === winner.value.scopeEpoch, false);
  await rejects(() => canonical.publish(() => staleEpoch), ['lineup_revision_conflict']);
  const scopeEdit = verifiedLineup(); scopeEdit.draft.lineup.schedule.watershed = false;
  uncertain = true;
  await rejects(() => canonical.publish(() => scopeEdit), ['canonical_lineup_unavailable']);
  stagingThrows(() => canonical.status(), 'canonical_lineup_unavailable');
  await canonical.close(); await durable.vault.close();
  let durableVault = await openProviderVault({ dataDirectory: durable.directory, keyFile: durable.keyFile });
  const reopenedStorage = durableVault.openLineupStorage();
  const reloaded = await openCanonicalLineup({ storage: reopenedStorage, validate, catalog });
  equal(reloaded.status().state, 'published'); equal(reloaded.status().verificationRequired, true);
  equal(reloaded.status().configRevision === winner.value.configRevision, false);
  equal((await reopenedStorage.read()).draft.lineup.schedule.watershed, false);
  equal(durableVault.readForRevalidation().grant.libraryIds, ['1']);
  const saved = await reopenedStorage.read();
  saved.draft.lineup.catalogVersion = 50;
  const restored = await openCanonicalLineup({ storage: { read: async () => structuredClone(saved) }, validate, catalog });
  equal(restored.status(), reloaded.status());
  equal(restored.editor(), reloaded.editor());
  await restored.close();
  assert.throws(() => validate(saved.draft), { code: 'lineup_catalog_mismatch' }); checks++;
  saved.draft.lineup.channels.find(channel => !channel.stock).id = 433;
  const collision = await openCanonicalLineup({ storage: { read: async () => structuredClone(saved) }, validate, catalog });
  equal(collision.status().state, 'catalog_mismatch');
  await collision.close();
  const telly = validate({ ...draft, lineup: { ...draft.lineup, enabledBundleIds: ['telly'],
    channels: [{ id: 433, enabled: true, stock: true }] } });
  equal(telly.lineup.enabledBundleIds, ['telly']);
  const upgradedCatalog = { ...catalog, version: catalog.version + 1 };
  const upgraded = await openCanonicalLineup({ storage: reopenedStorage,
    validate: createLineupDraftValidator({ catalog: upgradedCatalog, providerKind: 'plex' }), catalog: upgradedCatalog });
  equal(upgraded.status(), { ...reloaded.status(), state: 'catalog_mismatch' });
  await upgraded.close(); await reloaded.close(); await durableVault.close();
  await writeFile(canonicalFile, oldLegacy); // Valid ciphertext for a different purpose must fail closed.
  durableVault = await openProviderVault({ dataDirectory: durable.directory, keyFile: durable.keyFile });
  await rejects(() => openCanonicalLineup({ storage: durableVault.openLineupStorage(), validate, catalog }), ['canonical_lineup_unavailable']);
  await durableVault.close();

  const lifecycle = await fixture(false);
  const lineupStorage = lifecycle.vault.openLineupStorage();
  const managed = await openCanonicalLineup({ storage: lineupStorage, validate, catalog,
    now: lifecycle.now, monotonicNow: lifecycle.monotonicNow });
  // Each publication callback must return the same verification receipt from the proof broker.
  function publishFresh() {
    const receipt = { ...accepted, verificationId: randomUUID(), proof: { ...accepted.proof, expiresAt: lifecycle.now() + 90 },
      expectedRevision: managed.base().configRevision, expectedScopeEpoch: managed.base().scopeEpoch };
    return managed.publish(() => receipt);
  }
  const refresh = createPlexCanonicalRevalidator({ credentials: lifecycle.credentials, canonical: managed, clientId: 'lineup-test',
    async fetch(url, options) {
      const { hostname, pathname } = new URL(url);
      if (lifecycle.hook) await lifecycle.hook(pathname);
      const providerServerId = hostname.split('.')[0];
      if (pathname === '/api/v2/user') {
        if (lifecycle.mode === 'invalid-token') return response({}, 401);
        if (lifecycle.mode === 'malformed-account') return response({});
        return response({ uuid: lifecycle.mode === 'other-principal' ? 'other' : 'fixture-canonical-principal' });
      }
      if (pathname === '/api/v2/resources') return response(draft.sources.map(source => ({ clientIdentifier: source.providerServerId,
        provides: 'server', accessToken: 'fixture-resource', connections: [{ uri: `https://${source.providerServerId}.new.example.test` }] })));
      if (pathname === '/identity') {
        equal(options.headers['X-Plex-Token'], undefined);
        if (lifecycle.mode === 'outage') return response({}, 503);
        return response({ MediaContainer: { machineIdentifier: providerServerId } });
      }
      equal(pathname, '/library/sections'); equal(options.headers['X-Plex-Token'], 'fixture-resource');
      const libraryIds = draft.sources.find(source => source.providerServerId === providerServerId).libraryIds;
      return response({ MediaContainer: { Directory: (lifecycle.mode === 'library-removed' ? [] : libraryIds).map(key => ({ key, type: 'movie' })) } });
    } });
  const existing = await publishFresh();
  equal(managed.getVerifiedLineup(), null);
  const verifiedExisting = await refresh.revalidate();
  equal(verifiedExisting.generation, existing.scopeEpoch);
  equal(managed.getVerifiedLineup().consent.sources[0].serverUrl, 'https://fixture-b.new.example.test');
  equal(managed.status().verificationRequired, false);
  lifecycle.advance(301);
  equal(managed.getVerifiedLineup(), null);
  lifecycle.mode = 'outage';
  await rejects(() => refresh.revalidate(), ['provider_unavailable']);
  equal(managed.status(), { ...existing, verificationRequired: true });
  lifecycle.mode = 'malformed-account';
  await rejects(() => refresh.revalidate(), ['provider_unavailable']);
  equal(managed.status(), { ...existing, verificationRequired: true });
  lifecycle.mode = 'ok';
  equal((await refresh.revalidate()).generation, existing.scopeEpoch);

  const inFlight = gate(), finishCheck = gate();
  lifecycle.hook = async path => { if (path === '/library/sections') { inFlight.release(); await finishCheck.wait; } };
  const staleCheck = refresh.revalidate();
  const staleCheckResult = staleCheck.catch(error => error);
  await inFlight.wait;
  equal(managed.getVerifiedLineup(), null);
  const disabled = await managed.disable(managed.base(), () => {});
  finishCheck.release(); lifecycle.hook = undefined;
  equal((await staleCheckResult).code, 'provider_generation_changed');
  equal(disabled.state, 'disabled'); equal(disabled.scopeEpoch !== existing.scopeEpoch, true);
  equal(disabled.configRevision, existing.configRevision);
  equal((await lineupStorage.read()).consent, null); equal((await lineupStorage.read()).draft, draft);
  await rejects(() => refresh.revalidate(), ['provider_not_configured']);
  for (const mode of ['other-principal', 'invalid-token', 'library-removed']) {
    const fresh = await publishFresh();
    lifecycle.mode = mode;
    await rejects(() => refresh.revalidate(), ['provider_auth_failed', 'provider_access_denied']);
    equal(managed.status().state, 'authorization_required');
    equal(managed.status().scopeEpoch !== fresh.scopeEpoch, true);
    equal(managed.status().configRevision, fresh.configRevision);
    equal((await lineupStorage.read()).consent, null);
    equal(managed.getVerifiedLineup(), null);
  }
  await refresh.close(); await managed.close();
  const retiredAfterRestart = await openCanonicalLineup({ storage: lineupStorage, validate, catalog });
  equal(retiredAfterRestart.status().state, 'authorization_required');
  equal(retiredAfterRestart.verificationStorage.readForRevalidation(), null);
  await retiredAfterRestart.close();

  const empty = await fixture(false), emptyWorker = maintenance(empty);
  equal(await emptyWorker.start(), { state: 'not_configured', verificationRequired: true, retryIn: null });
  equal(empty.calls.length, 0); equal(empty.timers.size, 0);
  await rejects(() => emptyWorker.refresh(), ['provider_not_configured']);
  const f = await fixture(), worker = maintenance(f);
  equal(f.vault.getVerifiedProfile(), null); equal((await worker.start()).state, 'verified');
  equal(f.calls.length, 4); equal(f.timers.size, 1); equal(worker.status().retryIn, 120);
  await worker.start(); equal(f.calls.length, 4); // Start is idempotent, no extra worker.
  await rejects(() => worker.refresh(), ['provider_retry_later']);
  const initialGeneration = f.vault.getVerifiedProfile().generation;
  await f.fire(); equal(worker.status().state, 'verified'); equal(f.vault.getVerifiedProfile().generation === initialGeneration, false);
  f.mode = 'outage';
  for (const delay of [15, 30, 60, 120, 240, 300, 300]) {
    await f.fire(); equal(worker.status(), { state: 'provider_unavailable', verificationRequired: true, retryIn: delay });
    equal(f.vault.getVerifiedProfile(), null); equal(f.timers.size, 1);
  }
  f.mode = 'ok'; await f.fire(); equal(worker.status().state, 'verified'); equal(worker.status().retryIn, 120);
  f.advance(120); const entered = gate(), held = gate();
  f.hook = async () => { entered.release(); await held.wait; };
  equal(worker.refresh().state, 'verifying'); equal(f.vault.getVerifiedProfile(), null);
  await entered.wait; await rejects(() => worker.refresh(), ['provider_verifying']); held.release(); await worker.start(); f.hook = undefined;
  equal(f.timers.size, 1); equal(worker.status().state, 'verified');
  f.advance(301); equal(worker.status().state, 'verification_required'); equal(f.vault.getVerifiedProfile(), null);
  await f.fire(); equal(worker.status().state, 'verified');

  for (const mode of ['revoked', 'restricted']) {
    f.mode = mode; await f.fire(); equal(worker.status(), { state: 'authorization_required', verificationRequired: true, retryIn: 60 });
    equal(f.timers.size, 0); equal(f.vault.getVerifiedProfile(), null);
    await rejects(() => worker.refresh(), ['provider_retry_later']);
    f.advance(60); f.mode = 'ok'; equal(worker.refresh().state, 'verifying'); await worker.start(); equal(worker.status().state, 'verified');
  }
  const publicText = JSON.stringify(worker.status());
  for (const hidden of [f.secret, 'fixture-provider-token', 'principal-fixture', 'server-fixture', 'media.example.test', 'generation', 'grant']) equal(publicText.includes(hidden), false);

  const bad = await fixture();
  const badVault = { ...bad.vault, saveVerifiedProfile: (profile, options) => bad.vault.saveVerifiedProfile(profile, { authorize: (phase) => phase !== 'after' && options.authorize(phase) }) };
  const brokenWorker = maintenance(bad, badVault); equal((await brokenWorker.start()).state, 'storage_unavailable');
  equal(bad.timers.size, 0); await rejects(() => brokenWorker.close(), ['provider_cleanup_required']);

  const closing = await fixture(), closeEntered = gate(), closeHeld = gate();
  closing.hook = async () => { closeEntered.release(); await closeHeld.wait; };
  const closeWorker = maintenance(closing), starting = closeWorker.start(); await closeEntered.wait;
  const closePromise = closeWorker.close(); equal(closeWorker.close(), closePromise); closeHeld.release(); await closePromise; await starting;
  equal(closeWorker.status().state, 'stopped'); equal(closing.vault.getVerifiedProfile(), null); equal(closing.timers.size, 0);
  equal(closing.calls.length, 1); // Do not start further provider calls after shutdown.
  for (const clock of ['utc', 'monotonic']) {
    const g = await fixture(), w = maintenance(g); await w.start();
    if (clock === 'utc') g.wall(-1); else g.monotonic(-1); equal(w.status().state, 'clock_unavailable'); equal(g.vault.getVerifiedProfile(), null);
    await rejects(() => w.refresh(), ['provider_unavailable']); equal(g.timers.size, 0);
  }

  for (const extra of [{ NOSTALGEX_ADMIN_MODE: 'off' }, { NOSTALGEX_PROVIDER_MODE: 'yes' }, { NOSTALGEX_PROVIDER_KIND: 'jellyfin' },
    { NOSTALGEX_PROVIDER_KEY_FILE: 'relative.key' }, { NOSTALGEX_PROVIDER_KEY_FILE: undefined },
    { NOSTALGEX_ROKU_PAIRING_PREVIEW: 'on' }, { NOSTALGEX_ROKU_PAIRING_PREVIEW: 'yes' }]) {
    assert.throws(() => readRuntimeConfiguration({ ...f.env, ...extra })); checks++;
  }
  const missing = await fixture(false); await missing.vault.close(); await missing.credentials.close();
  const vaultFile = join(missing.directory, 'provider-vault.json');
  await rename(vaultFile, vaultFile + '.saved');
  await assert.rejects(() => createServerRuntime({ env: missing.env, fetch: missing.fetch }),
    (error) => error instanceof ProvisioningRequiredError && /Provider vault file is missing or invalid/.test(error.message)); checks++;
  await rename(vaultFile + '.saved', vaultFile);
  await rename(missing.keyFile, missing.keyFile + '.saved');
  await assert.rejects(() => createServerRuntime({ env: missing.env, fetch: missing.fetch }),
    (error) => error instanceof ProvisioningRequiredError && /restore the original key/.test(error.message)); checks++;
  const checkStore = await openCredentialStore({ dataDirectory: missing.directory }); await checkStore.close(); checks++;
  await rename(missing.keyFile + '.saved', missing.keyFile);

  const unconfigured = await fixture(false); await runtimeFor(unconfigured);
  const headers = await login(unconfigured), path = '/api/v1/admin/provider/status';
  equal((await ask(path)).status, 401);
  equal((await ask(path, { headers: { Cookie: headers.Cookie } })).status, 403);
  equal((await ask(path, { headers })).body, { state: 'not_configured', verificationRequired: true, retryIn: null });
  equal((await ask('/api/v1/admin/provider/revalidate', { method: 'POST', headers })).status, 409);
  equal((await ask(path + '?credential=fixture', { headers })).status, 400);
  equal((await ask(path, { method: 'PUT', headers })).headers.allow, 'GET, POST');
  equal((await ask(path, { headers: { ...headers, 'Content-Length': '2' }, body: '{}' })).status, 413);
  const draftPath = '/api/v1/admin/lineup/validate', json = { 'Content-Type': 'application/json' };
  const options = { method: 'POST', headers: { ...headers, ...json }, body: JSON.stringify(draft) };
  equal((await ask(draftPath, { ...options, headers: json })).status, 401);
  equal((await ask(draftPath, { ...options, headers: { ...json, Cookie: headers.Cookie } })).status, 403);
  equal((await ask(draftPath, { ...options, headers: { ...options.headers, Origin: 'http://foreign.example.test' } })).status, 403);
  equal((await ask(draftPath, { headers })).headers.allow, 'POST');
  equal((await ask(draftPath + '?no', options)).body, { error: { code: 'invalid_target' } });
  const valid = await ask(draftPath, options);
  equal(valid.status, 200); equal(valid.headers['cache-control'], 'no-store');
  equal(valid.body, { state: 'validated', catalogVersion: catalog.version, sources: 2, libraries: 3, channels: 2 });
  const invalid = await ask(draftPath, { ...options, body: JSON.stringify({ ...draft, accountToken: 'must-not-echo' }) });
  equal(invalid.status, 400); equal(invalid.body, { error: { code: 'invalid_lineup_draft' } });
  equal((await ask(draftPath, { ...options, body: JSON.stringify({ ...draft, padding: 'a'.repeat(16385) }) })).status, 413);
  equal((await ask(path, { headers })).body, { state: 'not_configured', verificationRequired: true, retryIn: null });
  equal(unconfigured.calls.length, 0);
  const previewRoutes = ['/api/v1/pairing/proof-authorization', '/api/v1/pairing/poll-authorization',
    '/api/v1/device/renew-authorization'];
  for (const previewPath of previewRoutes) equal((await ask(previewPath)).status, 404);
  await runtime.close(); runtime = undefined;

  const preview = await fixture(false);
  const previewOrigin = 'https://nostalgex.example.test:8080';
  Object.assign(preview.env, {
    NOSTALGEX_ROKU_PAIRING_PREVIEW: 'on', NOSTALGEX_SERVER_ORIGINS: JSON.stringify([origin, previewOrigin]),
    NOSTALGEX_TRUSTED_PROXY_ADDRESSES: '["127.0.0.1"]',
  });
  await runtimeFor(preview);
  for (const previewPath of previewRoutes) {
    const forwarding = { 'X-Forwarded-For': '192.0.2.7', 'X-Forwarded-Proto': 'http' };
    equal((await ask(previewPath, { method: 'POST', headers: forwarding })).status, 403);
    const tlsHeaders = { ...forwarding, 'X-Forwarded-Proto': 'https', Origin: previewOrigin };
    equal((await ask(previewPath, { method: 'POST', headers: tlsHeaders })).status, 401);
  }
  equal((await ask('/api/v1/status')).body.readiness, { state: 'setup_required', ready: false });
  await runtime.close(); runtime = undefined;

  const stageFixture = await fixture(false); await runtimeFor(stageFixture);
  const storedFiles = (await readdir(stageFixture.directory)).sort();
  const stageHeaders = await login(stageFixture), otherHeaders = await login(stageFixture);
  const postLineup = (name, body, auth = stageHeaders) => ask('/api/v1/admin/lineup/' + name, {
    method: 'POST', headers: { ...auth, ...json }, body: JSON.stringify(body),
  });
  equal((await postLineup('stage', stageBody, {})).status, 401);
  equal((await postLineup('stage', stageBody, { Cookie: stageHeaders.Cookie })).status, 403);
  equal((await postLineup('stage', { ...stageBody, padding: 'a'.repeat(16385) })).status, 413);
  equal((await postLineup('stage', { expectedRevision: null, draft: {} })).status, 400);
  equal((await postLineup('stage', { ...stageBody, expectedRevision: 'old' })).status, 409);
  const staged = await postLineup('stage', stageBody);
  equal(staged.status, 201); equal(staged.headers['cache-control'], 'no-store');
  const { draftId, expiresAt } = staged.body;
  equal(typeof expiresAt, 'number');
  equal(staged.body, { ...valid.body, state: 'staged', draftId, expectedRevision: null, expiresAt });
  equal((await postLineup('resume', { draftId }, otherHeaders)).status, 410);
  equal((await postLineup('cancel', { draftId }, otherHeaders)).status, 410);
  equal((await postLineup('resume', { draftId, extra: true })).status, 400);
  equal((await postLineup('resume', { draftId })).body, staged.body);
  equal((await postLineup('cancel', { draftId })).body, { state: 'cancelled' });
  equal((await postLineup('resume', { draftId })).status, 410);
  const beforeLogout = await postLineup('stage', stageBody);
  equal((await ask('/api/v1/admin/session', { method: 'DELETE', headers: stageHeaders })).status, 200);
  equal((await postLineup('resume', { draftId: beforeLogout.body.draftId })).status, 401);
  const beforeRestart = await postLineup('stage', stageBody, otherHeaders);
  equal(beforeRestart.status, 201);
  equal((await readdir(stageFixture.directory)).sort(), storedFiles);
  equal(stageFixture.calls.length, 0);
  await runtime.close(); runtime = undefined;
  await runtimeFor(stageFixture);
  const restartedHeaders = await login(stageFixture);
  equal((await postLineup('resume', { draftId: beforeRestart.body.draftId }, restartedHeaders)).status, 410);
  equal((await ask(path, { headers: restartedHeaders })).body, { state: 'not_configured', verificationRequired: true, retryIn: null });
  await runtime.close(); runtime = undefined;

  const seeded = await fixture(); await runtimeFor(seeded);
  equal(seeded.calls.length, 4); const seededHeaders = await login(seeded);
  const actual = await ask(path, { headers: seededHeaders }); equal(actual.body.state, 'verified'); equal(actual.headers['cache-control'], 'no-store');
  for (const hidden of ['fixture-provider-token', 'principal-fixture', 'media.example.test']) equal(actual.text.includes(hidden), false);
  equal((await ask('/api/v1/admin/provider/revalidate', { method: 'POST', headers: seededHeaders })).status, 429);
  const status = await ask('/api/v1/status'); equal(status.body.pairing.available, false); equal(status.body.capabilities, []); equal(status.body.readiness.ready, false);
  equal(typeof runtime.readGuide, 'function');
  await rejects(() => runtime.devicePairing.pairing.begin({ label: 'Fixture TV', providerServerId: 'server-fixture' }), ['pairing_unavailable']);
  await assert.rejects(runtime.readGuide(seeded.secret, { fromSec: 1, toSec: 2, channelIds: [1] }),
    { code: 'guide_access_required' }); checks++;
  equal((await ask('/api/v1/guide', { method: 'POST', headers: seededHeaders })).status, 401);
  equal((await ask('/api/v1/device/renew', { method: 'POST', headers: seededHeaders })).body,
    { error: { code: 'provider_proof_requires_https' } });
  equal((await ask('/api/v1/pairing/requests', { method: 'POST' })).body, { error: { code: 'pairing_requires_https' } });
  await runtime.close(); runtime = undefined;
  const reopened = await openProviderVault({ dataDirectory: seeded.directory, keyFile: seeded.keyFile });
  equal(reopened.getVerifiedProfile(), null); equal(reopened.readForRevalidation().grant.libraryIds, ['1']); await reopened.close();

  // Revoked provider consent must not prevent a local administrator logging in
  // to inspect the recovery state. No old profile becomes verified on failure.
  const revoked = await fixture(); revoked.mode = 'revoked'; await runtimeFor(revoked);
  const recoveryHeaders = await login(revoked);
  const recovery = await ask(path, { headers: recoveryHeaders });
  equal(recovery.status, 200); equal(recovery.body.state, 'authorization_required'); equal(recovery.body.verificationRequired, true);
  equal((await ask('/api/v1/status')).body.readiness.ready, false);
  await runtime.close(); runtime = undefined;

  const plexSession = '/api/v1/admin/session/plex';
  const plexOwnerEnv = { NOSTALGEX_PLEX_OWNER: 'on', NOSTALGEX_LAN_HTTP_SUBNETS: '192.168.1.0/24',
    NOSTALGEX_TRUSTED_PROXY_ADDRESSES: '["127.0.0.1"]' };
  const lan = { 'X-Forwarded-For': '192.168.1.5', 'X-Forwarded-Proto': 'http' };
  const ownerProof = 'fixture-owner-token';
  const otherProof = 'fixture-other-token';
  function ownerFixture(f) {
    Object.assign(f.env, plexOwnerEnv);
    f.env.NOSTALGEX_SERVER_ORIGINS = JSON.stringify([origin, 'https://nostalgex.example.test']);
    f.fetch = async (url, { headers }) => {
      assert.equal(url, 'https://plex.tv/api/v2/user');
      const proof = headers['X-Plex-Token'];
      if (proof === ownerProof) return response({ uuid: 'fixture-owner-principal' });
      if (proof === otherProof) return response({ uuid: 'fixture-other-principal' });
      return response({}, 401);
    };
    return f;
  }
  function postOwner(suffix = '', token, headers = {}) {
    return ask(plexSession + suffix, { method: 'POST', headers: { ...lan, ...headers,
      ...(token && { Authorization: 'Bearer ' + token }) } });
  }
  function sessionHeaders(result) {
    return { ...lan, Cookie: result.headers['set-cookie'][0].split(';')[0], 'X-Nostalgex-CSRF': result.body.csrfToken };
  }
  const freshOwner = ownerFixture(await fixture(false, true));
  await runtimeFor(freshOwner);
  equal((await postOwner()).body, { state: 'claimable' });
  equal((await postOwner('/claim', otherProof, { 'X-Forwarded-For': '192.168.50.4' })).status, 403);
  const outsideTls = { Host: 'nostalgex.example.test', Origin: 'https://nostalgex.example.test',
    'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '203.0.113.2' };
  equal((await postOwner('', undefined, outsideTls)).body, { state: 'lan_required' });
  equal((await postOwner('/claim', otherProof, outsideTls)).body, { error: { code: 'plex_owner_claim_lan_required' } });
  equal((await postOwner('/claim', 'invalid-fixture-token')).status, 403);
  equal((await postOwner('', ownerProof)).status, 409);
  const claims = await Promise.all([postOwner('/claim', ownerProof), postOwner('/claim', otherProof)]);
  equal(claims.map(result => result.status).sort(), [201, 409]);
  const winningIndex = claims.findIndex(result => result.status === 201);
  const winningProof = [ownerProof, otherProof][winningIndex], losingProof = [otherProof, ownerProof][winningIndex];
  const claimHeaders = sessionHeaders(claims[winningIndex]);
  equal((await ask('/api/v1/admin/lineup/current', { method: 'POST', headers: claimHeaders })).status, 200);
  equal((await postOwner('', losingProof)).status, 403);
  await runtime.close(); runtime = undefined;
  const storedOwner = await readFile(join(freshOwner.directory, 'credentials.json'), 'utf8');
  for (const hidden of [ownerProof, otherProof, 'fixture-owner-principal', 'fixture-other-principal']) equal(storedOwner.includes(hidden), false);
  await runtimeFor(freshOwner);
  equal((await postOwner()).body, { state: 'linked' });
  const remoteOwner = await postOwner('', winningProof, outsideTls);
  equal(remoteOwner.status, 201);
  equal(remoteOwner.headers['set-cookie'][0].includes('; Secure'), true);
  const phone = await postOwner('', winningProof, { 'X-Forwarded-For': '192.168.1.30' });
  equal(phone.status, 201);
  const resumedOwner = await postOwner('', winningProof, sessionHeaders(phone));
  equal(resumedOwner.status, 200);
  equal(resumedOwner.body.csrfToken, phone.body.csrfToken);
  equal(resumedOwner.headers['set-cookie'], undefined);
  equal((await postOwner('', losingProof, sessionHeaders(phone))).status, 403);
  equal((await ask('/api/v1/admin/lineup/current', { method: 'POST', headers: sessionHeaders(phone) })).status, 200);
  equal((await postOwner('/claim', losingProof)).status, 409);
  equal((await ask('/api/v1/admin/session', { method: 'DELETE', headers: sessionHeaders(phone) })).status, 200);
  equal((await ask('/api/v1/admin/lineup/current', { method: 'POST', headers: sessionHeaders(phone) })).status, 401);
  await runtime.close(); runtime = undefined;

  const upgradedOwner = ownerFixture(await fixture(false));
  await runtimeFor(upgradedOwner);
  equal((await postOwner()).body, { state: 'unlinked' });
  equal((await postOwner('/claim', ownerProof)).status, 409);
  equal((await postOwner('/link', ownerProof)).status, 401);
  const keyLogin = await ask('/api/v1/admin/session', { method: 'POST', headers: { ...lan, 'Content-Type': 'application/json' },
    body: JSON.stringify({ administratorSecret: upgradedOwner.secret }) });
  equal(keyLogin.status, 201);
  equal((await postOwner('/link', ownerProof, { Cookie: sessionHeaders(keyLogin).Cookie })).status, 403);
  equal((await postOwner('/link', ownerProof, sessionHeaders(keyLogin))).body, { state: 'linked' });
  equal((await postOwner('', ownerProof)).status, 201);
  equal((await postOwner('', otherProof)).status, 403);
  await runtime.close(); runtime = undefined;
  console.log(`server-provider-runtime smoke: ${checks} checks passed (refresh/backoff, real vault/runtime, fixture provider, protected status)`);
} finally {
  for (const g of gates) g.release();
  await runtime?.close();
  for (const f of fixtures) { await f.worker?.close().catch(() => {}); await f.vault.close(); await f.credentials.close(); }
  await rm(temporary, { recursive: true, force: true });
}
