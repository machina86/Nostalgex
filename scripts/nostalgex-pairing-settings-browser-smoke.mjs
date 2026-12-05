#!/usr/bin/env node
// Exercise the real tuner on a fixture origin with the pairing API contract.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const { chromium, firefox } = await import(process.env.PLAYWRIGHT || 'playwright');
const engine = process.env.PAIRING_SETTINGS_BROWSER === 'firefox' ? firefox : chromium;
const root = fileURLToPath(new URL('../', import.meta.url));
const base = 'https://tuner-fixture.example';
const fixtureKey = 'nx_admin_' + 'a'.repeat(43), csrf = 'nx_csrf_' + 'b'.repeat(43);
const hostileLabel = '<img src=x onerror=window.injected=true>';
const html = await readFile(resolve(root, 'plex-tuner.html'), 'utf8');
const contentTypes = { '.js': 'text/javascript', '.cjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
const browser = await engine.launch({ headless: true });
let checks = 0;
const equal = (actual, expected) => { assert.deepEqual(actual, expected); checks++; };

async function fixture({ selfhost = true, origin = base, available = true, existingSession = false, backend = 'plex' } = {}) {
  const context = await browser.newContext();
  const paths = [];
  let authenticated = existingSession, providerVerified = true, pauseReview, reviewEntered;
  const fail = code => ({ error: { code } });
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/plex-tuner.html') {
      const marker = selfhost ? '<meta name="nostalgex-build" content="selfhost">' : '';
      return route.fulfill({ contentType: 'text/html', body: html.replace('<meta charset="UTF-8">', '<meta charset="UTF-8">' + marker) });
    }
    if (url.pathname.startsWith('/api/v1/admin/')) {
      const request = route.request();
      const headers = await request.allHeaders();
      const body = request.postDataJSON();
      const path = url.pathname.slice('/api/v1/admin/'.length);
      paths.push({ path, headers, body, method: request.method(), search: url.search });
      const reply = (status, json) => route.fulfill({ status, json });
      if (!available) return reply(404, fail('not_found'));
      if (path === 'session') {
        authenticated = body?.administratorSecret === fixtureKey;
        return authenticated ? reply(201, { role: 'admin', csrfToken: csrf }) : reply(401, fail('admin_authentication_required'));
      }
      if (!authenticated) return reply(401, fail('admin_authentication_required'));
      if (path === 'session/restore') return reply(200, { role: 'admin', csrfToken: csrf });
      if (headers['x-nostalgex-csrf'] !== csrf) return reply(403, fail('csrf_required'));
      if (path === 'pairing/review') {
        if (pauseReview) { reviewEntered?.(); await pauseReview; }
        return reply(200, { state: providerVerified ? 'provider_verified' : 'pending', label: hostileLabel, expiresAt: 1800000300 });
      }
      if (path === 'pairing/approve') return reply(200, { state: 'approved' });
      if (path === 'pairing/deny') return reply(200, { state: 'denied' });
      return reply(404, fail('not_found'));
    }
    const file = resolve(root, '.' + url.pathname);
    const contentType = contentTypes[extname(file)];
    if (contentType && file.startsWith(root)) {
      try { return await route.fulfill({ contentType, body: await readFile(file) }); } catch { /* Optional assets can be absent. */ }
    }
    return route.fulfill({ status: 404 });
  });
  await context.addInitScript(kind => sessionStorage.setItem('plex90_backend', kind), backend);
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin + '/plex-tuner.html');
  await page.evaluate(kind => {
    // Only the page's existing signed-in state is simulated. The Settings
    // route, markup, keyboard handling and networking run from the real tuner.
    mediaBackend = kind;
    plexConnected = true;
    showConfig();
  }, backend);
  await page.getByRole('tab', { name: /servers & accounts/i }).last().click();
  return { context, page, paths, errors, providerReady: value => { providerVerified = value; },
    expireSession: () => { authenticated = false; }, holdReview(wait, entered) { pauseReview = wait; reviewEntered = entered; } };
}

try {
  const { context, page, paths, errors, providerReady, expireSession } = await fixture();
  const panel = page.locator('#cfg-device-pairing');
  await panel.waitFor(); checks++;
  equal(await page.locator('#cfg-device-pairing form:visible').count(), 0);
  await panel.locator('[data-pair-open]').click();
  const keyInput = panel.getByLabel('Server administrator key');
  await keyInput.waitFor();
  await keyInput.fill(fixtureKey);
  await keyInput.press('Enter');
  const input = panel.getByLabel('Code shown on the TV');
  await input.waitFor();
  equal(await keyInput.inputValue(), '');
  const openCode = 'abcd-3456';
  await input.fill('wrong');
  await input.press('Enter');
  equal(await panel.getByRole('status').textContent(), 'Enter the eight-character code shown on the TV.');
  providerReady(false);
  await input.fill(openCode);
  await input.press('Enter');
  const approve = panel.getByRole('button', { name: 'APPROVE' });
  await approve.waitFor();
  equal(await approve.isDisabled(), true);
  equal(await panel.locator('[data-pair-label]').textContent(), hostileLabel);
  equal(await panel.locator('img').count(), 0);
  providerReady(true);
  await input.press('Enter');
  await page.waitForFunction(() => !document.querySelector('[data-pair-approve]').disabled);
  await input.fill('QRST-3456');
  equal(await approve.isHidden(), true);
  await input.fill(openCode);
  await input.press('Enter');
  await approve.click();
  await page.waitForFunction(() => document.querySelector('[data-pair-message]').textContent.includes('Device approved.'));
  equal(paths.find(row => row.path === 'pairing/approve').body, { userCode: 'ABCD-3456' });
  equal(paths.find(row => row.path === 'pairing/approve').headers['x-nostalgex-csrf'], csrf);
  equal(paths.every(row => row.method === 'POST' && row.search === '' && row.headers.origin === base), true);
  equal(await page.evaluate(key => [...Object.values(localStorage), ...Object.values(sessionStorage)].some(value => value.includes(key)), fixtureKey), false);
  expireSession();
  await input.fill(openCode);
  await input.press('Enter');
  await keyInput.waitFor();
  equal(await input.isHidden(), true);
  equal(await page.evaluate(() => location.pathname), '/plex-tuner.html');
  equal(errors, []);
  await context.close();

  const restored = await fixture({ existingSession: true });
  const pair = restored.page.locator('#cfg-device-pairing');
  await pair.locator('[data-pair-open]').click();
  const restoredCode = pair.getByLabel('Code shown on the TV');
  await restoredCode.fill(openCode);
  await restoredCode.press('Enter');
  await pair.getByRole('button', { name: 'DENY' }).click();
  await restored.page.waitForFunction(() => document.querySelector('[data-pair-message]').textContent.includes('Device pairing denied.'));
  equal(restored.paths.some(row => row.path === 'session'), false);
  let entered, release;
  const waiting = new Promise(done => { entered = done; });
  const pending = new Promise(done => { release = done; });
  restored.holdReview(pending, entered);
  await restoredCode.fill(openCode);
  await restoredCode.press('Enter');
  await waiting;
  await restored.page.evaluate(() => switchConfigTab('general'));
  release();
  equal(await pair.isHidden(), true);
  equal(await pair.getByLabel('Code shown on the TV').inputValue(), '');
  equal(await pair.locator('[data-pair-label]').textContent(), '');
  await restored.context.close();

  for (const settings of [{ selfhost: false }, { origin: 'http://tuner-fixture.example' }, { backend: 'jellyfin' }, { available: false }]) {
    const fresh = await fixture(settings);
    equal(await fresh.page.locator('#cfg-device-pairing').isHidden(), true);
    assert.equal(fresh.paths.length, settings.available === false ? 1 : 0,
      `Unexpected pairing requests in ${JSON.stringify(settings)}`); checks++;
    equal(fresh.errors, []);
    await fresh.context.close();
  }
  console.log(`pairing Settings browser smoke: ${checks} checks passed (${engine.name()}, approval, denial, session reuse and standalone gating)`);
} finally {
  await browser.close();
}
