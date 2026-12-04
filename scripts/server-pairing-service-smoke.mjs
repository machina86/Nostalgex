#!/usr/bin/env node
// Integration fixtures only: actual temporary credential persistence, no Plex
// account/network requests and no secret output.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rename, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bootstrapAdministrator, openCredentialStore } from '../server/credentials.mjs';
import { createPairingService } from '../server/pairing-service.mjs';

if (process.platform !== 'linux') { console.log('pairing service smoke: NOT RUN (Linux credential persistence required)'); process.exit(0); }
const temporary = await mkdtemp(join(tmpdir(), 'nx-pairing-service-'));
let checks = 0, serial = 0;
const fixtures = [], gates = [];
const equal = (a, b) => { assert.deepEqual(a, b); checks++; };
const outcome = (promise) => promise.then((value) => ({ value }), (error) => ({ error }));
const rejects = async (fn, code) => { await assert.rejects(async () => fn(), (e) => e.code === code); checks++; };
const throws = (fn, code) => { assert.throws(fn, (e) => e.code === code); checks++; };
const grant = () => ({ providerKind: 'plex', providerServerId: 'provider-fixture', principalId: 'principal-fixture', libraryIds: ['films'] });
const resource = () => ({ providerKind: 'plex', providerServerId: 'provider-fixture', principalId: 'principal-fixture', libraryId: 'films' });
function gate() { let release; const wait = new Promise((done) => { release = done; }); const result = { wait, release }; gates.push(result); return result; }
async function fixture({ proofHook, proofSeconds = 300, scopeAuthority, wrap = (store) => store } = {}) {
  let time = 1800000000, mono = 0;
  const now = () => time;
  const directory = join(temporary, 'fixture-' + serial++), key = directory + '.key';
  await bootstrapAdministrator({ dataDirectory: directory, tokenFile: key, now });
  const admin = (await readFile(key, 'utf8')).trim();
  const credentials = await openCredentialStore({ dataDirectory: directory, now });
  const contexts = [];
  const service = createPairingService({ credentials: wrap(credentials), now, monotonicNow: () => mono, scopeAuthority, resolveAccessProof: async (context) => {
    contexts.push(context);
    return proofHook ? proofHook(context, now) : { requestId: context.requestId, grant: grant(), verifiedUntil: now() + proofSeconds };
  } });
  const result = { service, credentials, admin, directory, now, contexts, advance: (seconds) => { time += seconds; mono += seconds; } };
  fixtures.push(result); return result;
}
async function approve(f) { const request = f.service.begin({ label: 'Fixture TV' }); await f.service.approve(request.userCode, f.admin); return request; }
async function rotation(f) { const file = f.directory + '.rotated'; await f.credentials.rotateAdministrator(f.admin, file); return (await readFile(file, 'utf8')).trim(); }

try {
  const normal = await fixture();
  const request = normal.service.begin({ label: 'Fixture TV' });
  await rejects(() => normal.service.issue(request.deviceCode), 'authorization_pending');
  await rejects(() => normal.service.approve(request.userCode, 'wrong'), 'admin_required');
  equal(normal.contexts.length, 0);
  await normal.service.approve(request.userCode, normal.admin);
  await rejects(() => normal.service.approve(request.userCode, normal.admin), 'already_decided');
  equal(normal.contexts, [{ requestId: request.requestId, label: 'Fixture TV' }]);
  const issued = await normal.service.issue(request.deviceCode);
  equal(normal.credentials.authenticate(issued.token)?.id, issued.deviceId);
  await rejects(() => normal.credentials.discardIssuedDevice({ deviceId: issued.deviceId, token: 'wrong' }), 'invalid_issued_credential');
  equal(normal.credentials.authenticate(issued.token)?.id, issued.deviceId);
  equal(normal.credentials.authorizeLibrary(issued.token, resource()), true);
  await rejects(() => normal.service.issue(request.deviceCode), 'invalid_device_code');
  await rejects(() => normal.service.cancel(request.deviceCode), 'invalid_device_code');
  equal(normal.credentials.listDevices(normal.admin).length, 1);
  equal(normal.credentials.findIssuedDevice(normal.admin, request.deviceCode), { deviceId: issued.deviceId, active: true });
  const restarted = createPairingService({ credentials: normal.credentials, now: normal.now });
  await rejects(() => restarted.issue(request.deviceCode), 'invalid_device_code'); await restarted.close();

  const cancelBefore = normal.service.begin({ label: 'Cancel' });
  await normal.service.cancel(cancelBefore.deviceCode);
  await rejects(() => normal.service.issue(cancelBefore.deviceCode), 'invalid_device_code');
  const denyBefore = normal.service.begin({ label: 'Deny' });
  await normal.service.deny(denyBefore.userCode, normal.admin);
  await rejects(() => normal.service.issue(denyBefore.deviceCode), 'access_denied');
  for (const proofHook of [async () => null, async (ctx, now) => ({ requestId: 'other-request', grant: grant(), verifiedUntil: now() + 300 }), async () => { throw new Error('fixture secret'); }]) {
    const f = await fixture({ proofHook }); const req = f.service.begin({ label: 'TV' });
    await rejects(() => f.service.approve(req.userCode, f.admin), 'provider_access_unverified');
    await rejects(() => f.service.issue(req.deviceCode), 'authorization_pending');
    equal(f.credentials.listDevices(f.admin).length, 0);
  }

  // Identical labels are not identity: proof has to bind the opaque request ID.
  const identities = await fixture();
  const same1 = identities.service.begin({ label: 'Same' }), same2 = identities.service.begin({ label: 'Same' });
  equal(same1.requestId === same2.requestId, false);
  await identities.service.approve(same1.userCode, identities.admin); await identities.service.approve(same2.userCode, identities.admin);
  equal(identities.contexts.map((c) => c.requestId), [same1.requestId, same2.requestId]);

  for (const action of ['cancel', 'deny', 'expire', 'rotate']) {
    const entered = gate(), held = gate();
    const f = await fixture({ proofHook: async (ctx, now) => { entered.release(); await held.wait; return { requestId: ctx.requestId, grant: grant(), verifiedUntil: now() + 300 }; } });
    const req = f.service.begin({ label: 'Slow proof' });
    const approval = outcome(f.service.approve(req.userCode, f.admin)); await entered.wait;
    await rejects(() => f.service.approve(req.userCode, f.admin), 'approval_in_progress');
    if (action === 'cancel') await f.service.cancel(req.deviceCode);
    if (action === 'deny') await f.service.deny(req.userCode, f.admin);
    if (action === 'expire') f.advance(301);
    if (action === 'rotate') await rotation(f);
    held.release(); equal((await approval).error.code, 'provider_access_unverified');
    equal(f.credentials.listDevices(action === 'rotate' ? (await readFile(f.directory + '.rotated', 'utf8')).trim() : f.admin).length, 0);
  }

  for (const action of ['cancel', 'deny', 'expire', 'proof-expire', 'rotate', 'close']) {
    const entered = gate(), held = gate(); let captured;
    const f = await fixture({ proofSeconds: action === 'proof-expire' ? 10 : 300, wrap: (store) => ({ ...store, issueVerifiedDevice: async (options) => {
      captured = await store.issueVerifiedDevice(options); entered.release(); await held.wait; return captured;
    } }) });
    const req = await approve(f), issuing = outcome(f.service.issue(req.deviceCode)); await entered.wait;
    equal(f.credentials.authenticate(captured.token)?.role, 'device');
    await rejects(() => f.service.issue(req.deviceCode), 'issuance_in_progress');
    let cancellation;
    if (action === 'cancel') cancellation = outcome(f.service.cancel(req.deviceCode));
    if (action === 'deny') cancellation = outcome(f.service.deny(req.userCode, f.admin));
    if (action === 'close') cancellation = outcome(f.service.close());
    if (action === 'expire') f.advance(301);
    if (action === 'proof-expire') f.advance(11);
    if (action === 'rotate') await rotation(f);
    held.release();
    const result = await issuing;
    equal(result.error.code, action === 'expire' ? 'pairing_expired' : ['proof-expire', 'rotate'].includes(action) ? 'authorization_changed' : 'pairing_cancelled');
    equal(f.credentials.authenticate(captured.token), null);
    if (cancellation) equal((await cancellation).error, undefined);
    if (action === 'cancel') {
      await f.service.close(); await f.credentials.close();
      const disk = await openCredentialStore({ dataDirectory: f.directory, now: f.now });
      equal(disk.authenticate(captured.token), null); await disk.close();
    }
  }

  // Rotation before the actual queued mutation is checked inside the store,
  // not merely by an earlier asynchronous authorization check.
  const beforeWrite = gate(), proceed = gate();
  const ordered = await fixture({ wrap: (store) => ({ ...store, issueVerifiedDevice: async (options) => { beforeWrite.release(); await proceed.wait; return store.issueVerifiedDevice(options); } }) });
  const orderedReq = await approve(ordered), orderedIssue = outcome(ordered.service.issue(orderedReq.deviceCode));
  await beforeWrite.wait; const newAdmin = await rotation(ordered); proceed.release();
  equal((await orderedIssue).error.code, 'admin_authorization_changed');
  equal(ordered.credentials.listDevices(newAdmin).length, 0);

  const scoped = Object.freeze({ configRevision: randomUUID(), scopeEpoch: randomUUID(), providerServerId: grant().providerServerId });
  let current = scoped;
  const scopeAuthority = { capture: () => current, isCurrent: expected => expected === current };
  const managed = await fixture({ scopeAuthority });
  const managedRequest = await approve(managed);
  const managedDevice = await managed.service.issue(managedRequest.deviceCode);
  equal(managed.contexts[0].scope, scoped);
  equal(managed.credentials.getScopedDevice(managedDevice.token).scopeEpoch, scoped.scopeEpoch);
  const staleRequest = managed.service.begin({ label: 'Old lineup TV' });
  current = Object.freeze({ ...scoped, scopeEpoch: randomUUID() });
  equal(managed.service.requestContext(staleRequest.requestId), null);
  await rejects(() => managed.service.approve(staleRequest.userCode, managed.admin), 'provider_access_unverified');
  const staleApproval = await approve(managed);
  current = null;
  await rejects(() => managed.service.issue(staleApproval.deviceCode), 'authorization_changed');
  throws(() => managed.service.begin({ label: 'No current lineup' }), 'pairing_unavailable');

  for (const phase of ['verify', 'before-write', 'after-write']) {
    current = scoped;
    const entered = gate(), resume = gate();
    let captured;
    const f = await fixture({ scopeAuthority,
      proofHook: async (context, now) => {
        if (phase === 'verify') { entered.release(); await resume.wait; }
        return { requestId: context.requestId, grant: grant(), verifiedUntil: now() + 300 };
      },
      wrap: store => ({ ...store, async issueVerifiedDevice(options) {
        if (phase === 'before-write') { entered.release(); await resume.wait; }
        captured = await store.issueVerifiedDevice(options);
        if (phase === 'after-write') { entered.release(); await resume.wait; }
        return captured;
      } }),
    });
    const req = f.service.begin({ label: 'Scope race fixture' });
    const approval = f.service.approve(req.userCode, f.admin);
    const operation = phase === 'verify' ? approval : approval.then(() => f.service.issue(req.deviceCode));
    const result = outcome(operation);
    await entered.wait;
    current = Object.freeze({ ...scoped, scopeEpoch: randomUUID() });
    resume.release();
    equal((await result).error.code, phase === 'verify' ? 'provider_access_unverified' :
      phase === 'before-write' ? 'admin_authorization_changed' : 'authorization_changed');
    equal(f.credentials.listDevices(f.admin).length, 0);
    if (captured) equal(f.credentials.getScopedDevice(captured.token), null);
  }

  // Queued persistence failure consumes the domain request but never returns a
  // token. The poisoned store cannot keep authenticating against stale memory.
  const failed = await fixture(), failedReq = await approve(failed);
  const failedFile = join(failed.directory, 'credentials.json'), backup = failedFile + '.backup';
  await rename(failedFile, backup); await mkdir(failedFile);
  await rejects(() => failed.service.issue(failedReq.deviceCode), 'credential_persistence_failed');
  equal(failed.credentials.isAvailable(), false);
  throws(() => failed.service.begin({ label: 'No stale state' }), 'pairing_unavailable');
  await failed.service.close(); await failed.credentials.close();
  await rm(failedFile, { recursive: true }); await rename(backup, failedFile);

  // If cancellation cleanup cannot persist, cancellation must report failure.
  // No plaintext was delivered; an administrator recovers the unclaimed receipt.
  const committed = gate(), releaseCommit = gate(); let orphan;
  const cleanup = await fixture({ wrap: (store) => ({ ...store, issueVerifiedDevice: async (options) => { orphan = await store.issueVerifiedDevice(options); committed.release(); await releaseCommit.wait; return orphan; } }) });
  const cleanupReq = await approve(cleanup), cleanupIssue = outcome(cleanup.service.issue(cleanupReq.deviceCode));
  await committed.wait;
  const cleanupFile = join(cleanup.directory, 'credentials.json'), cleanupBackup = cleanupFile + '.backup';
  await rename(cleanupFile, cleanupBackup); await mkdir(cleanupFile);
  const cleanupCancel = outcome(cleanup.service.cancel(cleanupReq.deviceCode)); releaseCommit.release();
  equal((await cleanupIssue).error.code, 'credential_persistence_failed');
  equal((await cleanupCancel).error.code, 'credential_persistence_failed');
  equal(cleanup.credentials.authenticate(orphan.token), null);
  await cleanup.service.close(); await cleanup.credentials.close();
  await rm(cleanupFile, { recursive: true }); await rename(cleanupBackup, cleanupFile);
  const recovery = await openCredentialStore({ dataDirectory: cleanup.directory, now: cleanup.now });
  const found = recovery.findIssuedDevice(cleanup.admin, cleanupReq.deviceCode);
  equal(found, { deviceId: orphan.deviceId, active: true });
  await recovery.revokeDevice(cleanup.admin, found.deviceId); equal(recovery.authenticate(orphan.token), null); await recovery.close();

  // In-flight writes keep a slot even when their manager request is consumed.
  const capacityEntered = gate(), capacityHeld = gate();
  const bounded = await fixture({ wrap: (store) => ({ ...store, issueVerifiedDevice: async (options) => { const issued = await store.issueVerifiedDevice(options); capacityEntered.release(); await capacityHeld.wait; return issued; } }) });
  const boundedReq = await approve(bounded), boundedIssue = outcome(bounded.service.issue(boundedReq.deviceCode)); await capacityEntered.wait;
  for (let i = 0; i < 31; i++) bounded.service.begin({ label: 'TV' });
  bounded.advance(61); throws(() => bounded.service.begin({ label: 'Overflow' }), 'pairing_capacity');
  capacityHeld.release(); equal((await boundedIssue).error, undefined);
  console.log(`pairing service smoke: ${checks} checks passed (proof binding, authorization races, durable issuance/cancellation, restart, cleanup failure and bounds)`);
} finally {
  for (const pending of gates) pending.release();
  for (const f of fixtures) { await f.service.close().catch(() => {}); await f.credentials.close(); }
  await rm(temporary, { recursive: true, force: true });
}
