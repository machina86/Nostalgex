#!/usr/bin/env node
// All provider responses are fixtures. Local stores use disposable temp files.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, chmod, stat, rm, rename, symlink, link, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { initializeProviderVault, openProviderVault } from '../server/provider-vault.mjs';
import { bootstrapAdministrator, openCredentialStore } from '../server/credentials.mjs';
import { createPlexIndexerSetup } from '../server/plex-indexer.mjs';
import { createPlexPairingAdapters } from '../server/plex-pairing.mjs';

if (process.platform !== 'linux') { console.log('indexer smoke: NOT RUN (Linux protected storage required)'); process.exit(0); }
let checks = 0, serial = 0;
const equal = (a, b) => { assert.deepEqual(a, b); checks++; };
const rejects = async (fn, code) => { await assert.rejects(async () => fn(), (e) => e.code === code); checks++; };
const outcome = (p) => p.then((value) => ({ value }), (error) => ({ error }));
function gate() { let release; const wait = new Promise((r) => { release = r; }); return { wait, release }; }
const response = (v) => new Response(JSON.stringify(v), { headers: { 'content-type': 'application/json' } });
const temporary = await mkdtemp(join(tmpdir(), 'nx-indexer-')), fixtures = [];
function profile(time = 1800000000) { return { grant: { providerKind: 'plex', providerServerId: 'server-fixture', principalId: 'principal-fixture', libraryIds: ['1'] },
  serverUrl: 'https://media.example.test:32400', allowLanHttp: false, clientId: 'client-fixture', accountToken: 'fixture-indexer-token', verifiedAt: time, verifiedUntil: time + 300 }; }
async function fixture() {
  const root = join(temporary, 'fixture-' + serial++), directory = join(root, 'data'), keyFile = join(root, 'provider.key'), adminFile = join(root, 'admin.key');
  await mkdir(root); let time = 1800000000, mono = 0;
  const now = () => time;
  await bootstrapAdministrator({ dataDirectory: directory, tokenFile: adminFile, now });
  const admin = (await readFile(adminFile, 'utf8')).trim(), credentials = await openCredentialStore({ dataDirectory: directory, now });
  await initializeProviderVault({ dataDirectory: directory, keyFile });
  const vault = await openProviderVault({ dataDirectory: directory, keyFile, now });
  const f = { root, directory, keyFile, admin, credentials, vault, now, monotonicNow: () => mono, file: join(directory, 'provider-vault.json'),
    advance(seconds) { time += seconds; mono += seconds; }, wall(seconds) { time += seconds; },
    async reopen() { await f.vault.close(); f.vault = await openProviderVault({ dataDirectory: directory, keyFile, now }); return f.vault; } };
  fixtures.push(f); return f;
}
async function saved(f) { const p = profile(f.now()); const result = await f.vault.saveVerifiedProfile(p, { authorize: () => true }); return { p, result }; }
async function rotate(f) { const file = join(f.root, 'rotated.key'); await f.credentials.rotateAdministrator(f.admin, file); return (await readFile(file, 'utf8')).trim(); }
function indexer(f, { handler, wrap = (v) => v } = {}) {
  const calls = [];
  const setup = createPlexIndexerSetup({ credentials: f.credentials, vault: wrap(f.vault), clientId: 'client-fixture', now: f.now, monotonicNow: f.monotonicNow,
    selection: { serverUrl: profile().serverUrl, providerServerId: 'server-fixture', libraryIds: ['1'] },
    fetch: async (url, options) => {
      calls.push({ url, options });
      if (handler) { const result = await handler(url, options); if (result) return result; }
      const path = new URL(url).pathname;
      if (path === '/api/v2/pins') return response({ id: 1, code: 'FixtureStrongCode', expiresIn: 900 });
      if (path === '/api/v2/pins/1') return response({ id: 1, code: 'FixtureStrongCode', authToken: 'fixture-indexer-token' });
      if (path === '/api/v2/user') return response({ uuid: 'principal-fixture', username: 'must-not-export' });
      if (path === '/api/v2/resources') return response([{ clientIdentifier: 'server-fixture', provides: 'server', accessToken: 'fixture-resource-token', connections: [{ uri: profile().serverUrl }] }]);
      if (path === '/identity') return response({ MediaContainer: { machineIdentifier: 'server-fixture' } });
      if (path === '/library/sections') return response({ MediaContainer: { Directory: [{ key: '1', type: 'movie' }] } });
      throw new Error('unexpected fixture request');
    } });
  return { setup, calls };
}
async function consent(f, setup) { const started = await setup.start(f.admin); f.advance(5); equal((await setup.poll(started.requestId, f.admin)).state, 'proof_ready'); return started.requestId; }

try {
  const f = await fixture();
  equal(f.vault.status(), { available: true, configured: false, verificationRequired: true }); equal(f.vault.getVerifiedProfile(), null);
  equal((await stat(f.keyFile)).mode & 0o777, 0o600); equal((await stat(f.file)).mode & 0o777, 0o600);
  await rejects(() => initializeProviderVault({ dataDirectory: f.directory, keyFile: f.keyFile }), 'provider_vault_in_use');
  await rejects(() => openProviderVault({ dataDirectory: f.directory, keyFile: f.keyFile }), 'provider_vault_in_use');
  await rejects(() => f.vault.saveVerifiedProfile(profile(), {}), 'provider_authorization_changed');
  await rejects(() => f.vault.saveVerifiedProfile(profile(), { authorize: () => false }), 'provider_authorization_changed'); equal(f.vault.isAvailable(), true);
  const mutable = profile(); const persisted = f.vault.saveVerifiedProfile(mutable, { authorize: () => true }); mutable.accountToken = 'replacement-must-not-apply'; mutable.grant.libraryIds.push('2');
  const result = await persisted; equal(typeof result.generation, 'string'); equal(Object.keys(result), ['generation']);
  equal(f.vault.getVerifiedProfile().accountToken, 'fixture-indexer-token'); equal(f.vault.getVerifiedProfile().grant.libraryIds, ['1']); equal(Object.isFrozen(f.vault.getVerifiedProfile().grant.libraryIds), true);
  let disk = await readFile(f.file, 'utf8');
  for (const value of ['fixture-indexer-token', 'principal-fixture', 'server-fixture', 'media.example.test', 'client-fixture']) equal(disk.includes(value), false);
  equal((await readFile(join(f.directory, 'credentials.json'), 'utf8')).includes('fixture-indexer-token'), false);
  await f.reopen(); equal(f.vault.getVerifiedProfile(), null); equal(f.vault.readForRevalidation().generation, result.generation); equal(f.vault.status().verificationRequired, true);
  f.advance(300); equal(f.vault.getVerifiedProfile(), null); equal(f.vault.status().verificationRequired, true); equal(f.vault.readForRevalidation().accountToken, 'fixture-indexer-token');
  await rejects(() => f.vault.saveVerifiedProfile(profile(), { authorize: () => true }), 'invalid_provider_profile'); equal(f.vault.isAvailable(), true);
  await f.vault.clear({ authorize: () => true }); equal(f.vault.readForRevalidation(), null); await f.reopen(); equal(f.vault.status().configured, false);
  const first = await saved(f), next = await saved(f); equal(first.result.generation === next.result.generation, false);
  f.wall(-1); equal(f.vault.getVerifiedProfile(), null); f.wall(1);
  await f.vault.close(); equal(f.vault.getVerifiedProfile(), null); equal(f.vault.readForRevalidation(), null);
  await rejects(() => initializeProviderVault({ dataDirectory: f.directory, keyFile: join(f.root, 'other.key') }), 'provider_vault_exists');
  await f.reopen();

  for (const change of [p => { p.accountToken = 'bad\nheader'; }, p => { p.verifiedUntil += 1; }, p => { p.grant.providerKind = 'emby'; }, p => { p.serverUrl += '/path'; },
    p => { p.serverUrl = 'http://192.168.1.10:32400'; }, p => { p.serverUrl = 'https://user:pass@media.example.test'; }, p => { p.extra = 'unexpected'; }, p => { p.grant.libraryIds = []; }]) {
    const bad = profile(f.now()); change(bad); await rejects(() => f.vault.saveVerifiedProfile(bad, { authorize: () => true }), 'invalid_provider_profile');
  }
  const local = profile(f.now()); local.serverUrl = 'http://192.168.1.10:32400'; local.allowLanHttp = true;
  await f.vault.saveVerifiedProfile(local, { authorize: () => true }); equal(f.vault.getVerifiedProfile().serverUrl, local.serverUrl);

  // Invalid keys/envelopes never auto-reset, regenerate or expose plaintext.
  for (const target of ['key-missing', 'key-wrong', 'key-wide', 'key-symlink', 'key-hardlink', 'vault-wide', 'vault-symlink', 'vault-hardlink', 'vault-oversized', 'vault-bad-json', 'vault-future', 'vault-wrong-server', 'vault-tag', 'vault-ciphertext']) {
    const g = await fixture(); await saved(g); await g.vault.close(); const original = await readFile(g.file, 'utf8');
    if (target === 'key-missing') await rm(g.keyFile);
    if (target === 'key-wrong') await writeFile(g.keyFile, 'A'.repeat(43) + '\n');
    if (target === 'key-wide') await chmod(g.keyFile, 0o644);
    if (target === 'key-symlink') { await rename(g.keyFile, g.keyFile + '.real'); await symlink(g.keyFile + '.real', g.keyFile); }
    if (target === 'key-hardlink') await link(g.keyFile, g.keyFile + '.link');
    if (target === 'vault-wide') await chmod(g.file, 0o644);
    if (target === 'vault-symlink') { await rename(g.file, g.file + '.real'); await symlink(g.file + '.real', g.file); }
    if (target === 'vault-hardlink') await link(g.file, g.file + '.link');
    if (target === 'vault-oversized') await writeFile(g.file, 'x'.repeat(65537));
    if (target === 'vault-bad-json') await writeFile(g.file, '{bad');
    const envelope = JSON.parse(original);
    if (target === 'vault-future') envelope.schemaVersion = 2;
    if (target === 'vault-wrong-server') envelope.serverId = randomUUID();
    if (target === 'vault-tag') envelope.tag = 'A'.repeat(22);
    if (target === 'vault-ciphertext') envelope.ciphertext = (envelope.ciphertext[0] === 'A' ? 'B' : 'A') + envelope.ciphertext.slice(1);
    if (['vault-future','vault-wrong-server','vault-tag','vault-ciphertext'].includes(target)) await writeFile(g.file, JSON.stringify(envelope));
    const before = await readFile(g.file, 'utf8');
    await rejects(() => openProviderVault({ dataDirectory: g.directory, keyFile: g.keyFile, now: g.now }), 'invalid_provider_vault'); equal(await readFile(g.file, 'utf8'), before);
  }
  const inside = join(temporary, 'inside'); await mkdir(inside);
  await rejects(() => initializeProviderVault({ dataDirectory: inside, keyFile: join(inside, 'key') }), 'separate_provider_key_required');
  const insideAlias = join(temporary, 'inside-alias'); await symlink(inside, insideAlias);
  await rejects(() => initializeProviderVault({ dataDirectory: inside, keyFile: join(insideAlias, 'key') }), 'separate_provider_key_required');
  const init = join(temporary, 'init'), output = join(temporary, 'existing.key'); await writeFile(output, 'keep', { mode: 0o600 });
  await rejects(() => initializeProviderVault({ dataDirectory: init, keyFile: output }), 'provider_vault_initialization_failed'); equal(await readFile(output, 'utf8'), 'keep');

  const cliDirectory = join(temporary, 'cli-data'), cliKey = join(temporary, 'cli.key');
  const cliArgs = [fileURLToPath(new URL('../server/provider-admin.mjs', import.meta.url)), 'init', '--data-dir', cliDirectory, '--key-file', cliKey];
  const cli = spawnSync(process.execPath, cliArgs, { encoding: 'utf8' }); equal(cli.status, 0);
  const cliSecret = (await readFile(cliKey, 'utf8')).trim(); equal((cli.stdout + cli.stderr).includes(cliSecret), false);
  equal(spawnSync(process.execPath, cliArgs, { encoding: 'utf8' }).status, 1); equal((await readFile(cliKey, 'utf8')).trim(), cliSecret);
  equal(spawnSync(process.execPath, [cliArgs[0], 'wrong'], { encoding: 'utf8' }).status, 1);
  const alias = join(temporary, 'canonical-alias'); await symlink(f.directory, alias);
  await rejects(() => openProviderVault({ dataDirectory: alias, keyFile: f.keyFile }), 'provider_vault_in_use');

  // Queued writes recheck authorization; uncertain writes poison the handle.
  const denied = await fixture(); let permitted = true;
  const changed = outcome(denied.vault.saveVerifiedProfile(profile(), { authorize: () => permitted })); permitted = false;
  equal((await changed).error.code, 'provider_authorization_changed'); equal(denied.vault.isAvailable(), true);
  const uncertain = await fixture(); let calls = 0;
  await rejects(() => uncertain.vault.saveVerifiedProfile(profile(), { authorize: () => ++calls === 1 }), 'provider_authorization_changed');
  equal(uncertain.vault.isAvailable(), false); equal(uncertain.vault.getVerifiedProfile(), null);
  await rejects(() => uncertain.vault.clear({ authorize: () => true }), 'provider_vault_unavailable');
  await uncertain.reopen(); equal(uncertain.vault.readForRevalidation()?.grant.principalId, 'principal-fixture');
  const broken = await fixture(); await rename(broken.directory, broken.directory + '.moved'); await writeFile(broken.directory, 'not a directory');
  await rejects(() => broken.vault.saveVerifiedProfile(profile(), { authorize: () => true }), 'provider_vault_persistence_failed'); equal(broken.vault.isAvailable(), false);

  const integrated = await fixture(), { setup, calls: providerCalls } = indexer(integrated);
  for (const method of ['start','poll','complete']) await rejects(() => method === 'start' ? setup.start('wrong') : setup[method]('unknown','wrong'), 'admin_required'); equal(providerCalls.length, 0);
  const start = await setup.start(integrated.admin);
  await rejects(() => setup.start(integrated.admin), 'indexer_setup_in_progress');
  await rejects(() => setup.complete(start.requestId, integrated.admin), 'provider_proof_required');
  integrated.advance(5); equal((await setup.poll(start.requestId, integrated.admin)).state, 'proof_ready');
  const done = await setup.complete(start.requestId, integrated.admin);
  equal(done.state, 'configured'); equal(integrated.vault.getVerifiedProfile().grant.principalId, 'principal-fixture');
  for (const value of ['token', 'principal-fixture', 'media.example.test', 'must-not-export']) equal(JSON.stringify(done).includes(value), false);
  equal(providerCalls.filter(c => new URL(c.url).pathname === '/identity')[0].options.headers['X-Plex-Token'], undefined);
  equal(providerCalls.filter(c => new URL(c.url).pathname === '/library/sections')[0].options.headers['X-Plex-Token'], 'fixture-resource-token');
  await rejects(() => setup.complete(start.requestId, integrated.admin), 'indexer_setup_invalidated');
  // Actual pairing verifier configuration can now come from this independently verified profile.
  const verified = integrated.vault.getVerifiedProfile();
  const pairingAdapters = createPlexPairingAdapters({ credentials: integrated.credentials,
    plex: { serverUrl: verified.serverUrl, providerServerId: verified.grant.providerServerId, indexerPrincipalId: verified.grant.principalId,
      libraryIds: verified.grant.libraryIds, clientId: verified.clientId, allowLanHttp: verified.allowLanHttp }, now: integrated.now, monotonicNow: integrated.monotonicNow });
  equal(pairingAdapters.pairing.begin({ label: 'Fixture TV' }).expiresIn, 300); await pairingAdapters.close();
  await setup.close(); await integrated.reopen(); equal(integrated.vault.getVerifiedProfile(), null);
  equal(integrated.vault.readForRevalidation().generation, done.generation);
  const refresh = indexer(integrated); const refreshed = await refresh.setup.revalidate();
  equal(refreshed.state, 'configured'); equal(integrated.vault.getVerifiedProfile().grant.principalId, 'principal-fixture');
  equal(refresh.calls.length, 4); equal(refresh.calls.some(c => new URL(c.url).pathname.includes('/pins')), false);
  equal(refreshed.generation === done.generation, false); await refresh.setup.close();
  equal(integrated.vault.getVerifiedProfile() !== null, true);
  const deniedRefresh = indexer(integrated, { handler: (url) => new URL(url).pathname === '/api/v2/user' ? new Response('hidden', { status: 401 }) : undefined });
  await rejects(() => deniedRefresh.setup.revalidate(), 'provider_auth_failed'); equal(integrated.vault.getVerifiedProfile(), null); await deniedRefresh.setup.close();

  // Publication is the setup decision point. A delayed reply cannot make a
  // later cancel falsely claim it reversed an already committed profile.
  const delivered = await fixture(), deliveryGate = gate(), published = gate();
  const delivery = indexer(delivered, { wrap: v => ({ ...v, saveVerifiedProfile: async (...args) => {
    const result = await v.saveVerifiedProfile(...args); published.release(); await deliveryGate.wait; return result;
  } }) });
  const deliveryId = await consent(delivered, delivery.setup), pendingReply = outcome(delivery.setup.complete(deliveryId, delivered.admin));
  await published.wait;
  await rejects(() => delivery.setup.cancel(deliveryId, delivered.admin), 'indexer_setup_already_completed');
  deliveryGate.release(); equal((await pendingReply).value.state, 'configured'); await delivery.setup.close();

  for (const mismatch of ['account', 'resource', 'origin', 'identity', 'sections']) {
    const g = await fixture(); let accountCalls = 0;
    const { setup } = indexer(g, { handler: (url) => {
      const path = new URL(url).pathname;
      if (mismatch === 'account' && path === '/api/v2/user') return response(++accountCalls === 1 ? { uuid: 'first-principal' } : { uuid: 'other-principal' });
      if (mismatch === 'resource' && path === '/api/v2/resources') return response([]);
      if (mismatch === 'origin' && path === '/api/v2/resources') return response([{ clientIdentifier: 'server-fixture', provides: 'server', accessToken: 'fixture-token', connections: [{ uri: 'https://other.example.test' }] }]);
      if (mismatch === 'identity' && path === '/identity') return response({ MediaContainer: { machineIdentifier: 'wrong' } });
      if (mismatch === 'sections' && path === '/library/sections') return response({ MediaContainer: { Directory: [] } });
    } });
    const id = await consent(g, setup); await rejects(() => setup.complete(id, g.admin), 'provider_access_denied'); equal(g.vault.status().configured, false); await setup.close();
  }
  for (const stage of ['account', 'sections', 'persistence']) for (const action of ['cancel', 'rotate', 'expiry', 'shutdown']) {
    const g = await fixture(), held = gate(), entered = gate();
    const { setup } = indexer(g, {
      handler: async (url) => { if ((stage === 'account' && new URL(url).pathname === '/api/v2/user') || (stage === 'sections' && new URL(url).pathname === '/library/sections')) { entered.release(); await held.wait; } },
      wrap: (v) => ({ ...v, saveVerifiedProfile: async (...args) => { if (stage === 'persistence') { entered.release(); await held.wait; } return v.saveVerifiedProfile(...args); } }) });
    const id = await consent(g, setup), completing = outcome(setup.complete(id, g.admin)); await entered.wait;
    let closing;
    if (action === 'cancel') setup.cancel(id, g.admin);
    if (action === 'rotate') await rotate(g);
    if (action === 'expiry') g.advance(300);
    if (action === 'shutdown') closing = setup.close();
    held.release(); const result = await completing;
    equal(['indexer_setup_invalidated','provider_proof_required','provider_authorization_changed'].includes(result.error.code), true);
    equal(g.vault.status().configured, false); await (closing || setup.close());
  }
} finally {
  for (const f of fixtures) { await f.vault.close(); await f.credentials.close(); }
  await rm(temporary, { recursive: true, force: true });
}
console.log(`server indexer smoke: ${checks} checks passed (encrypted vault, independent Plex consent, persistence and authorization races)`);
