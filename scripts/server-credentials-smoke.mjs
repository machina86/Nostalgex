#!/usr/bin/env node
// Local filesystem/process tests only. Tokens are fixtures and never printed.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, writeFile, stat, chmod, mkdir, rename, symlink, unlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { bootstrapAdministrator, openCredentialStore } from '../server/credentials.mjs';
import { createPairingManager } from '../server/pairing.mjs';

if (process.platform !== 'linux') {
  console.log('server credentials smoke: NOT RUN (Linux storage/IPC target required)');
  process.exit(0);
}
const root = fileURLToPath(new URL('../', import.meta.url));
const temporary = await mkdtemp(join(tmpdir(), 'nx-credentials-'));
let checks = 0, store, child;
let time = 1800000000;
const now = () => time;
const equal = (a, b) => { assert.deepEqual(a, b); checks++; };
const rejects = async (fn, code) => { await assert.rejects(fn, (e) => code === undefined || e.code === code); checks++; };
const throws = (fn, code) => { assert.throws(fn, (e) => e.code === code); checks++; };
const grant = () => ({ providerKind: 'plex', providerServerId: 'provider-fixture', principalId: 'principal-fixture', libraryIds: ['films'] });
const resource = () => ({ ...grant(), libraryIds: undefined, libraryId: 'films' });
const args = (extra = {}) => ({ deviceCode: randomBytes(32).toString('base64url'), pairingExpiresAt: time + 300, label: 'Fixture TV', grant: grant(), grantValidUntil: time + 60, expiresIn: 120, ...extra });
const readSecret = async (file) => (await readFile(file, 'utf8')).trim();
async function close() { if (store) { await store.close(); store = undefined; } }

try {
  const directory = join(temporary, 'data'), output = join(temporary, 'administrator.key');
  const options = { dataDirectory: directory, now };
  const boot = await bootstrapAdministrator({ ...options, tokenFile: output });
  const admin = await readSecret(output);
  equal((await stat(output)).mode & 0o777, 0o600);
  const file = join(directory, 'credentials.json');
  equal((await stat(file)).mode & 0o777, 0o600);
  equal((await readFile(file, 'utf8')).includes(admin), false);
  await rejects(() => bootstrapAdministrator({ ...options, tokenFile: join(temporary, 'second.key') }), 'already_initialized');
  await rejects(() => stat(join(temporary, 'second.key')));
  await symlink(directory, join(temporary, 'alias'));
  store = await openCredentialStore(options);
  equal(store.authenticate(admin), { role: 'admin', id: boot.administratorId });
  equal(store.authenticate('invalid'), null);
  equal(store.authorizeLibrary(admin, resource()), false); // Admin alone proves no provider access.
  await rejects(() => openCredentialStore(options), 'credential_store_in_use');
  await rejects(() => openCredentialStore({ ...options, dataDirectory: join(temporary, 'alias') }), 'credential_store_in_use');

  // Existing policy hooks can authenticate against durable state. Provider
  // proof is still a fixture, not an implemented live provider adapter.
  const manager = createPairingManager({ authorizeAdmin: async (c) => store.authenticate(c)?.role === 'admin', resolveGrant: async () => grant() });
  const pairing = manager.begin({ label: 'Fixture TV' });
  await manager.approve(pairing.userCode, admin);
  const issued = await store.issueVerifiedDevice(args({ deviceCode: pairing.deviceCode, grant: manager.consume(pairing.deviceCode) }));
  equal(store.authenticate(issued.token), { role: 'device', id: issued.deviceId, expiresAt: issued.expiresAt });
  equal(store.findIssuedDevice(admin, pairing.deviceCode), { deviceId: issued.deviceId, active: true });
  throws(() => store.findIssuedDevice(issued.token, pairing.deviceCode), 'admin_required');
  equal(store.authorizeLibrary(issued.token, resource()), true);
  for (const changed of [{ providerKind: 'emby' }, { providerServerId: 'another-server' }, { principalId: 'another-principal' }, { libraryId: 'restricted' }]) equal(store.authorizeLibrary(issued.token, { ...resource(), ...changed }), false);
  throws(() => store.listDevices(issued.token), 'admin_required');
  await rejects(() => store.revokeDevice(issued.token, issued.deviceId), 'admin_required');
  const publicList = JSON.stringify(store.listDevices(admin));
  for (const hidden of [admin, issued.token, 'tokenHash', 'principalId', 'libraryIds']) equal(publicList.includes(hidden), false);
  equal(Object.keys(store.listDevices(admin)[0]).sort(), ['createdAt', 'expiresAt', 'grantValidUntil', 'id', 'label']);
  const disk = await readFile(file, 'utf8');
  equal(disk.includes(issued.token), false); equal(disk.includes(pairing.deviceCode), false);

  const mutable = args({ expiresIn: 1000 });
  const promise = store.issueVerifiedDevice(mutable);
  mutable.grant.libraryIds.push('restricted');
  const copied = await promise;
  equal(store.authorizeLibrary(copied.token, { ...resource(), libraryId: 'restricted' }), false);
  const simultaneous = args();
  const two = await Promise.allSettled([store.issueVerifiedDevice(simultaneous), store.issueVerifiedDevice(simultaneous)]);
  equal(two.filter((r) => r.status === 'fulfilled').length, 1);
  equal(two.find((r) => r.status === 'rejected').reason.code, 'pairing_already_issued');
  const many = await Promise.all(Array.from({ length: 8 }, () => store.issueVerifiedDevice(args())));
  await close();
  store = await openCredentialStore(options);
  for (const device of [issued, copied, ...many]) equal(store.authenticate(device.token)?.id, device.deviceId);
  equal(await store.revokeDevice(admin, issued.deviceId), true);
  equal(store.authenticate(issued.token), null);
  await rejects(() => store.issueVerifiedDevice(args({ deviceCode: pairing.deviceCode })), 'pairing_already_issued');
  await close(); store = await openCredentialStore(options);
  equal(store.authenticate(issued.token), null); // Revocation survives restart.
  equal(store.findIssuedDevice(admin, pairing.deviceCode), { deviceId: issued.deviceId, active: false });
  equal(await store.revokeDevice(admin, issued.deviceId), false);

  time += 61;
  equal(store.authenticate(copied.token)?.role, 'device');
  equal(store.authorizeLibrary(copied.token, resource()), false); // Proof expires before credential.
  await rejects(() => store.updateVerifiedGrant(copied.deviceId, { ...grant(), principalId: 'someone-else' }, time + 60), 'grant_identity_changed');
  await store.updateVerifiedGrant(copied.deviceId, grant(), time + 60);
  equal(store.authorizeLibrary(copied.token, resource()), true);
  for (const invalid of [args({ pairingExpiresAt: time }), args({ pairingExpiresAt: time + 301 }), args({ expiresIn: 0 }), args({ expiresIn: 30 * 86400 + 1 }), args({ grantValidUntil: time }), args({ expiresIn: 5000, grantValidUntil: time + 3601 }), args({ grant: { ...grant(), role: 'admin' } })]) await rejects(() => store.issueVerifiedDevice(invalid));
  const rotatedFile = join(temporary, 'rotated.key');
  await rejects(() => store.rotateAdministrator('bad', rotatedFile), 'admin_required');
  await store.rotateAdministrator(admin, rotatedFile);
  const rotated = await readSecret(rotatedFile);
  equal(store.authenticate(admin), null); equal(store.authenticate(rotated)?.role, 'admin');
  equal(store.authenticate(copied.token)?.role, 'device');
  await close(); store = await openCredentialStore(options);
  equal(store.authenticate(admin), null); equal(store.authenticate(rotated)?.role, 'admin');
  time += 60;
  equal(store.authenticate(many[0].token), null);
  await close();

  // Fail closed without modifying malformed/future/mismatched or overly broad
  // persisted state. Reopening after repair also proves lease cleanup.
  const original = await readFile(file, 'utf8');
  const parsed = JSON.parse(original);
  for (const invalid of ['{bad', JSON.stringify({ ...parsed, schemaVersion: 2 }), JSON.stringify({ ...parsed, serverId: 'wrong-server' }), JSON.stringify({ ...parsed, token: 'fixture' }), JSON.stringify({ ...parsed, administrator: { ...parsed.administrator, tokenHash: 'bad' } }), 'x'.repeat(1024 * 1024 + 1)]) {
    await writeFile(file, invalid, { mode: 0o600 });
    await rejects(() => openCredentialStore(options), 'invalid_credential_store');
    equal(await readFile(file, 'utf8'), invalid);
  }
  await writeFile(file, original); await chmod(file, 0o644);
  await rejects(() => openCredentialStore(options), 'invalid_credential_store');
  await chmod(file, 0o600);
  const saved = join(directory, 'saved.json'); await rename(file, saved); await symlink(saved, file);
  await rejects(() => openCredentialStore(options), 'invalid_credential_store');
  await unlink(file); await rename(saved, file);
  store = await openCredentialStore(options);
  await rename(file, saved); await mkdir(file);
  await rejects(() => store.issueVerifiedDevice(args()), 'credential_persistence_failed');
  equal(store.authenticate(rotated), null);
  await rm(file, { recursive: true }); await rename(saved, file);
  await rejects(() => store.issueVerifiedDevice(args()), 'credential_store_unavailable');
  await close(); store = await openCredentialStore(options);
  equal(store.authenticate(rotated)?.role, 'admin'); await close();

  // Kernel-held lease is released after a crash, unlike a PID/lock directory.
  const fixture = join(temporary, 'lease-child.mjs');
  const moduleUrl = new URL('../server/credentials.mjs', import.meta.url).href;
  await writeFile(fixture, `import { openCredentialStore } from ${JSON.stringify(moduleUrl)};\ntry { await openCredentialStore({dataDirectory:process.argv[2]}); process.send('opened'); process.on('message',()=>{}); } catch { process.send('failed'); process.exitCode=1; }\n`);
  child = fork(fixture, [directory], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  equal((await once(child, 'message'))[0], 'opened');
  await rejects(() => openCredentialStore(options), 'credential_store_in_use');
  const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited; child = undefined;
  store = await openCredentialStore(options); equal(store.authenticate(rotated)?.role, 'admin'); await close();

  const capacityDir = join(temporary, 'capacity'), capacityKey = join(temporary, 'capacity.key');
  await bootstrapAdministrator({ dataDirectory: capacityDir, tokenFile: capacityKey, now });
  const capacityAdmin = await readSecret(capacityKey);
  store = await openCredentialStore({ dataDirectory: capacityDir, now });
  const capacityBatch = await Promise.all(Array.from({ length: 64 }, () => store.issueVerifiedDevice(args({ expiresIn: 86400 }))));
  equal(store.listDevices(capacityAdmin).length, 64);
  await rejects(() => store.issueVerifiedDevice(args()), 'credential_capacity');
  await store.revokeDevice(capacityAdmin, capacityBatch[0].deviceId);
  await store.issueVerifiedDevice(args()); equal(store.listDevices(capacityAdmin).length, 64);
  for (const record of store.listDevices(capacityAdmin)) await store.revokeDevice(capacityAdmin, record.id);
  for (let i = 65; i < 160; i++) { const item = await store.issueVerifiedDevice(args()); await store.revokeDevice(capacityAdmin, item.deviceId); }
  await rejects(() => store.issueVerifiedDevice(args()), 'credential_capacity');
  time += 301; await store.issueVerifiedDevice(args()); equal(store.listDevices(capacityAdmin).length, 1);
  await close();

  const inside = join(temporary, 'inside'); await mkdir(inside);
  await symlink(inside, join(temporary, 'inside-alias'));
  for (const path of [join(inside, 'admin.key'), join(temporary, 'inside-alias', 'admin.key')]) await rejects(() => bootstrapAdministrator({ dataDirectory: inside, tokenFile: path, now }), 'separate_token_file_required');
  const existing = join(temporary, 'existing.key'); await writeFile(existing, 'keep');
  await rejects(() => bootstrapAdministrator({ dataDirectory: inside, tokenFile: existing, now }));
  equal(await readFile(existing, 'utf8'), 'keep');
  const cliDir = join(temporary, 'cli'), cliKey = join(temporary, 'cli.key');
  const cliArgs = ['server/admin.mjs', 'bootstrap', '--data-dir', cliDir, '--token-file', cliKey];
  const cli = spawnSync(process.execPath, cliArgs, { cwd: root, encoding: 'utf8' });
  equal(cli.status, 0);
  const cliSecret = await readSecret(cliKey);
  equal((cli.stdout + cli.stderr).includes(cliSecret), false);
  equal((await readFile(join(cliDir, 'credentials.json'), 'utf8')).includes(cliSecret), false);
  equal(spawnSync(process.execPath, cliArgs, { cwd: root, encoding: 'utf8' }).status, 1);
  equal(spawnSync(process.execPath, ['server/admin.mjs'], { cwd: root, encoding: 'utf8' }).status, 1);
  console.log(`server credentials smoke: ${checks} checks passed (bootstrap, persistence, scopes, revocation, expiry, rotation, concurrency, crash lease and failure recovery)`);
} finally {
  if (child) { const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited; }
  await close(); await rm(temporary, { recursive: true, force: true });
}
