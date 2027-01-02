#!/usr/bin/env node
// Actual optional runtime, local credentials and ephemeral HTTP; no providers.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, readdir, rm, rename, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createServerRuntime, readRuntimeConfiguration } from '../server/runtime.mjs';
import { bootstrapAdministrator, openCredentialStore } from '../server/credentials.mjs';

const temporary = await mkdtemp(join(tmpdir(), 'nx-runtime-'));
const root = fileURLToPath(new URL('../', import.meta.url));
let checks = 0, runtime, store;
const equal = (a, b) => { assert.deepEqual(a, b); checks++; };
const rejects = async (fn) => { await assert.rejects(fn); checks++; };
const env = { NOSTALGEX_SERVER_MODE: 'on', NOSTALGEX_ADMIN_MODE: 'on',
  NOSTALGEX_SERVER_DATA_DIR: join(temporary, 'data'), NOSTALGEX_ALLOW_LAN_HTTP: 'on',
  NOSTALGEX_SERVER_ORIGINS: '["http://nostalgex.example.test:8080"]' };
async function listen(configuration = env) {
  runtime = await createServerRuntime({ env: configuration });
  runtime.server.listen(0, '127.0.0.1'); await once(runtime.server, 'listening');
}
async function close() { if (runtime) { await runtime.close(); runtime = undefined; } }
function ask({ method = 'GET', path = '/api/v1/admin/session', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: runtime.server.address().port, method, path, agent: false,
      headers: { Host: 'nostalgex.example.test:8080', Origin: 'http://nostalgex.example.test:8080', ...headers } }, (res) => {
      let text = ''; res.setEncoding('utf8'); res.on('data', (part) => text += part);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(text) }));
    });
    req.on('error', reject); req.end(body);
  });
}
try {
  equal(readRuntimeConfiguration({ NOSTALGEX_SERVER_MODE: 'on' }).ingress, null);
  for (const extra of [
    { NOSTALGEX_SERVER_MODE: 'off' }, { NOSTALGEX_ADMIN_MODE: 'yes' },
    { NOSTALGEX_SERVER_ORIGINS: undefined }, { NOSTALGEX_SERVER_ORIGINS: 'broken' },
    { NOSTALGEX_SERVER_ORIGINS: '[]' }, { NOSTALGEX_SERVER_ORIGINS: '["http://name/path"]' },
    { NOSTALGEX_ALLOW_LAN_HTTP: 'true' }, { NOSTALGEX_ALLOW_LAN_HTTP: 'off' },
    { NOSTALGEX_TRUSTED_PROXY_ADDRESSES: '["172.20.0.0/16"]' },
    { NOSTALGEX_TRUSTED_PROXY_ADDRESSES: '["proxy.example.test"]' },
    { NOSTALGEX_SERVER_ORIGINS: '["https://nostalgex.example.test"]' },
    { NOSTALGEX_SERVER_NAME: 'bad\nname' },
  ]) {
    await rejects(() => createServerRuntime({ env: { ...env, ...extra } }));
    await rejects(() => readdir(env.NOSTALGEX_SERVER_DATA_DIR)); // No side effects on invalid settings.
  }
  await rejects(() => createServerRuntime({ env }));
  await rejects(() => readdir(env.NOSTALGEX_SERVER_DATA_DIR)); // No remote bootstrap.
  equal(!!readRuntimeConfiguration({ ...env, NOSTALGEX_SERVER_ORIGINS: '["https://nostalgex.example.test"]', NOSTALGEX_TRUSTED_PROXY_ADDRESSES: '["127.0.0.1"]' }).ingress, true);
  const origin = 'https://nostalgex.example.test';
  const otherOrigin = 'https://other.example.test:8443';
  const discovery = { ...env, NOSTALGEX_SERVER_ORIGINS: JSON.stringify([origin]),
    NOSTALGEX_TRUSTED_PROXY_ADDRESSES: '["127.0.0.1"]', NOSTALGEX_PROVIDER_MODE: 'on',
    NOSTALGEX_PROVIDER_KEY_FILE: join(temporary, 'fixture.key'), NOSTALGEX_ROKU_PAIRING: 'on', NOSTALGEX_ROKU_DISCOVERY: 'on' };
  equal(readRuntimeConfiguration(discovery).rokuDiscoveryOrigin, origin);
  // Compose sends every client through one socket. A burst of paginated
  // guide reads must not prevent a phone from approving a TV.
  const lan = 'http://192.168.40.2:8080';
  const shared = readRuntimeConfiguration({ ...env, NOSTALGEX_PROXY_SOCKET: 'on',
    NOSTALGEX_SERVER_ORIGINS: JSON.stringify([lan]), NOSTALGEX_ROKU_HTTP_ORIGIN: lan,
    NOSTALGEX_PROVIDER_MODE: 'on', NOSTALGEX_PROVIDER_KEY_FILE: discovery.NOSTALGEX_PROVIDER_KEY_FILE });
  function attempt(policy, path, client = '192.168.40.3') {
    return policy.authorize({ method: 'POST', url: '/api/v1/' + path, socket: {},
      rawHeaders: ['Host', new URL(lan).host, 'Origin', lan, 'X-Forwarded-Proto', 'http', 'X-Forwarded-For', client] });
  }
  function limited(policy, path) {
    assert.throws(() => attempt(policy, path, '192.168.40.4'), { status: 429, code: 'too_many_attempts' });
    checks++;
  }
  // Two browsers opening 20 pages apiece behind the same Compose proxy.
  for (let page = 0; page < 20; page++) {
    attempt(shared.ingress, 'browser/guide', '192.168.40.3');
    attempt(shared.ingress, 'browser/guide', '192.168.40.4');
  }
  for (let i = 40; i < 120; i++) attempt(shared.ingress, 'browser/guide');
  limited(shared.ingress, 'admin/guide');
  limited(shared.ingress, 'guide');
  equal(attempt(shared.ingress, 'admin/roku/invite').origin, lan);
  for (let i = 1; i < 30; i++) attempt(shared.ingress, 'admin/session');
  limited(shared.ingress, 'admin/pairing/approve');
  limited(shared.ingress, 'browser/guide-session');
  for (let i = 0; i < 30; i++) attempt(shared.rokuHttpIngress, 'roku/http-challenge');
  limited(shared.rokuHttpIngress, 'roku/http-challenge');
  for (let i = 0; i < 30; i++) attempt(shared.rokuHttpIngress, 'roku/http-exchange');
  limited(shared.rokuHttpIngress, 'roku/http-exchange');
  const severalOrigins = { ...discovery, NOSTALGEX_SERVER_ORIGINS: JSON.stringify([origin, otherOrigin]) };
  await rejects(async () => readRuntimeConfiguration(severalOrigins));
  equal(readRuntimeConfiguration({ ...severalOrigins, NOSTALGEX_ROKU_DISCOVERY_ORIGIN: otherOrigin }).rokuDiscoveryOrigin, otherOrigin);
  await rejects(async () => readRuntimeConfiguration({ ...discovery, NOSTALGEX_ROKU_DISCOVERY_ORIGIN: otherOrigin }));
  await rejects(async () => readRuntimeConfiguration({ ...discovery, NOSTALGEX_ROKU_PAIRING: 'off' }));
  const tokenFile = join(temporary, 'admin.key');
  await bootstrapAdministrator({ dataDirectory: env.NOSTALGEX_SERVER_DATA_DIR, tokenFile });
  const secret = (await readFile(tokenFile, 'utf8')).trim();
  const diskPath = join(env.NOSTALGEX_SERVER_DATA_DIR, 'credentials.json');
  const disk = await readFile(diskPath, 'utf8');

  // Status-only opt-in does not open credentials, even when another local
  // process holds the store; the pre-existing status contract stays intact.
  store = await openCredentialStore({ dataDirectory: env.NOSTALGEX_SERVER_DATA_DIR });
  await listen({ ...env, NOSTALGEX_ADMIN_MODE: 'off' });
  equal((await ask()).status, 404);
  const before = await ask({ path: '/api/v1/status' });
  equal(before.status, 200); equal(before.body.pairing, { required: true, available: false });
  await close(); await store.close(); store = undefined;
  await listen();
  await rejects(() => openCredentialStore({ dataDirectory: env.NOSTALGEX_SERVER_DATA_DIR }));
  equal((await ask()).status, 401);
  const login = await ask({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ administratorSecret: secret }) });
  equal(login.status, 201); equal(login.body.role, 'admin'); equal(login.headers['cache-control'], 'no-store');
  const cookie = login.headers['set-cookie'][0].split(';')[0];
  equal((await ask({ headers: { Cookie: cookie } })).status, 200);
  equal((await ask({ headers: { Cookie: cookie, Origin: 'http://evil.example.test' } })).status, 403);
  equal((await ask({ headers: { Cookie: cookie, Host: 'evil.example.test' } })).status, 403);
  equal((await ask({ headers: { Cookie: cookie, 'X-Forwarded-For': '127.0.0.1' } })).status, 400);
  equal((await ask({ method: 'DELETE', headers: { Cookie: cookie } })).status, 403);
  equal((await ask({ method: 'DELETE', headers: { Cookie: cookie, 'X-Nostalgex-CSRF': login.body.csrfToken } })).status, 200);
  equal((await ask({ headers: { Cookie: cookie } })).status, 401);
  equal(await readFile(diskPath, 'utf8'), disk); // Session activity never writes persistent credentials.
  const status = await ask({ path: '/api/v1/status' });
  equal(status.body.server, before.body.server); equal(status.body.capabilities, []);
  equal(status.body.readiness, { state: 'setup_required', ready: false });
  for (const path of ['/api/v1/config', '/api/v1/guide', '/api/v1/pairing/requests', '/api/v1/admin/provider']) {
    equal((await ask({ path })).status, 404);
  }

  // Shutdown invalidates sessions before an accepted login body finishes,
  // then drains the request before releasing the actual credential-store lease.
  let upload;
  const arrived = once(runtime.server, 'request');
  const reply = new Promise((resolve, reject) => {
    upload = request({ host: '127.0.0.1', port: runtime.server.address().port, path: '/api/v1/admin/session', method: 'POST', agent: false,
      headers: { Host: 'nostalgex.example.test:8080', Origin: 'http://nostalgex.example.test:8080', 'Content-Type': 'application/json' } }, (res) => {
      res.resume(); res.on('end', () => resolve(res.statusCode));
    });
    upload.on('error', reject); upload.write('{"administratorSecret":');
  });
  await arrived;
  const shuttingDown = runtime.close(); equal(runtime.close(), shuttingDown);
  upload.end(JSON.stringify(secret) + '}'); equal(await reply, 503);
  await shuttingDown; runtime = undefined;
  store = await openCredentialStore({ dataDirectory: env.NOSTALGEX_SERVER_DATA_DIR });
  equal(store.authenticate(secret).role, 'admin'); await store.close(); store = undefined;

  await listen();
  equal((await ask({ headers: { Cookie: cookie } })).status, 401);
  await close();

  // A client that never finishes its accepted body cannot hold shutdown/store
  // ownership indefinitely. Exercise the actual five-second drain deadline.
  await listen();
  let stalled;
  const stalledArrival = once(runtime.server, 'request');
  const stalledReply = new Promise((resolve) => {
    stalled = request({ host: '127.0.0.1', port: runtime.server.address().port, path: '/api/v1/admin/session', method: 'POST', agent: false,
      headers: { Host: 'nostalgex.example.test:8080', Origin: 'http://nostalgex.example.test:8080', 'Content-Type': 'application/json' } }, (res) => {
      res.resume(); res.on('end', () => resolve(res.statusCode));
    });
    stalled.on('error', () => resolve('closed')); stalled.write('{');
  });
  await stalledArrival;
  let deadline;
  try {
    await Promise.race([runtime.close(), new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error('Shutdown drain exceeded deadline')), 7500); })]);
  } finally { clearTimeout(deadline); }
  equal(['closed', 408, 503].includes(await stalledReply), true); stalled.destroy(); runtime = undefined;
  store = await openCredentialStore({ dataDirectory: env.NOSTALGEX_SERVER_DATA_DIR });
  equal(store.authenticate(secret).role, 'admin'); await store.close(); store = undefined;
  runtime = await createServerRuntime({ env }); // Can close before listen, releasing its store too.
  await close();
  store = await openCredentialStore({ dataDirectory: env.NOSTALGEX_SERVER_DATA_DIR }); await store.close(); store = undefined; checks++;

  // Invalid state fails startup without reset. Failed startup releases leases.
  await writeFile(diskPath, '{broken'); await rejects(() => createServerRuntime({ env }));
  equal(await readFile(diskPath, 'utf8'), '{broken');
  await writeFile(diskPath, disk);
  const identityPath = join(env.NOSTALGEX_SERVER_DATA_DIR, 'identity.json');
  const identity = await readFile(identityPath, 'utf8');
  await rename(identityPath, identityPath + '.saved');
  await rejects(() => createServerRuntime({ env })); await rejects(() => readFile(identityPath));
  await rename(identityPath + '.saved', identityPath);
  await rename(diskPath, diskPath + '.saved'); await symlink(diskPath + '.saved', diskPath);
  await rejects(() => createServerRuntime({ env })); await rm(diskPath); await rename(diskPath + '.saved', diskPath);
  runtime = await createServerRuntime({ env }); await close();
  equal(await readFile(identityPath, 'utf8'), identity);

  // Actual entrypoint rejects malformed ingress before creating local state,
  // and emits only a fixed operational error, never the supplied configuration.
  const badPath = join(temporary, 'invalid-entrypoint');
  const run = spawnSync(process.execPath, ['server/index.mjs'], { cwd: root, encoding: 'utf8', timeout: 5000,
    env: { ...process.env, ...env, NOSTALGEX_SERVER_DATA_DIR: badPath, NOSTALGEX_SERVER_ORIGINS: 'private-fixture-invalid' } });
  equal(run.status, 1); equal(run.stderr.includes('private-fixture-invalid'), false);
  await rejects(() => readdir(badPath));
  const fresh = spawnSync(process.execPath, ['server/index.mjs'], { cwd: root, encoding: 'utf8', timeout: 5000,
    env: { ...process.env, ...env, NOSTALGEX_SERVER_DATA_DIR: badPath } });
  equal(fresh.status, 1);
  equal(fresh.stderr.includes('Administrator files are missing or invalid. Check the Compose setup service'), true);
  equal(fresh.stderr.includes(badPath), false);
  await rejects(() => readdir(badPath));
  console.log(`server-runtime smoke: ${checks} checks passed (opt-in, real login/status/store lifecycle, shutdown; no providers)`);
} finally {
  await close(); await store?.close(); await rm(temporary, { recursive: true, force: true });
}
