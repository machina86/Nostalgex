#!/usr/bin/env node
// Run only against local test images, with disposable resources. Never publish.
// docker build -t nostalgex:ci .
// docker build -f docker/server.Dockerfile -t nostalgex-server:ci .
// node scripts/server-mode-docker-smoke.mjs
import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

const webImage = process.env.NOSTALGEX_TEST_WEB_IMAGE || 'nostalgex:ci';
const serverImage = process.env.NOSTALGEX_TEST_SERVER_IMAGE || 'nostalgex-server:ci';
const prefix = 'nx-status-test-' + randomUUID();
const network = prefix + '-network';
const volume = prefix + '-data';
const socketVolume = prefix + '-proxy';
const keyVolume = prefix + '-provider-key';
const setupVolumes = ['data', 'admin', 'provider'].map((name) => prefix + '-setup-' + name);
const emptySetupData = prefix + '-empty-setup-data';
const resetVolumes = [setupVolumes[0], prefix + '-reset-admin', prefix + '-reset-provider'];
const setupMounts = ['/data', '/run/nostalgex-admin', '/run/nostalgex-provider'];
const containers = [];
let createdNetwork = false, createdVolume = false, createdKeyVolume = false, checks = 0;
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const equal = (a, b) => { assert.deepEqual(a, b); checks++; };
function run(name, args) {
  docker('run', '-d', '--name', name, '--network', network, '--read-only', '--security-opt', 'no-new-privileges:true', ...args);
  containers.push(name);
}
function backend(name) {
  run(name, ['--network-alias', 'nostalgex-server', '--cap-drop', 'ALL', '-e', 'NOSTALGEX_SERVER_MODE=on', '-v', volume + ':/data', serverImage]);
}
function web(name, enabled) {
  run(name, ['--tmpfs', '/tmp', '-p', '127.0.0.1::8080', '-e', 'NOSTALGEX_SERVER_MODE=' + (enabled ? 'on' : 'off'), webImage]);
  const port = JSON.parse(docker('inspect', '--format', '{{json .NetworkSettings.Ports}}', name))['8080/tcp'][0].HostPort;
  return 'http://127.0.0.1:' + port;
}
async function waitFor(url, code) {
  for (let i = 0; i < 60; i++) {
    try { const response = await fetch(url, { signal: AbortSignal.timeout(2000) }); if (response.status === code) return response; } catch { /* booting */ }
    await delay(500);
  }
  throw new Error('Timed out waiting for test endpoint status ' + code);
}
try {
  docker('network', 'create', network); createdNetwork = true;
  docker('volume', 'create', volume); createdVolume = true;
  const service = prefix + '-server'; backend(service);
  const nginx = prefix + '-web'; const base = web(nginx, true);
  const legacy = prefix + '-legacy'; const standalone = web(legacy, false);
  await waitFor(base + '/healthz', 200); await waitFor(standalone + '/healthz', 200);
  equal(docker('exec', service, 'id', '-u'), '1000');
  equal(docker('exec', nginx, 'id', '-u'), '101');
  const first = await (await waitFor(base + '/api/v1/status', 200)).json();
  equal(first.service, 'nostalgex'); equal(first.apiVersion, 1);
  equal(first.readiness, { state: 'setup_required', ready: false });
  equal(first.pairing, { required: true, available: false });
  equal(first.capabilities, []);
  equal((await fetch(standalone + '/api/v1/status')).status, 404);
  equal((await fetch(base + '/admin/')).status, 404);
  equal((await fetch(base + '/api/v1/config')).status, 404);
  equal((await fetch(base + '/api/v1/status', { method: 'POST' })).status, 405);
  const missing = await fetch(base + '/nostalgex-settings.json');
  equal(missing.status, 404); equal(missing.headers.get('x-nostalgex-settings'), 'on');

  // A recreated backend reads the same identity volume. nginx re-resolves it.
  docker('rm', '-f', service); backend(service);
  const second = await (await waitFor(base + '/api/v1/status', 200)).json();
  equal(second.server.id, first.server.id);
  equal(second.readiness.ready, false);
  docker('stop', service);
  const unavailable = await waitFor(base + '/api/v1/status', 503);
  equal(await unavailable.json(), { error: { code: 'server_unavailable' } });
  equal(unavailable.headers.get('cache-control'), 'no-store');
  equal((await fetch(base + '/healthz')).status, 200); // Web liveness is independent.
  equal((await fetch(base + '/plex-tuner.html')).status, 200);
  for (const name of [nginx, legacy]) {
    equal(docker('exec', name, 'sh', '-c', 'test ! -e /usr/share/nginx/html/__private && test ! -e /usr/share/nginx/html/AGENTS.md && test ! -e /usr/share/nginx/html/server && echo clean'), 'clean');
  }
  // Replace only this disposable backend with an ingress fixture. Exercise the
  // actual nginx header boundary without adding an endpoint to production.
  docker('rm', '-f', service);
  const proxyAddress = JSON.parse(docker('inspect', '--format', '{{json .NetworkSettings.Networks}}', nginx))[network].IPAddress;
  const fixtureScript = `
    import { createServer } from 'node:http';
    import { createIngressPolicy } from './server/ingress.mjs';
    const policy = createIngressPolicy({ origins: ['http://nostalgex.example.test:8080'], allowLanHttp: true, trustedProxyAddresses: [${JSON.stringify(proxyAddress)}] });
    createServer((req, res) => {
      try {
        const context = policy.authorize(req, { browser: true });
        if (req.url === '/api/v1/roku/http-exchange') {
          setTimeout(() => res.end(JSON.stringify({ completed: true })), 5200);
          return;
        }
        if (req.url === '/api/v1/admin/provider/error-fixture') {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'provider_unavailable' } })); return;
        }
        res.end(JSON.stringify({ encrypted: context.encrypted }));
      } catch (error) {
        res.writeHead(error.status || 500); res.end(JSON.stringify({ error: { code: error.code || 'internal_error' } }));
      }
    }).listen(8090, '0.0.0.0');
  `;
  run(service, ['--network-alias', 'nostalgex-server', '--cap-drop', 'ALL', serverImage, 'node', '--input-type=module', '-e', fixtureScript]);
  const fixtureHeaders = { Host: 'nostalgex.example.test:8080', Origin: 'http://nostalgex.example.test:8080' };
  // node:http preserves an explicit Host. fetch may replace this forbidden field.
  function probe(headers, path = '/api/v1/admin/test', method = 'GET', body, origin = base) {
    return new Promise((resolve, reject) => {
      const req = request(origin + path, { headers, method, agent: false }, (res) => {
        let text = ''; res.setEncoding('utf8'); res.on('data', (part) => text += part);
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: /^(text\/|application\/javascript)/.test(res.headers['content-type'] || '') ? text : JSON.parse(text) }));
      });
      req.on('error', reject); req.setTimeout(8000, () => req.destroy(new Error('Fixture request timed out'))); req.end(body);
    });
  }
  // nginx can cache the removed container's address for up to ten seconds.
  for (let i = 0; i < 40; i++) {
    const response = await probe(fixtureHeaders);
    if (response.status === 200) break;
    if (response.status !== 503) throw new Error('Ingress fixture rejected request: ' + response.status + ' ' + response.body.error?.code);
    if (i === 39) throw new Error('Ingress fixture did not become available');
    await delay(500);
  }
  const providerError = await probe(fixtureHeaders, '/api/v1/admin/provider/error-fixture');
  equal(providerError.status, 502); equal(providerError.body.error.code, 'provider_unavailable');
  const slowExchange = await probe(fixtureHeaders, '/api/v1/roku/http-exchange', 'POST', '{}');
  equal(slowExchange.status, 200);
  equal(slowExchange.body, { completed: true });
  const spoofed = await probe({
    ...fixtureHeaders, 'X-Forwarded-For': '192.0.2.1', 'X-Forwarded-Proto': 'https',
    Forwarded: 'for=192.0.2.1;proto=https', 'X-Forwarded-Host': 'evil.example.test',
    'X-Forwarded-Port': '443', 'X-Forwarded-Server': 'evil.example.test', 'X-Real-IP': '192.0.2.1',
  });
  equal(spoofed.status, 200); equal(spoofed.body, { encrypted: false });
  const hostileOrigin = await probe({ ...fixtureHeaders, Origin: 'http://evil.example.test' });
  equal(hostileOrigin.status, 403); equal(hostileOrigin.body, { error: { code: 'origin_denied' } });
  const hostileHost = await probe({ ...fixtureHeaders, Host: 'evil.example.test' });
  equal(hostileHost.status, 403); equal(hostileHost.body, { error: { code: 'host_denied' } });
  const unsupported = await probe({ ...fixtureHeaders, 'X-Forwarded-Unknown': 'untrusted' });
  equal(unsupported.status, 400); equal(unsupported.body, { error: { code: 'invalid_forwarding' } });

  // Provision only this disposable data volume, outside a running store. The
  // generated fixture secret travels over a private child-process pipe, never
  // arguments, environment, handoffs or test logs. Production CLI never prints it.
  docker('rm', '-f', service);
  const adminSecret = docker('run', '--rm', '--network', 'none', '--read-only', '--cap-drop', 'ALL',
    '--tmpfs', '/bootstrap:uid=1000,gid=1000,mode=0700', '-v', volume + ':/data', serverImage,
    'node', '--input-type=module', '-e', `
      import { bootstrapAdministrator } from './server/credentials.mjs';
      import { readFile } from 'node:fs/promises';
      await bootstrapAdministrator({ dataDirectory: '/data', tokenFile: '/bootstrap/administrator.key' });
      process.stdout.write(await readFile('/bootstrap/administrator.key', 'utf8'));
    `);
  function adminBackend(provider = false) {
    run(service, ['--network-alias', 'nostalgex-server', '--cap-drop', 'ALL',
      '-e', 'NOSTALGEX_SERVER_MODE=on', '-e', 'NOSTALGEX_ADMIN_MODE=on', '-e', 'NOSTALGEX_ALLOW_LAN_HTTP=on',
      '-e', 'NOSTALGEX_SERVER_ORIGINS=["http://nostalgex.example.test:8080"]',
      '-e', 'NOSTALGEX_TRUSTED_PROXY_ADDRESSES=' + JSON.stringify([proxyAddress]),
      ...(provider ? ['-e', 'NOSTALGEX_PROVIDER_MODE=on', '-e', 'NOSTALGEX_PROVIDER_KEY_FILE=/run/nostalgex-provider/provider.key',
        '-v', keyVolume + ':/run/nostalgex-provider:ro'] : []),
      '-v', volume + ':/data', serverImage]);
  }
  async function waitForAdmin() {
    for (let i = 0; i < 40; i++) {
      const result = await probe(fixtureHeaders, '/api/v1/admin/session');
      if (result.status === 401) return;
      if (result.status !== 503) throw new Error('Unexpected admin readiness status ' + result.status);
      await delay(500);
    }
    throw new Error('Administrator runtime did not become available');
  }
  adminBackend(); await waitForAdmin();
  const adminPage = await probe(fixtureHeaders, '/admin/');
  equal(adminPage.status, 200); equal(adminPage.headers['cache-control'], 'no-store');
  equal(adminPage.headers['content-security-policy'].includes("form-action 'none'"), true);
  equal(adminPage.body.includes('type="password"'), true);
  equal((await probe(fixtureHeaders, '/admin/app.mjs')).status, 200);
  equal((await probe(fixtureHeaders, '/admin/style.css')).status, 200);
  equal((await probe({ ...fixtureHeaders, Host: 'evil.example.test' }, '/admin/')).status, 403);
  const loginHeaders = { ...fixtureHeaders, 'Content-Type': 'application/json' };
  const login = await probe(loginHeaders, '/api/v1/admin/session', 'POST', JSON.stringify({ administratorSecret: adminSecret }));
  equal(login.status, 201); equal(login.body.role, 'admin'); equal(JSON.stringify(login.body).includes(adminSecret), false);
  const sessionReply = { cookie: login.headers['set-cookie'][0].split(';')[0], body: login.body };
  const browser = { ...fixtureHeaders, Cookie: sessionReply.cookie };
  equal((await probe(browser, '/api/v1/admin/session')).status, 200);
  equal((await probe(browser, '/api/v1/admin/session/restore', 'POST')).status, 200);
  equal((await probe(browser, '/api/v1/admin/session', 'DELETE')).status, 403);
  equal((await probe({ ...browser, 'X-Nostalgex-CSRF': sessionReply.body.csrfToken }, '/api/v1/admin/session', 'DELETE')).status, 200);
  equal((await probe(browser, '/api/v1/admin/session')).status, 401);
  equal((await probe(fixtureHeaders, '/api/v1/admin/session?fixture=must-not-log')).status, 400);
  const currentStatus = await probe({}, '/api/v1/status');
  equal(currentStatus.body.server.id, first.server.id); equal(currentStatus.body.pairing.available, false);
  equal(docker('exec', service, 'cat', '/data/credentials.json').includes(adminSecret), false);
  equal(docker('logs', nginx).includes('must-not-log'), false);
  equal(docker('logs', service).includes(adminSecret), false);
  docker('stop', '-t', '8', service);
  equal(docker('inspect', '--format', '{{.State.ExitCode}}', service), '0');
  docker('rm', service); adminBackend(); await waitForAdmin();
  equal((await probe(browser, '/api/v1/admin/session')).status, 401);
  equal((await probe(loginHeaders, '/api/v1/admin/session', 'POST', JSON.stringify({ administratorSecret: adminSecret }))).status, 201);

  // Provision a separate disposable key volume as UID1000. Docker copies the
  // image's owned /data directory attributes when first populating this volume.
  docker('stop', '-t', '8', service); docker('rm', service);
  docker('volume', 'create', keyVolume); createdKeyVolume = true;
  docker('run', '--rm', '--network', 'none', '-v', keyVolume + ':/data', serverImage, 'node', '-e', '');
  const provision = docker('run', '--rm', '--network', 'none', '--read-only', '--cap-drop', 'ALL',
    '-v', volume + ':/data', '-v', keyVolume + ':/key-output', serverImage,
    'node', 'server/provider-admin.mjs', 'init', '--data-dir', '/data', '--key-file', '/key-output/provider.key');
  equal(provision, 'Provider vault initialized. Keep its key separate and private.');
  adminBackend(true); await waitForAdmin();
  const providerLogin = await probe(loginHeaders, '/api/v1/admin/session', 'POST', JSON.stringify({ administratorSecret: adminSecret }));
  equal(providerLogin.status, 201);
  const providerHeaders = { ...fixtureHeaders, Cookie: providerLogin.headers['set-cookie'][0].split(';')[0], 'X-Nostalgex-CSRF': providerLogin.body.csrfToken };
  equal((await probe(providerHeaders, '/api/v1/admin/provider/status', 'POST')).status, 200);
  const providerStatus = await probe(providerHeaders, '/api/v1/admin/provider/status');
  equal(providerStatus.status, 200); equal(providerStatus.body, { state: 'not_configured', verificationRequired: true, retryIn: null });
  equal((await probe({ ...fixtureHeaders, Cookie: providerHeaders.Cookie }, '/api/v1/admin/provider/status')).status, 403);
  equal((await probe(providerHeaders, '/api/v1/admin/provider/revalidate', 'POST')).status, 409);
  const { version: catalogVersion } = JSON.parse(readFileSync(new URL('../channels.json', import.meta.url), 'utf8'));
  const draft = { schemaVersion: 1, providerKind: 'plex', sources: [{ providerServerId: 'fixture', libraryIds: ['1'] }],
    lineup: { catalogVersion, channels: [], enabledBundleIds: [], enabledFranchiseIds: [], disabledFranchiseIds: [],
      collections: [], schedule: { timezone: 'UTC', episodeOrder: 'classic', watershed: false } } };
  const postLineup = (operation, body) => probe({ ...providerHeaders, 'Content-Type': 'application/json' },
    '/api/v1/admin/lineup/' + operation, 'POST', JSON.stringify(body));
  const validation = await postLineup('validate', draft);
  equal(validation.status, 200);
  equal(validation.body, { state: 'validated', catalogVersion, sources: 1, libraries: 1, channels: 0 });
  const staged = await postLineup('stage', { expectedRevision: null, draft });
  equal(staged.status, 201);
  const handle = { draftId: staged.body.draftId };
  equal((await postLineup('resume', handle)).body, staged.body);
  equal((await postLineup('cancel', handle)).body, { state: 'cancelled' });
  equal((await postLineup('resume', handle)).status, 410);
  equal((await probe(providerHeaders, '/api/v1/admin/lineup/consent/resume', 'POST')).body, { state: 'idle' });
  equal((await probe(providerHeaders, '/api/v1/admin/lineup/current', 'POST')).body,
    { state: 'not_configured', configRevision: null, scopeEpoch: null, verificationRequired: true });
  equal((await probe(providerHeaders, '/api/v1/admin/lineup/revalidate', 'POST')).status, 409);
  equal((await probe(providerHeaders, '/api/v1/admin/lineup/index-status', 'POST')).body, { state: 'verification_required' });
  equal((await probe(providerHeaders, '/api/v1/admin/lineup/schedule-status', 'POST')).body, { state: 'index_required' });
  // Reject unauthenticated or malformed setup before any native Plex call.
  const setupPath = '/api/v1/admin/provider/setup/start';
  equal((await probe(fixtureHeaders, setupPath, 'POST')).status, 401);
  equal((await probe({ ...fixtureHeaders, Cookie: providerHeaders.Cookie }, setupPath, 'POST')).status, 403);
  equal((await probe(providerHeaders, setupPath, 'GET')).status, 405);
  equal((await probe({ ...providerHeaders, 'Content-Type': 'application/json' }, setupPath, 'POST', '{}')).status, 413);
  equal((await probe({ ...providerHeaders, 'Content-Type': 'application/json' }, '/api/v1/admin/provider/setup/poll', 'POST',
    JSON.stringify({ requestId: '00000000-0000-4000-8000-000000000000', padding: 'x'.repeat(2048) }))).status, 400); // Above old 1KiB cap reaches typed parser.
  equal((await fetch(base + setupPath, { method: 'POST', body: 'x'.repeat(16385) })).status, 413);
  equal(docker('exec', service, 'stat', '-c', '%u:%a', '/run/nostalgex-provider/provider.key'), '1000:600');
  equal(docker('exec', service, 'node', '-e', `try { require('fs').writeFileSync('/run/nostalgex-provider/provider.key', 'must-not-write'); process.exit(1); } catch (error) { if(error.code !== 'EROFS') process.exit(1); process.stdout.write('readonly'); }`), 'readonly');
  equal(docker('exec', nginx, 'sh', '-c', 'test ! -e /run/nostalgex-provider/provider.key && echo private'), 'private');
  const mounts = JSON.parse(docker('inspect', '--format', '{{json .Mounts}}', service));
  equal(mounts.find((mount) => mount.Name === keyVolume).RW, false);
  equal(JSON.parse(docker('inspect', '--format', '{{json .Mounts}}', nginx)).some((mount) => mount.Name === keyVolume), false);
  equal((await probe({}, '/api/v1/status')).body.pairing.available, false);
  docker('stop', '-t', '8', service); equal(docker('inspect', '--format', '{{.State.ExitCode}}', service), '0');

  // Compose is parsed only, never deployed. Fixture addresses are not local
  // network facts; production operators must choose their own unused subnet/IP.
  const compose = JSON.parse(execFileSync('docker', ['compose', '-f', 'docker/compose.yaml', '-f', 'docker/compose.server.yaml', '-f', 'docker/compose.admin.yaml', '-f', 'docker/compose.provider.yaml', 'config', '--format', 'json'], {
    encoding: 'utf8', env: { ...process.env, NOSTALGEX_SERVER_SUBNET: '192.168.1.0/24', NOSTALGEX_WEB_PROXY_IP: '192.168.1.2',
      NOSTALGEX_SERVER_ORIGINS: '["http://nostalgex.example.test:8080"]', NOSTALGEX_ALLOW_LAN_HTTP: 'on', NOSTALGEX_PROVIDER_KEY_DIR: '/tmp/nostalgex-example-private' },
  }));
  equal(compose.services.nostalgex.networks.default.ipv4_address, '192.168.1.2');
  equal(compose.services['nostalgex-server'].environment.NOSTALGEX_TRUSTED_PROXY_ADDRESSES, '["192.168.1.2"]');
  equal(compose.services['nostalgex-server'].ports, undefined);
  equal(compose.services['nostalgex-server'].environment.NOSTALGEX_ADMIN_MODE, 'on');
  equal(compose.services['nostalgex-server'].environment.NOSTALGEX_PROVIDER_MODE, 'on');
  const keyMount = compose.services['nostalgex-server'].volumes.find((mount) => mount.target === '/run/nostalgex-provider');
  equal(keyMount.read_only, true); equal(keyMount.bind.create_host_path === true, false); // Compose omits false fields in normalized JSON.
  equal(compose.services.nostalgex.volumes.some((mount) => mount.target === '/run/nostalgex-provider'), false);

  const readRootCompose = (overrides = {}, files = ['-f', 'compose.yaml']) => JSON.parse(execFileSync('docker', ['compose', ...files, '--env-file', '.env.example', '-p', prefix, 'config', '--format', 'json'], {
    encoding: 'utf8', env: { ...process.env, NOSTALGEX_LAN_IP: '192.168.1.20', NOSTALGEX_KEY_DIR: '',
      NOSTALGEX_PROVIDER_KEY_DIR: '', NOSTALGEX_ADMIN_OUTPUT_DIR: '', ...overrides },
  }));
  const rootCompose = readRootCompose({ NOSTALGEX_SERVER_SUBNET: '192.168.1.0/24', NOSTALGEX_WEB_PROXY_IP: '192.168.1.2' });
  equal(rootCompose.networks.default.ipam?.config, undefined);
  equal(rootCompose.services.nostalgex.networks.default?.ipv4_address, undefined);
  const manual = readRootCompose({ NOSTALGEX_SERVER_SUBNET: '172.30.248.0/24' }, ['-f', 'compose.yaml', '-f', 'docker/compose.network.yaml']);
  equal(manual.networks.default.ipam.config[0].subnet, '172.30.248.0/24');
  equal(manual.services.nostalgex.networks.default?.ipv4_address, undefined);
  const init = rootCompose.services['nostalgex-init'];
  const sync = rootCompose.services['nostalgex-server'];
  equal(init.image, sync.image);
  equal(init.network_mode, 'none');
  equal(sync.depends_on['nostalgex-init'].condition, 'service_completed_successfully');
  equal(sync.environment.NOSTALGEX_PLEX_OWNER, 'on');
  equal(sync.environment.NOSTALGEX_TRUSTED_PROXY_ADDRESSES, undefined);
  equal(sync.ports, undefined);
  equal(sync.environment.NOSTALGEX_ROKU_DISCOVERY, undefined);
  const discoveryService = rootCompose.services['nostalgex-discovery'];
  equal(discoveryService.image, sync.image);
  equal(discoveryService.network_mode, 'host');
  equal(discoveryService.ports, undefined);
  equal(discoveryService.volumes, undefined);
  equal(discoveryService.depends_on.nostalgex.condition, 'service_started');
  equal(discoveryService.environment.NOSTALGEX_ROKU_DISCOVERY_ORIGIN, sync.environment.NOSTALGEX_ROKU_HTTP_ORIGIN);
  equal(readRootCompose({ NOSTALGEX_ROKU_DISCOVERY: 'off' }).services['nostalgex-discovery'].environment.NOSTALGEX_ROKU_DISCOVERY, 'off');
  const proxyMount = rootCompose.services.nostalgex.volumes.find(mount => mount.target === '/run/nostalgex-proxy');
  equal(proxyMount.read_only, true);
  equal(proxyMount.volume.nocopy, true);
  equal(sync.volumes.find(mount => mount.target === proxyMount.target).source, proxyMount.source);
  equal(sync.volumes.find((mount) => mount.target === '/run/nostalgex-provider').read_only, true);
  equal(sync.volumes.some((mount) => mount.target === '/run/nostalgex-admin'), false);
  const checkKeyPaths = (resolved, providerDir, adminDir) => {
    const setup = resolved.services['nostalgex-init'];
    const backend = resolved.services['nostalgex-server'];
    equal(setup.environment, { NOSTALGEX_PROVIDER_KEY_DIR: providerDir, NOSTALGEX_ADMIN_OUTPUT_DIR: adminDir });
    equal(setup.volumes.find((mount) => mount.target === '/run/nostalgex-provider').source, providerDir);
    equal(setup.volumes.find((mount) => mount.target === '/run/nostalgex-admin').source, adminDir);
    equal(backend.volumes.find((mount) => mount.target === '/run/nostalgex-provider').source, providerDir);
  };
  checkKeyPaths(rootCompose, '/var/lib/nostalgex/provider-key', '/var/lib/nostalgex/admin-output');
  checkKeyPaths(readRootCompose({ NOSTALGEX_KEY_DIR: '/example/keys' }), '/example/keys/provider-key', '/example/keys/admin-output');
  checkKeyPaths(readRootCompose({ NOSTALGEX_KEY_DIR: '/example/keys', NOSTALGEX_PROVIDER_KEY_DIR: '/example/provider' }),
    '/example/provider', '/example/keys/admin-output');
  checkKeyPaths(readRootCompose({ NOSTALGEX_ADMIN_OUTPUT_DIR: '/example/admin' }), '/var/lib/nostalgex/provider-key', '/example/admin');

  const mountArgs = (volumes) => volumes.flatMap((name, index) => ['-v', `${name}:${setupMounts[index]}`]);
  const setup = (environment = init.environment, volumes = setupVolumes) => docker('run', '--rm', '--network', 'none', '--read-only', '--security-opt', 'no-new-privileges:true',
    '--user', '0:0', '--cap-drop', 'ALL', ...init.cap_add.flatMap((cap) => ['--cap-add', cap]),
    ...Object.entries(environment).flatMap(([name, value]) => ['-e', `${name}=${value}`]), ...mountArgs(volumes),
    serverImage, ...init.command);
  const inspectSetup = (script, volumes = setupVolumes) => docker('run', '--rm', '--network', 'none', ...mountArgs(volumes), serverImage, 'sh', '-c', script);
  const created = setup();
  equal(created, 'Server Mode credentials created.\nAdministrator key file on the Docker host: /var/lib/nostalgex/admin-output/administrator.secret');
  const files = '/data/identity.json /data/credentials.json /data/provider-vault.json /run/nostalgex-admin/administrator.secret /run/nostalgex-provider/provider.key';
  equal(inspectSetup('stat -c "%u:%a" ' + files).split('\n'), Array(5).fill('1000:600'));
  equal(JSON.parse(inspectSetup('cat /data/credentials.json')).administrator.plexOwnerHash, null);
  const original = inspectSetup('cat ' + files + ' | sha256sum');
  const retainedKeys = [emptySetupData, ...setupVolumes.slice(1)];
  assert.throws(() => setup(init.environment, retainedKeys), (error) => error.status === 1 &&
    error.stderr.includes('backend data volume is empty, but one or both host key files still exist') &&
    error.stderr.includes('set NOSTALGEX_KEY_DIR to a new empty directory')); checks++;
  equal(inspectSetup('ls -A /data', retainedKeys), '');
  equal(inspectSetup('cat ' + files + ' | sha256sum'), original);
  equal(setup().startsWith('Existing Server Mode credentials verified.'), true);
  equal(inspectSetup('cat ' + files + ' | sha256sum') === original, true);

  inspectSetup('mv /run/nostalgex-provider/provider.key /run/nostalgex-provider/saved');
  assert.throws(setup, (error) => error.status === 1 &&
    error.stderr.includes('its key file is missing at /var/lib/nostalgex/provider-key/provider.key') &&
    error.stderr.includes('Set NOSTALGEX_KEY_DIR to the original key directory parent')); checks++;
  equal(inspectSetup('test ! -e /run/nostalgex-provider/provider.key && echo preserved'), 'preserved');
  inspectSetup('mv /run/nostalgex-provider/saved /run/nostalgex-provider/provider.key');
  equal(inspectSetup('cat ' + files + ' | sha256sum') === original, true);
  inspectSetup('mv /run/nostalgex-admin/administrator.secret /run/nostalgex-admin/saved');
  equal(setup(), 'Server Mode storage is ready. Use the administrator key saved during the original setup.');
  equal(inspectSetup('test ! -e /run/nostalgex-admin/administrator.secret && echo preserved'), 'preserved');
  inspectSetup('mv /run/nostalgex-admin/saved /run/nostalgex-admin/administrator.secret');
  const resetEnvironment = readRootCompose({ NOSTALGEX_KEY_DIR: '/example/new-keys' }).services['nostalgex-init'].environment;
  const reset = () => setup(resetEnvironment, resetVolumes);
  assert.throws(() => setup(init.environment, resetVolumes), (error) => error.status === 1 &&
    error.stderr.includes('its key file is missing')); checks++;
  inspectSetup('mv /data/.compose-key-paths.json /data/untracked');
  assert.throws(reset, (error) => error.status === 1 && error.stderr.includes('its key file is missing')); checks++;
  equal(setup().startsWith('Existing Server Mode credentials verified.'), true);

  inspectSetup('touch /data/canonical-lineup.json /data/library-index.ndjson /data/channel-schedule.json /data/keep && mkdir /data/.library-index.pending');
  const oldKeys = inspectSetup('cat /run/nostalgex-admin/administrator.secret /run/nostalgex-provider/provider.key | sha256sum');
  assert.throws(reset, (error) => error.status === 1); checks++;
  const stagedKeys = inspectSetup('cat /run/nostalgex-admin/administrator.secret /run/nostalgex-provider/provider.key | sha256sum', resetVolumes);
  equal(stagedKeys === oldKeys, false);
  inspectSetup('rmdir /data/.library-index.pending');
  equal(reset().startsWith('Key directory changed. Server Mode vault, lineup and pairing state reset.'), true);
  equal(inspectSetup('cat /run/nostalgex-admin/administrator.secret /run/nostalgex-provider/provider.key | sha256sum', resetVolumes) === stagedKeys, true);
  equal(inspectSetup('cat /run/nostalgex-admin/administrator.secret /run/nostalgex-provider/provider.key | sha256sum') === oldKeys, true);
  equal(inspectSetup('ls -A /data'), '.compose-key-paths.json\ncredentials.json\nidentity.json\nkeep\nprovider-vault.json\nuntracked');
  equal(JSON.parse(inspectSetup('cat /data/credentials.json', resetVolumes)).administrator.plexOwnerHash, null);
  equal(reset().startsWith('Existing Server Mode credentials verified.'), true);
  // Exercise the root transport on Docker-assigned addresses with real nginx,
  // credential stores, and a published discovery port.
  const socketBackend = prefix + '-socket-backend';
  const socketWeb = prefix + '-socket-web';
  const socketPath = proxyMount.target;
  const lanOrigin = sync.environment.NOSTALGEX_ROKU_HTTP_ORIGIN;
  const loopbackOrigin = sync.environment.NOSTALGEX_BROWSER_LOOPBACK_ORIGIN;
  const httpsOrigin = 'https://nostalgex.example.test';
  run(socketBackend, ['--network-alias', 'nostalgex-socket-backend', '--cap-drop', 'ALL',
    '-p', '127.0.0.1::8328/udp', '-v', `${socketVolume}:${socketPath}`,
    '-v', `${resetVolumes[0]}:/data`, '-v', `${resetVolumes[2]}:/run/nostalgex-provider:ro`,
    ...Object.entries({ ...sync.environment, NOSTALGEX_LAN_HTTP_SUBNETS: 'off',
      NOSTALGEX_ROKU_DISCOVERY: 'on', NOSTALGEX_ROKU_DISCOVERY_ORIGIN: lanOrigin,
      NOSTALGEX_PUBLIC_HTTPS_ORIGIN: httpsOrigin, NOSTALGEX_TLS_PROXY_IP: '192.0.2.1',
    }).flatMap(([name, value]) => ['-e', `${name}=${value}`]), serverImage]);
  run(socketWeb, ['--tmpfs', '/tmp', '--group-add', rootCompose.services.nostalgex.group_add[0],
    '--mount', `type=volume,source=${socketVolume},target=${socketPath},readonly,volume-nocopy`,
    '-p', '127.0.0.1::8080', '-p', '127.0.0.1::8081',
    '-e', 'NOSTALGEX_SERVER_MODE=on', '-e', 'NOSTALGEX_WEB_LOOPBACK=on',
    '-e', 'NOSTALGEX_PROXY_SOCKET=' + rootCompose.services.nostalgex.environment.NOSTALGEX_PROXY_SOCKET, webImage]);
  function published(name, key) {
    return Number(JSON.parse(docker('inspect', '--format', '{{json .NetworkSettings.Ports}}', name))[key][0].HostPort);
  }
  const lanUrl = 'http://127.0.0.1:' + published(socketWeb, '8080/tcp');
  const loopbackUrl = 'http://127.0.0.1:' + published(socketWeb, '8081/tcp');
  await waitFor(lanUrl + '/api/v1/status', 200);
  const host = { Host: new URL(lanOrigin).host };
  const lan = { ...host, Origin: lanOrigin };
  const local = { Host: new URL(loopbackOrigin).host, Origin: loopbackOrigin };
  const viaSocket = (origin, headers, path, method, body) => probe(headers, path, method, body, origin);
  const status = await viaSocket(lanUrl, host, '/api/v1/status');
  equal(status.body.capabilities, ['roku_http_pairing']);
  equal((await viaSocket(lanUrl, lan, '/api/v1/admin/session')).body.error.code, 'lan_http_subnet_denied');
  equal((await viaSocket(lanUrl, { ...local, 'X-Forwarded-For': '127.0.0.1' }, '/api/v1/admin/session')).body.error.code, 'lan_http_subnet_denied');
  equal((await viaSocket(loopbackUrl, local, '/api/v1/admin/session')).status, 401);
  const forgedTls = { Host: new URL(httpsOrigin).host, Origin: httpsOrigin,
    'X-Forwarded-For': '127.0.0.1', 'X-Forwarded-Proto': 'https' };
  equal((await viaSocket(lanUrl, forgedTls, '/api/v1/admin/session')).body.error.code, 'host_denied');
  const challenge = await viaSocket(lanUrl, { ...host, 'Content-Type': 'application/json' },
    '/api/v1/roku/http-challenge', 'POST', '{}');
  equal(challenge.status, 200);
  assert.match(challenge.body.nonce, /^[0-9a-f]{32}$/); checks++;
  equal(docker('exec', socketBackend, 'stat', '-c', '%u:%g:%a', socketPath, socketPath + '/api.sock'), '1000:1000:750\n1000:1000:660');
  assert.throws(() => docker('exec', socketWeb, 'wget', '-T', '2', '-qO-', 'http://nostalgex-socket-backend:8090/api/v1/status')); checks++;
  const udp = createSocket('udp4');
  const nonce = 'a'.repeat(32);
  try {
    const discovery = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Docker UDP discovery did not respond')), 5000);
      udp.once('message', bytes => { clearTimeout(timeout); resolve(JSON.parse(bytes)); });
      udp.send('NOSTALGEX-DISCOVER/1 ' + nonce, published(socketBackend, '8328/udp'), '127.0.0.1');
    });
    equal(discovery.nonce, nonce);
    equal(discovery.origin, lanOrigin);
    equal(discovery.id, status.body.server.id);
  } finally { udp.close(); }

  docker('kill', socketBackend);
  equal((await waitFor(lanUrl + '/api/v1/status', 503)).status, 503);
  docker('start', socketBackend);
  await waitFor(lanUrl + '/api/v1/status', 200);
  equal((await viaSocket(lanUrl, host, '/api/v1/status')).body.server.id, status.body.server.id);
  equal((await viaSocket(loopbackUrl, local, '/api/v1/admin/session')).status, 401);

  // Native Linux host networking receives a broadcast from an adjacent
  // namespace. Use ephemeral listener ports and a credential-free status fixture.
  const hostDiscovery = prefix + '-host-discovery';
  const gateway = JSON.parse(docker('network', 'inspect', network))[0].IPAM.Config[0].Gateway;
  docker('run', '-d', '--name', hostDiscovery, '--network', 'host', '--read-only', '--cap-drop', 'ALL',
    serverImage, 'node', '--input-type=module', '-e', `
      import { createServer } from 'node:http';
      import { once } from 'node:events';
      import { readDiscoveryStatus } from './server/discovery-relay.mjs';
      import { listenForRokuDiscovery } from './server/roku-discovery.mjs';
      const status = createServer((_request, response) => response.end(${JSON.stringify(JSON.stringify(status.body))}));
      status.listen(0, ${JSON.stringify(gateway)});
      await once(status, 'listening');
      const origin = 'http://' + status.address().address + ':' + status.address().port;
      const listener = await listenForRokuDiscovery({ port: 0, describe: readDiscoveryStatus(origin) });
      console.log(JSON.stringify({ port: listener.port, origin }));
    `);
  containers.push(hostDiscovery);
  let hostListener;
  for (let i = 0; i < 20 && !hostListener; i++) {
    const result = docker('logs', hostDiscovery);
    if (result) hostListener = JSON.parse(result);
    else await delay(250);
  }
  assert.ok(hostListener);
  const hostReply = JSON.parse(docker('run', '--rm', '--network', network, '--cap-drop', 'ALL', serverImage,
    'node', '--input-type=module', '-e', `
      import { createSocket } from 'node:dgram';
      const socket = createSocket('udp4');
      const deadline = setTimeout(() => socket.close(), 3000);
      socket.on('message', packet => {
        console.log(packet.toString());
        clearTimeout(deadline);
        socket.close();
      });
      socket.bind(() => {
        socket.setBroadcast(true);
        socket.send('NOSTALGEX-DISCOVER/1 ' + ${JSON.stringify(nonce)}, ${hostListener.port}, '255.255.255.255');
      });
    `));
  equal(hostReply, { service: 'nostalgex', apiVersion: 1, nonce, origin: hostListener.origin,
    ...status.body.server, ready: false });
  console.log(`server-mode Docker smoke: ${checks} checks passed`);
} finally {
  for (const name of new Set(containers)) { try { docker('rm', '-f', name); } catch { /* already gone */ } }
  if (createdVolume) docker('volume', 'rm', volume);
  if (createdKeyVolume) docker('volume', 'rm', keyVolume);
  for (const name of new Set([...setupVolumes, ...resetVolumes, emptySetupData, socketVolume])) { try { docker('volume', 'rm', name); } catch { /* not created */ } }
  if (createdNetwork) docker('network', 'rm', network);
}
