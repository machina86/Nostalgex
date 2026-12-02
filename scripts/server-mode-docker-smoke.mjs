#!/usr/bin/env node
// Run only against local test images, with disposable resources. Never publish.
// docker build -t nostalgex:ci .
// docker build -f docker/server.Dockerfile -t nostalgex-server:ci .
// node scripts/server-mode-docker-smoke.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const prefix = 'nx-status-test-' + randomUUID();
const network = prefix + '-network';
const volume = prefix + '-data';
const containers = [];
let createdNetwork = false, createdVolume = false, checks = 0;
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const equal = (a, b) => { assert.deepEqual(a, b); checks++; };
function run(name, args) {
  docker('run', '-d', '--name', name, '--network', network, '--read-only', '--security-opt', 'no-new-privileges:true', ...args);
  containers.push(name);
}
function backend(name) {
  run(name, ['--network-alias', 'nostalgex-server', '--cap-drop', 'ALL', '-e', 'NOSTALGEX_SERVER_MODE=on', '-v', volume + ':/data', 'nostalgex-server:ci']);
}
function web(name, enabled) {
  run(name, ['--tmpfs', '/tmp', '-p', '127.0.0.1::8080', '-e', 'NOSTALGEX_SERVER_MODE=' + (enabled ? 'on' : 'off'), 'nostalgex:ci']);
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
  console.log(`server-mode Docker smoke: ${checks} checks passed`);
} finally {
  for (const name of new Set(containers)) { try { docker('rm', '-f', name); } catch { /* already gone */ } }
  if (createdVolume) docker('volume', 'rm', volume);
  if (createdNetwork) docker('network', 'rm', network);
}
