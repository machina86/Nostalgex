#!/usr/bin/env node
// Fixture fetch only: never contact Plex or load actual credentials.
import assert from 'node:assert/strict';
import { createPlexAccessVerifier } from '../server/plex-access.mjs';

let checks = 0, time = 1800000000;
const equal = (a, b) => { assert.deepEqual(a, b); checks++; };
const rejects = async (fn, code) => { await assert.rejects(async () => fn(), (e) => e.code === code); checks++; };
const target = 'https://media.example.test:32400';
const proof = () => ({ requestId: 'request-fixture', accountToken: 'fixture-account-secret', expiresAt: time + 300 });
const account = () => ({ uuid: 'principal-fixture', username: 'not-exported' });
const resources = () => [{ clientIdentifier: 'provider-fixture', provides: 'server', accessToken: 'fixture-server-secret', connections: [{ uri: target }] }];
const identity = () => ({ MediaContainer: { machineIdentifier: 'provider-fixture' } });
const sections = () => ({ MediaContainer: { Directory: [{ key: '1', type: 'movie', title: 'Not exported' }, { key: 2, type: 'show' }, { key: '3', type: 'artist' }] } });
function fixture(overrides = {}, config = {}) {
  const calls = [];
  const responses = { '/api/v2/user': account(), '/api/v2/resources': resources(), '/identity': identity(), '/library/sections': sections(), ...overrides };
  const verify = createPlexAccessVerifier({
    serverUrl: target, providerServerId: 'provider-fixture', indexerPrincipalId: 'principal-fixture', libraryIds: ['1', '2'], clientId: 'client-fixture', now: () => time,
    getProof: async () => proof(),
    fetch: async (url, options) => {
      calls.push({ url, options });
      const value = responses[new URL(url).pathname];
      if (value instanceof Error) throw value;
      if (typeof value === 'function') return value();
      return new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });
    }, ...config,
  });
  return { verify, calls };
}
const working = fixture();
const result = await working.verify({ requestId: 'request-fixture' });
equal(result, { requestId: 'request-fixture', grant: { providerKind: 'plex', providerServerId: 'provider-fixture', principalId: 'principal-fixture', libraryIds: ['1', '2'] }, verifiedUntil: time + 300 });
equal(Object.isFrozen(result.grant.libraryIds), true);
equal(working.calls.length, 4);
equal(working.calls.map((c) => c.options.headers['X-Plex-Token']), ['fixture-account-secret', 'fixture-account-secret', undefined, 'fixture-server-secret']);
equal(working.calls.map((c) => new URL(c.url).origin), ['https://plex.tv', 'https://clients.plex.tv', target, target]);
for (const call of working.calls) {
  equal(call.options.redirect, 'error'); equal(call.options.signal instanceof AbortSignal, true);
  equal(call.options.headers['X-Plex-Client-Identifier'], 'client-fixture');
  equal(call.url.includes('secret'), false);
}
for (const hidden of ['secret', 'username', 'connections', 'Not exported', target]) equal(JSON.stringify(result).includes(hidden), false);

for (const bad of [null, { ...proof(), requestId: 'other-request' }, { ...proof(), expiresAt: time }, { ...proof(), expiresAt: time + 301 }, { ...proof(), accountToken: 'bad\nheader' }]) {
  const test = fixture({}, { getProof: async () => bad });
  await rejects(() => test.verify({ requestId: 'request-fixture' }), 'provider_proof_required'); equal(test.calls.length, 0);
}
await rejects(() => fixture({}, { getProof: async () => { throw new Error('fixture secret'); } }).verify({ requestId: 'request-fixture' }), 'provider_proof_required');
for (const user of [{ uuid: 'other-user' }, { uuid: 'managed-user', id: 7 }, {}, null]) {
  const test = fixture({ '/api/v2/user': user });
  await rejects(() => test.verify({ requestId: 'request-fixture' }), 'provider_access_denied'); equal(test.calls.length, 1);
}
equal((await fixture({ '/api/v2/user': { id: 17 } }, { indexerPrincipalId: '17' }).verify({ requestId: 'request-fixture' })).grant.principalId, '17');
equal((await fixture({ '/api/v2/user': { id: '17' } }, { indexerPrincipalId: '17' }).verify({ requestId: 'request-fixture' })).grant.principalId, '17');
for (const list of [[], resources().concat(resources()), [{ ...resources()[0], clientIdentifier: 'other-server' }], [{ ...resources()[0], provides: 'notserver' }], [{ ...resources()[0], accessToken: '' }], [{ ...resources()[0], connections: [{ uri: 'https://other.example.test' }] }], [{ ...resources()[0], connections: [{ uri: target + '/path' }] }]]) {
  const test = fixture({ '/api/v2/resources': list });
  await rejects(() => test.verify({ requestId: 'request-fixture' }), 'provider_access_denied'); equal(test.calls.length, 2);
}
const wrongIdentity = fixture({ '/identity': { MediaContainer: { machineIdentifier: 'wrong' } } });
await rejects(() => wrongIdentity.verify({ requestId: 'request-fixture' }), 'provider_access_denied');
equal(wrongIdentity.calls.length, 3);
for (const list of [[], [{ key: '1', type: 'movie' }], [{ key: '1', type: 'artist' }, { key: '2', type: 'show' }]]) {
  await rejects(() => fixture({ '/library/sections': { MediaContainer: { Directory: list } } }).verify({ requestId: 'request-fixture' }), 'provider_access_denied');
}
for (const status of [401, 403, 498]) await rejects(() => fixture({ '/api/v2/user': () => new Response('hidden', { status }) }).verify({ requestId: 'request-fixture' }), 'provider_auth_failed');
for (const response of [() => new Response('secret failure', { status: 500 }), () => new Response('{}', { headers: { 'content-type': 'text/html' } }), () => new Response('{bad', { headers: { 'content-type': 'application/json' } }), () => new Response('{}', { headers: { 'content-type': 'application/json', 'content-length': String(512 * 1024 + 1) } })]) {
  await rejects(() => fixture({ '/api/v2/user': response }).verify({ requestId: 'request-fixture' }), 'provider_unavailable');
}
const redirected = () => {
  const response = new Response('{}', { headers: { 'content-type': 'application/json' } });
  Object.defineProperty(response, 'redirected', { value: true });
  return response;
};
await rejects(() => fixture({ '/api/v2/user': redirected }).verify({ requestId: 'request-fixture' }), 'provider_unavailable');
await rejects(() => fixture({ '/api/v2/user': () => new Response('', { status: 302, headers: { location: 'https://other.example.test' } }) }).verify({ requestId: 'request-fixture' }), 'provider_unavailable');
const mutableProof = proof();
const snapshot = fixture({ '/api/v2/user': () => {
  mutableProof.accountToken = 'must-not-replace-original'; mutableProof.requestId = 'other-request';
  return new Response(JSON.stringify(account()), { headers: { 'content-type': 'application/json' } });
} }, { getProof: async () => mutableProof });
await snapshot.verify({ requestId: 'request-fixture' });
equal(snapshot.calls[1].options.headers['X-Plex-Token'], 'fixture-account-secret');
let cancelled = false;
const oversized = () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(300000)); controller.enqueue(new Uint8Array(300000)); }, cancel() { cancelled = true; } }), { headers: { 'content-type': 'application/json' } });
await rejects(() => fixture({ '/api/v2/user': oversized }).verify({ requestId: 'request-fixture' }), 'provider_unavailable'); equal(cancelled, true);
await rejects(() => fixture({ '/api/v2/user': new Error('fixture token must not escape') }).verify({ requestId: 'request-fixture' }), 'provider_unavailable');
const expired = fixture({ '/library/sections': () => { time += 301; return new Response(JSON.stringify(sections()), { headers: { 'content-type': 'application/json' } }); } });
await rejects(() => expired.verify({ requestId: 'request-fixture' }), 'provider_proof_required');
for (const config of [{ serverUrl: 'http://192.0.2.7:32400' }, { serverUrl: 'https://user:password@media.example.test' }, { serverUrl: target + '/path' }, { serverUrl: target + '?secret=bad' }, { libraryIds: [] }, { indexerPrincipalId: '' }]) {
  assert.throws(() => fixture({}, config), (e) => e.code === 'invalid_provider_configuration'); checks++;
}
const local = 'http://192.168.1.10:32400';
const localTest = fixture({ '/api/v2/resources': [{ ...resources()[0], connections: [{ uri: local }] }] }, { serverUrl: local, allowLanHttp: true });
equal((await localTest.verify({ requestId: 'request-fixture' })).grant.providerServerId, 'provider-fixture');
console.log(`server Plex access smoke: ${checks} checks passed (request-bound proof, indexer identity, resource/origin binding, sections, redaction and request bounds)`);
