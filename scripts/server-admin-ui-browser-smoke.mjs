#!/usr/bin/env node
// Actual browser UI + actual runtime/vault, with fixture-only provider requests.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { bootstrapAdministrator } from '../server/credentials.mjs';
import { initializeProviderVault, openProviderVault } from '../server/provider-vault.mjs';
import { createServerRuntime } from '../server/runtime.mjs';

const engines = await import(process.env.PLAYWRIGHT || 'playwright');
const engineName = process.env.ADMIN_UI_BROWSER || 'chromium';
if (!['chromium', 'firefox'].includes(engineName)) throw new Error('Unsupported browser test engine');
const temporary = await mkdtemp(join(tmpdir(), 'nx-admin-ui-browser-'));
let browser, runtime, checks = 0, releaseStart = () => {};
const equal = (a, b) => { assert.deepEqual(a, b); checks++; };
const fixtureName = '<img src="https://bad.example.test/pixel" onerror="window.injected=true">';
const media = 'https://media.example.test:32400';
const response = (body) => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
try {
  const dataDirectory = join(temporary, 'data'), tokenFile = join(temporary, 'admin.key'), keyFile = join(temporary, 'provider.key');
  await bootstrapAdministrator({ dataDirectory, tokenFile }); const secret = (await readFile(tokenFile, 'utf8')).trim();
  await initializeProviderVault({ dataDirectory, keyFile });
  // Reserve a local ephemeral port so the actual browser origin can be part of
  // immutable runtime configuration before listening. Never touch other services.
  const reservation = createServer(); reservation.listen(0, '127.0.0.1'); await once(reservation, 'listening');
  const port = reservation.address().port; await new Promise((resolve) => reservation.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  let holdStart = false;
  const held = new Promise((resolve) => { releaseStart = resolve; });
  runtime = await createServerRuntime({ env: { NOSTALGEX_SERVER_MODE: 'on', NOSTALGEX_ADMIN_MODE: 'on', NOSTALGEX_ALLOW_LAN_HTTP: 'on',
    NOSTALGEX_SERVER_DATA_DIR: dataDirectory, NOSTALGEX_SERVER_ORIGINS: JSON.stringify([base]), NOSTALGEX_PROVIDER_MODE: 'on', NOSTALGEX_PROVIDER_KEY_FILE: keyFile },
    fetch: async (url, options) => {
      const path = new URL(url).pathname;
      if (path === '/api/v2/pins') { if (holdStart) await held; return response({ id: 7, code: 'FixtureStrongCode', expiresIn: 900 }); }
      if (path === '/api/v2/pins/7') return response({ id: 7, code: 'FixtureStrongCode', authToken: 'fixture-account-token' });
      if (path === '/api/v2/user') return response({ uuid: 'principal-fixture' });
      if (path === '/api/v2/resources') return response([{ clientIdentifier: 'server-fixture', name: fixtureName, provides: 'server',
        accessToken: 'fixture-resource-token', connections: [{ uri: media }, { uri: 'http://10.20.30.40:32400' },
          ...Array.from({ length: 10 }, (_, i) => ({ uri: `https://interface-${i}.example.test:32400` }))] }]);
      if (path === '/identity') return response({ MediaContainer: { machineIdentifier: 'server-fixture' } });
      if (path === '/library/sections') return response({ MediaContainer: { Directory: [{ key: '1', title: 'Films', type: 'movie' }, { key: '2', title: fixtureName, type: 'show' }] } });
      throw new Error('Unexpected fixture provider request');
    } });
  runtime.server.listen(port, '127.0.0.1'); await once(runtime.server, 'listening');
  browser = await engines[engineName].launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  // Simulate Plex in the same page; no test contacts the real service.
  const plexRequests = [];
  await context.route('https://app.plex.tv/**', async (route) => {
    plexRequests.push(await route.request().allHeaders());
    // Network request URLs omit fragments; capture forwardUrl from the page
    // after navigation instead, and return a fixed simulated consent page.
    await route.fulfill({ contentType: 'text/html', body: '<title>Fixture Plex sign-in</title><button id="finish">Authorize fixture Plex</button>' });
  });
  const page = await context.newPage(), failures = [], requests = [];
  page.on('pageerror', (error) => failures.push(error.message));
  page.on('request', (req) => requests.push({ url: req.url(), method: req.method(), request: req }));
  await page.goto(base + '/admin/');
  await page.locator('#admin-secret').waitFor({ state: 'visible' });
  await page.waitForFunction(() => !document.getElementById('admin-secret').disabled);
  equal(await page.locator('#login').isDisabled(), true);
  await page.locator('#admin-secret').fill(secret); await page.locator('#http-ack').check(); await page.locator('#login').click();
  await page.getByRole('heading', { name: 'No saved connection' }).waitFor(); checks++;
  equal(await page.locator('#admin-secret').inputValue(), '');
  equal(await page.evaluate(() => document.cookie), '');
  equal(await page.evaluate(() => [localStorage.length, sessionStorage.length]), [0, 0]);
  const cookies = await context.cookies(); equal(cookies.some((c) => c.name === 'nostalgex_admin' && c.httpOnly && c.sameSite === 'Strict'), true);
  equal(requests.find((r) => r.url.endsWith('/session/restore')).method, 'POST');
  equal(await requests.find((r) => r.url.endsWith('/session/restore')).request.allHeaders().then((h) => h.origin), base);
  equal(await requests.find((r) => r.url.endsWith('/session/restore')).request.allHeaders().then((h) => h.referer), base + '/admin/');
  await page.locator('#begin').click(); await page.waitForURL('https://app.plex.tv/auth**');
  equal(context.pages().length, 1); equal(plexRequests.length, 1); equal(plexRequests[0].referer, undefined);
  const callback = new URLSearchParams(new URL(page.url()).hash.slice(2)).get('forwardUrl');
  equal(callback, base + '/admin/#plex-return');
  equal(callback.includes('requestId'), false);
  // A normal cross-site top-level return exercises SameSite=Strict cookie
  // recovery on the subsequent same-origin authenticated API fetches.
  await page.locator('#finish').evaluate((button, target) => { button.onclick = () => { location.href = target; }; }, callback);
  await page.locator('#finish').click();
  await page.locator('#connections input').first().waitFor({ timeout: 15000 });
  equal(await page.locator('#connections').textContent().then((text) => text.includes(fixtureName)), true);
  equal(await page.locator('#connections img').count(), 0);
  const httpChoice = page.locator('.choice').filter({ hasText: 'http://10.20.30.40' }).getByRole('radio');
  await httpChoice.check(); equal(await page.locator('#libraries-load').isDisabled(), true);
  await page.locator('#media-http-ack').check(); equal(await page.locator('#libraries-load').isEnabled(), true);
  await page.locator('.choice').filter({ hasText: media }).getByRole('radio').check();
  equal(await page.locator('#media-http').isHidden(), true);
  await page.locator('#libraries-load').click(); await page.locator('#libraries input').first().waitFor();
  equal(await page.locator('#libraries img').count(), 0);
  await page.locator('#libraries input').first().check(); equal(await page.locator('#save').isDisabled(), true);
  await page.locator('#confirm').check(); await page.locator('#save').click();
  await page.getByRole('heading', { name: 'Plex access verified' }).waitFor();
  await page.waitForFunction(() => document.getElementById('message').textContent.includes('access is saved')); checks++;
  equal(await page.locator('body').textContent().then((text) => text.includes('fixture-account-token') || text.includes('fixture-resource-token') || text.includes(secret)), false);
  equal(await page.evaluate(() => Boolean(window.injected)), false);
  equal(requests.some((r) => !r.url.startsWith(base) && !r.url.startsWith('https://app.plex.tv/auth')), false);
  equal(page.url(), base + '/admin/');
  equal(await page.evaluate(() => [localStorage.length, sessionStorage.length]), [0, 0]);
  await page.screenshot({ path: '/tmp/nostalgex-admin-ui-desktop.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.screenshot({ path: '/tmp/nostalgex-admin-ui-mobile.png', fullPage: true });
  await page.reload(); await page.getByRole('heading', { name: 'Plex access verified' }).waitFor(); checks++;
  equal(await page.locator('#login-panel').isHidden(), true); equal(await page.locator('#admin-secret').inputValue(), '');
  equal(await page.evaluate(() => [localStorage.length, sessionStorage.length]), [0, 0]);
  holdStart = true; const pendingStart = page.waitForRequest((req) => req.url().endsWith('/provider/setup/start'));
  await page.locator('#begin').click(); await pendingStart;
  await page.locator('#logout').click(); releaseStart();
  await page.locator('#login-panel').waitFor(); await page.waitForTimeout(100);
  equal(await page.locator('#workspace').isHidden(), true); equal(await page.locator('#connections').textContent(), '');
  equal(await page.locator('#admin-secret').inputValue(), ''); equal(await page.locator('#http-ack').isChecked(), false);
  equal(failures, []);
  await browser.close(); browser = undefined; await runtime.close(); runtime = undefined;
  const vault = await openProviderVault({ dataDirectory, keyFile }); equal(vault.getVerifiedProfile(), null); equal(vault.readForRevalidation().grant.libraryIds, ['1']); await vault.close();
  console.log(`server-admin-ui ${engineName} browser smoke: ${checks} checks passed (actual browser/runtime, consent, CSP, XSS, no storage, mobile, reload/logout; fixture Plex)`);
} finally { releaseStart(); await browser?.close(); await runtime?.close(); await rm(temporary, { recursive: true, force: true }); }
