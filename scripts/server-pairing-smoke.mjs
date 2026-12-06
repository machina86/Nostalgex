#!/usr/bin/env node
// Offline domain tests. No provider, credential issuance, socket or real account.
import assert from 'node:assert/strict';
import { transportAllowed, validateAccessGrant, allowsLibraryRead } from '../server/access-policy.mjs';
import { createPairingManager } from '../server/pairing.mjs';

let checks = 0;
const equal = (a, b) => { assert.deepEqual(a, b); checks++; };
function throws(fn, code) { assert.throws(fn, (error) => error.code === code); checks++; }
async function rejects(fn, code) { await assert.rejects(fn, (error) => error.code === code); checks++; }
const grant = () => ({ providerKind: 'plex', providerServerId: 'provider-fixture', principalId: 'principal-fixture', libraryIds: ['films', 'episodes'] });
const resource = () => ({ providerKind: 'plex', providerServerId: 'provider-fixture', principalId: 'principal-fixture', libraryId: 'films' });

// HTTP is explicit, and includes routed private networks rather than only one
// local subnet. These are policy inputs, never client-supplied HTTP headers.
for (const address of ['10.5.6.7', '172.16.1.2', '172.31.254.2', '192.168.1.2', '192.168.20.2', '127.0.0.1', '::1', 'fd12::7', '::ffff:10.5.6.7']) {
  equal(transportAllowed({ remoteAddress: address }), false);
  equal(transportAllowed({ remoteAddress: address, allowLanHttp: true }), true);
}
for (const address of ['192.0.2.7', '198.51.100.2', '172.15.1.1', '172.32.1.1', '169.254.1.2', '0.0.0.0', '255.255.255.255', '2001:db8::1', '', 'server.local', 'bad']) {
  equal(transportAllowed({ remoteAddress: address, allowLanHttp: true }), false);
}
equal(transportAllowed({ encrypted: true }), true);
equal(transportAllowed({ encrypted: 'true', remoteAddress: '192.0.2.1' }), false);
equal(transportAllowed({ allowLanHttp: 'on', remoteAddress: '10.1.2.3' }), false);
equal(transportAllowed(), false);

const source = grant(); const copied = validateAccessGrant(source);
source.libraryIds.push('restricted');
equal(copied.libraryIds, ['films', 'episodes']);
equal(Object.isFrozen(copied), true); equal(Object.isFrozen(copied.libraryIds), true);
equal(allowsLibraryRead(copied, resource()), true);
for (const override of [{ providerKind: 'emby' }, { providerServerId: 'other-server' }, { principalId: 'other-viewer' }, { libraryId: 'restricted' }, { libraryId: '' }]) {
  equal(allowsLibraryRead(copied, { ...resource(), ...override }), false);
}
for (const invalid of [null, [], {}, { ...grant(), role: 'admin' }, { ...grant(), token: 'fixture' }, { ...grant(), libraryIds: [] }, { ...grant(), libraryIds: ['films', 'films'] }, { ...grant(), libraryIds: Array.from({ length: 129 }, (_, i) => String(i)) }, { ...grant(), providerKind: 'other' }, { ...grant(), principalId: '\n' }, { ...grant(), principalId: ' ' }, { ...grant(), libraryIds: Array(1) }]) {
  equal(allowsLibraryRead(invalid, resource()), false);
  assert.throws(() => validateAccessGrant(invalid)); checks++;
}
equal(allowsLibraryRead(copied, null), false);

let time = 0;
const options = { now: () => time, authorizeAdmin: async (credential) => credential === 'fixture-admin', resolveGrant: async () => grant() };
const manager = createPairingManager(options);
for (const label of ['', '  ', '\nTV', 'x'.repeat(65), 17]) throws(() => manager.begin({ label }), 'invalid_label');
const pair = manager.begin({ label: 'Fixture TV', role: 'admin', grant: { libraryIds: ['restricted'] } });
equal(Object.keys(pair).sort(), ['deviceCode', 'expiresIn', 'interval', 'requestId', 'userCode']);
equal(pair.deviceCode.length, 43); equal(pair.userCode.length, 9);
equal(pair.expiresIn, 300); equal(pair.interval, 5);
equal(manager.poll(pair.deviceCode), { state: 'pending', interval: 5 });
throws(() => manager.poll(pair.deviceCode), 'slow_down');
time = 10; equal(manager.poll(pair.deviceCode), { state: 'pending', interval: 10 });
throws(() => manager.consume(pair.deviceCode), 'authorization_pending');
throws(() => manager.poll(pair.userCode), 'invalid_device_code');
await rejects(() => manager.approve(pair.userCode, 'not-admin'), 'admin_required');
equal(await manager.approve(pair.userCode.toLowerCase(), 'fixture-admin'), { state: 'approved' });
await rejects(() => manager.deny(pair.userCode, 'fixture-admin'), 'already_decided');
equal(manager.poll(pair.deviceCode), { state: 'approved', interval: 10 });
throws(() => manager.poll(pair.deviceCode), 'slow_down');
time = 20;
equal(manager.consume(pair.deviceCode), grant());
throws(() => manager.consume(pair.deviceCode), 'invalid_device_code');
await rejects(() => manager.approve(pair.userCode, 'fixture-admin'), 'invalid_user_code');

const noAdmin = createPairingManager({ now: () => time, resolveGrant: async () => grant() });
const deniedAdmin = noAdmin.begin({ label: 'TV' });
await rejects(() => noAdmin.approve(deniedAdmin.userCode, 'fixture-admin'), 'admin_required');
const noScope = createPairingManager({ ...options, resolveGrant: undefined });
const noScopePair = noScope.begin({ label: 'TV' });
await rejects(() => noScope.approve(noScopePair.userCode, 'fixture-admin'), 'provider_access_unverified');
equal(noScope.poll(noScopePair.deviceCode).state, 'pending');
for (const hook of [async () => ({ ...grant(), role: 'admin' }), async () => { throw new Error('fixture provider failure'); }]) {
  const failed = createPairingManager({ ...options, resolveGrant: hook });
  const pending = failed.begin({ label: 'TV' });
  await rejects(() => failed.approve(pending.userCode, 'fixture-admin'), 'provider_access_unverified');
}
const adminFailure = createPairingManager({ ...options, authorizeAdmin: async () => { throw new Error('fixture auth failure'); } });
await rejects(() => adminFailure.deny('unknown', 'fixture-admin'), 'admin_required');

const cancelled = manager.begin({ label: 'Cancelled' }); manager.cancel(cancelled.deviceCode);
throws(() => manager.poll(cancelled.deviceCode), 'invalid_device_code');
const denied = manager.begin({ label: 'Denied' });
equal(manager.poll(denied.deviceCode).state, 'pending');
equal(await manager.deny(denied.userCode, 'fixture-admin'), { state: 'denied' });
equal(manager.poll(denied.deviceCode).state, 'denied');
throws(() => manager.consume(denied.deviceCode), 'access_denied');
const expired = manager.begin({ label: 'Expired' }); time += 300;
throws(() => manager.poll(expired.deviceCode), 'invalid_device_code');
await rejects(() => manager.approve(expired.userCode, 'fixture-admin'), 'invalid_user_code');
const restarted = createPairingManager(options);
throws(() => restarted.poll(noScopePair.deviceCode), 'invalid_device_code');

// Expiry, cancellation, denial and competing approvals during a slow provider
// check cannot resurrect a request or replace its first approved scope.
for (const action of ['expire', 'cancel', 'deny', 'competing-approval']) {
  const resolvers = [];
  const race = createPairingManager({ ...options, resolveGrant: () => new Promise((resolve) => resolvers.push(resolve)) });
  const pending = race.begin({ label: 'Race' });
  const approval = race.approve(pending.userCode, 'fixture-admin');
  await Promise.resolve(); await Promise.resolve();
  if (action === 'expire') time += 300;
  if (action === 'cancel') race.cancel(pending.deviceCode);
  if (action === 'deny') await race.deny(pending.userCode, 'fixture-admin');
  if (action === 'competing-approval') {
    const other = race.approve(pending.userCode, 'fixture-admin');
    await Promise.resolve(); await Promise.resolve();
    resolvers[1]({ ...grant(), libraryIds: ['episodes'] }); await other;
  }
  resolvers[0](grant());
  await rejects(() => approval, ['expire', 'cancel'].includes(action) ? 'invalid_user_code' : 'already_decided');
  if (action === 'competing-approval') equal(race.consume(pending.deviceCode).libraryIds, ['episodes']);
}

const bounded = createPairingManager(options);
const batch = Array.from({ length: 32 }, () => bounded.begin({ label: 'TV' }));
equal(new Set(batch.map((p) => p.deviceCode)).size, 32); equal(new Set(batch.map((p) => p.userCode)).size, 32);
throws(() => bounded.begin({ label: 'Overflow' }), 'pairing_capacity');
batch.forEach((p) => bounded.cancel(p.deviceCode));
throws(() => bounded.begin({ label: 'Still rate limited' }), 'pairing_capacity');
time += 60; equal(bounded.begin({ label: 'Capacity recovered' }).expiresIn, 300);

console.log(`server pairing policy smoke: ${checks} checks passed (transport, VLANs, scope isolation, expiry, replay, races and bounds)`);
