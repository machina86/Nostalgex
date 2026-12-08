#!/usr/bin/env node
// Identity, HTTP limits and opt-in nginx routing. No provider or device access.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, readdir, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { request } from 'node:http';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { loadIdentity } from '../server/identity.mjs';
import { createStatusServer } from '../server/server.mjs';
import { openRokuDiscovery } from '../server/roku-discovery.mjs';
import { readDiscoveryStatus } from '../server/discovery-relay.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const temporary = await mkdtemp(join(tmpdir(), 'nx-server-mode-'));
let server;
let checks = 0;
const equal = (a, b) => { assert.deepEqual(a, b); checks++; };
const rejects = async (fn) => { await assert.rejects(fn); checks++; };
async function listen(directory, extra = {}) {
  server = await createStatusServer({ dataDirectory: directory, now: () => 1800000000123, ...extra });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
}
async function close() {
  if (!server) return;
  const closed = once(server, 'close');
  server.close(); server.closeAllConnections();
  await closed;
  server = undefined;
}
function ask(path = '/api/v1/status', method = 'GET', headers = {}, body = '') {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: server.address().port, path, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ code: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject); req.end(body);
  });
}

try {
  const data = join(temporary, 'data');
  const ids = await Promise.all(Array.from({ length: 12 }, () => loadIdentity(data)));
  equal(new Set(ids).size, 1); // Concurrent initializers never replace the winner.
  equal(await readdir(data), ['identity.json']);
  equal(await loadIdentity(data), ids[0]);
  const original = await readFile(join(data, 'identity.json'), 'utf8');
  for (const invalid of ['{broken', '{"schemaVersion":2,"serverId":"future"}', '{"schemaVersion":1,"serverId":17}', 'x'.repeat(5000)]) {
    await writeFile(join(data, 'identity.json'), invalid);
    await rejects(() => loadIdentity(data));
    equal(await readFile(join(data, 'identity.json'), 'utf8'), invalid);
  }
  await writeFile(join(data, 'identity.json'), original);
  await writeFile(join(temporary, 'not-a-directory'), 'x');
  await rejects(() => loadIdentity(join(temporary, 'not-a-directory')));
  for (const name of ['', 'x'.repeat(65), 'Name\nInjected', 42]) {
    await rejects(() => createStatusServer({ dataDirectory: data, name }));
  }
  await listen(data);
  const status = await ask();
  equal(status.code, 200);
  equal(JSON.parse(status.body), {
    service: 'nostalgex', apiVersion: 1,
    server: { id: ids[0], name: 'Nostalgex Server' }, serverTime: 1800000000,
    readiness: { state: 'setup_required', ready: false },
    pairing: { required: true, available: false }, capabilities: [],
  }); // Exact public allowlist; no credentials, media, paths or environment.
  equal(status.headers['cache-control'], 'no-store');
  equal(status.headers['x-content-type-options'], 'nosniff');
  equal(status.headers['access-control-allow-origin'], undefined);
  const head = await ask('/api/v1/status', 'HEAD');
  equal(head.code, 200); equal(head.body, '');
  equal(head.headers['content-length'], status.headers['content-length']);
  for (const [path, method, headers, body, code, reason] of [
    ['/api/v1/status', 'POST', {}, '', 405, 'method_not_allowed'],
    ['/api/v1/config', 'GET', {}, '', 404, 'not_found'],
    ['/api/v2/status', 'GET', {}, '', 404, 'not_found'],
    ['/api/v1/status?token=fixture', 'GET', {}, '', 400, 'query_not_allowed'],
    ['/' + 'x'.repeat(1024), 'GET', {}, '', 414, 'uri_too_long'],
    ['/api/v1/status', 'POST', { 'Content-Length': '4' }, 'data', 413, 'body_not_allowed'],
    ['/api/v1/status', 'GET', { 'Transfer-Encoding': 'chunked' }, 'data', 413, 'body_not_allowed'],
  ]) {
    const result = await ask(path, method, headers, body);
    equal(result.code, code); equal(JSON.parse(result.body).error.code, reason);
    equal(result.headers['cache-control'], 'no-store');
  }
  equal((await ask('/api/v1/status', 'POST')).headers.allow, 'GET, HEAD');
  equal((await ask('/api/v1/status', 'GET', { 'X-Large': 'x'.repeat(9000) })).code, 431);
  await close();
  await listen(data, { name: 'Renamed Server' });
  const restarted = JSON.parse((await ask()).body);
  equal(restarted.server, { id: ids[0], name: 'Renamed Server' });
  equal(await readFile(join(data, 'identity.json'), 'utf8'), original);
  await close();

  const origin = 'https://nostalgex.example.test:8443';
  const nonce = '1'.repeat(32);
  let ready = false;
  const discovery = await openRokuDiscovery({ origin, id: ids[0], name: 'Nostalgex Server', ready: () => ready, port: 0 });
  const client = createSocket('udp4');
  function probe(packet, address = '127.0.0.1') {
    return new Promise((resolve, reject) => {
      function finish(error, result) {
        clearTimeout(timer);
        client.off('message', onMessage);
        if (error) reject(error);
        else resolve(result);
      }
      const onMessage = bytes => finish(null, JSON.parse(bytes));
      const timer = setTimeout(() => finish(null, null), 250);
      client.once('message', onMessage);
      client.send(packet, discovery.port, address, error => { if (error) finish(error); });
    });
  }
  try {
    equal(await probe('NOSTALGEX-DISCOVER/1 bad-nonce'), null);
    const expected = { service: 'nostalgex', apiVersion: 1, nonce, origin, name: 'Nostalgex Server', id: ids[0], ready: false };
    equal(await probe('NOSTALGEX-DISCOVER/1 ' + nonce), expected);
    ready = true;
    client.setBroadcast(true);
    equal(await probe('NOSTALGEX-DISCOVER/1 ' + nonce, '127.255.255.255'), { ...expected, ready: true });
  } finally {
    client.close();
    await discovery.close();
  }

  const lanOrigin = 'http://192.168.1.20:8111';
  let tick = 0, reads = 0, advertise = true, available = false;
  const describe = readDiscoveryStatus(lanOrigin, { now: () => tick, async fetchStatus(url, options) {
    reads++;
    equal(url.href, lanOrigin + '/api/v1/status');
    equal(options.redirect, 'error');
    equal(options.headers, undefined);
    return Response.json({ service: 'nostalgex', apiVersion: 1, server: { id: ids[0], name: 'Nostalgex Server' },
      capabilities: advertise ? ['roku_http_pairing'] : [], pairing: { available }, extra: 'ignored' });
  } });
  const hint = { origin: lanOrigin, id: ids[0], name: 'Nostalgex Server', ready: false };
  equal(reads, 0);
  equal(await Promise.all([describe(), describe()]), [hint, hint]);
  equal(reads, 1);
  available = true;
  equal(await describe(), hint);
  equal(reads, 1);
  tick = 5001;
  equal(await describe(), { ...hint, ready: true });
  advertise = false;
  tick += 5000;
  equal(await describe(), undefined);
  for (const invalid of ['https://192.168.1.20', 'http://127.0.0.1', 'http://192.0.2.1', lanOrigin + '/api']) {
    assert.throws(() => readDiscoveryStatus(invalid)); checks++;
  }

  // A disabled/invalid opt-in must not create state or start a listener.
  for (const mode of ['', 'off', 'typo']) {
    const dir = join(temporary, 'disabled-' + mode);
    const run = spawnSync(process.execPath, ['server/index.mjs'], {
      cwd: root, env: { ...process.env, NOSTALGEX_SERVER_MODE: mode, NOSTALGEX_SERVER_DATA_DIR: dir }, encoding: 'utf8', timeout: 5000,
    });
    equal(run.status, 1);
    await rejects(() => readdir(dir));
  }

  // Run the real entrypoint with fixture paths and a stand-in nginx, as the
  // existing shared-settings smoke does. Test off -> on -> off in one tmpfs.
  const fixture = join(temporary, 'nginx');
  const output = join(temporary, 'runtime');
  await mkdir(fixture); await mkdir(output);
  await writeFile(join(fixture, 'nginx'), '#!/bin/sh\necho "--with-http_dav_module" >&2\n', { mode: 0o755 });
  let script = await readFile(join(root, 'docker/40-config.sh'), 'utf8');
  script = script.replaceAll('/tmp/nostalgex', output).replaceAll('/usr/share/nginx/html/config.json', join(temporary, 'no-config.json'));
  const entry = join(temporary, 'entry.sh'); await writeFile(entry, script);
  function configure(mode) {
    return spawnSync('sh', [entry], { env: { ...process.env, PATH: fixture + ':' + process.env.PATH,
      NOSTALGEX_SERVER_MODE: mode, NOSTALGEX_SHARED_SETTINGS: 'on', NOSTALGEX_TLS_PROXY_IP: '', NOSTALGEX_WEB_LOOPBACK: 'off' }, encoding: 'utf8' });
  }
  equal(configure('off').status, 0);
  await rejects(() => readFile(join(output, 'server.conf')));
  equal(configure('on').status, 0);
  const proxy = await readFile(join(output, 'server.conf'), 'utf8') + await readFile(join(output, 'server-proxy.inc'), 'utf8');
  equal(proxy.includes('location ^~ /api/'), true);
  equal(proxy.includes('location ^~ /admin/'), true);
  equal(proxy.includes('location ^~ /api/v1/admin/provider/setup/'), true);
  equal(proxy.includes('proxy_read_timeout 35s'), true);
  equal(proxy.includes('http://nostalgex-server:8090'), true);
  equal(proxy.includes('server_unavailable'), true);
  for (const directive of [
    'access_log off;',
    'error_log /dev/null;',
    'proxy_set_header Host $http_host;',
    'proxy_set_header X-Forwarded-For $nostalgex_client_address;',
    'proxy_set_header X-Forwarded-Proto $nostalgex_client_scheme;',
    'proxy_set_header Forwarded "";',
    'proxy_set_header X-Forwarded-Host "";',
    'proxy_set_header X-Forwarded-Port "";',
    'proxy_set_header X-Forwarded-Server "";',
    'proxy_set_header X-Real-IP "";',
  ]) equal(proxy.includes(directive), true);
  const forwarding = await readFile(join(output + '-http', 'forwarding.conf'), 'utf8');
  equal(forwarding.includes('default $remote_addr;'), true);
  equal(forwarding.includes('default $scheme;'), true);
  equal((await readFile(join(output, 'settings.conf'), 'utf8')).includes('dav_methods PUT'), true);
  equal(configure('off').status, 0);
  await rejects(() => readFile(join(output, 'server.conf')));
  equal(configure('bad').status, 1);
  execFileSync('sh', ['-n', join(root, 'docker/40-config.sh')]);
  console.log(`server-mode smoke: ${checks} checks passed (identity, restart, limits, no media API, opt-in routing)`);
} finally {
  await close();
  await rm(temporary, { recursive: true, force: true });
}
