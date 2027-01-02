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
const html = await readFile(resolve(root, 'plex-tuner.html'), 'utf8');
const contentTypes = { '.js': 'text/javascript', '.cjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
const browser = await engine.launch({ headless: true });
let checks = 0;
const equal = (actual, expected) => { assert.deepEqual(actual, expected); checks++; };

async function fixture({ slowStart = false, selfhost = true, origin = base, available = true, adminHttpBlocked = false, existingSession = false, publishedDraft, backend = 'plex', draft, viewerProof,
  lanViewer = false, guideChannelId = 70012, guideFranchises = false, guideShowKey, httpOrigin, ownerState, plexProof, indexFailed = false, approvalFragment, signInOnPage = false } = {}) {
  const context = await browser.newContext();
  const paths = [];
  let authenticated = existingSession, providerVerified = true, pauseApproval, approvalEntered, approvalFailure;
  let saved = { state: 'not_configured', configRevision: null, scopeEpoch: null }, staged = false, consentState = 'idle';
  let approvalPolls = 0, verificationAttempts = 0;
  let viewerToken, editorToken;
  let guideFailure, busyContinuation = false, rateLimitEdit = false;
  const ids = { draftId: '11111111-1111-4111-8111-111111111111', requestId: '22222222-2222-4222-8222-222222222222',
    configRevision: '33333333-3333-4333-8333-333333333333', scopeEpoch: '44444444-4444-4444-8444-444444444444',
    updatedRevision: '55555555-5555-4555-8555-555555555555' };
  if (publishedDraft) saved = { state: 'published', configRevision: ids.configRevision, scopeEpoch: ids.scopeEpoch,
    providerServerIds: publishedDraft.sources.map(source => source.providerServerId) };
  const now = Math.floor(Date.now() / 1000);
  const fail = code => ({ error: { code } });
  const guidePage = body => {
    const title = body.cursor ? 'The next program' : 'Live <Fixture>';
    const revised = saved.configRevision === ids.updatedRevision;
    const startSec = body.cursor ? now + 600 : now - 30;
    const cacheTag = (revised ? 'b' : 'a').repeat(43);
    const metadata = { fromSec: body.fromSec, toSec: body.toSec, configRevision: saved.configRevision,
      generation: saved.configRevision, cacheTag, serverTimeSec: now, validUntil: now + 60 };
    if (body.ifCacheTag === cacheTag) return { ...metadata, unchanged: true };
    const airings = [{ title: revised && !body.cursor ? 'Updated program' : title,
        channel: { id: guideChannelId, number: 12, name: 'Shared Channel' }, startSec, endSec: startSec + (body.cursor ? 600 : 630),
        videoCodec: 'hevc', audioCodec: 'eac3', type: 'movie', playback: { providerKind: 'plex', providerServerId: 'fixture-plex', ratingKey: '42', metadataPath: '/library/metadata/42' } }];
    if (guideShowKey && !body.cursor) Object.assign(airings[0], { type: 'episode', showKey: guideShowKey });
    if (guideFranchises && !body.cursor) {
      airings.push({ ...airings[0], channel: { id: 100, number: 300, name: 'STAR WARS' } });
      airings.push({ ...airings[0], channel: { id: 71110, number: 310, name: 'Found Franchise',
        bundle: { id: 'franchises', name: 'FRANCHISES' } } });
      airings.push({ ...airings[0], channel: { id: 71210, number: 400, name: 'Found Collection',
        bundle: { id: 'other-collections', name: 'OTHER COLLECTIONS' } } });
    }
    return { ...metadata, nextCursor: body.cursor ? null : 'fixture-cursor', airings };
  };
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (signInOnPage && url.hostname === 'plex.tv') {
      const headers = { 'Access-Control-Allow-Origin': '*' };
      if (url.pathname === '/api/v2/pins') return route.fulfill({ headers, json: { id: 123, code: 'TEST' } });
      if (url.pathname === '/api/v2/pins/123') return route.fulfill({ headers, json: { authToken: 'fixture-plex-owner' } });
      if (url.pathname === '/api/v2/resources') return route.fulfill({ headers, json: [{ provides: 'server', name: 'Fixture Plex',
        clientIdentifier: 'fixture-plex', owned: true, accessToken: 'fixture-plex-owner',
        connections: [{ uri: 'https://plex-fixture.example', protocol: 'https' }] }] });
    }
    if (signInOnPage && url.origin === 'https://plex-fixture.example' && url.pathname === '/identity') {
      return route.fulfill({ headers: { 'Access-Control-Allow-Origin': '*' }, json: { MediaContainer: { machineIdentifier: 'fixture-plex' } } });
    }
    if (url.origin === 'https://app.plex.tv' && url.pathname === '/auth') {
      return route.fulfill({ contentType: 'text/html', body: '<title>Plex fixture approval</title>' });
    }
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/plex-tuner.html') {
      const marker = selfhost ? '<meta name="nostalgex-build" content="selfhost">' : '';
      return route.fulfill({ contentType: 'text/html', body: html.replace('<meta charset="UTF-8">', '<meta charset="UTF-8">' + marker) });
    }
    if (url.pathname.startsWith('/api/v1/browser/')) {
      const request = route.request();
      const headers = await request.allHeaders();
      const path = url.pathname.slice('/api/v1/browser/'.length);
      const body = request.postDataJSON();
      paths.push({ path, headers, body });
      const reply = (status, json) => route.fulfill({ status, json });
      if (path === 'guide-session' && url.protocol === 'http:' && url.hostname !== 'localhost' && !headers.authorization) {
        return lanViewer ? reply(401, fail('browser_plex_access_required')) : reply(403, fail('lan_http_subnet_denied'));
      }
      if (path === 'guide-session' && viewerProof && headers.authorization === 'Bearer ' + viewerProof) {
        viewerToken = 'nx_viewer_' + 'v'.repeat(43);
        editorToken = 'nx_editor_' + 'e'.repeat(43);
        return reply(200, { view: saved, token: viewerToken, editorToken });
      }
      if (path === 'guide' && viewerToken && headers.authorization === 'Bearer ' + viewerToken) {
        if (slowStart && !body.cursor && !body.ifCacheTag) {
          slowStart = 'continuation';
          if (paths.filter(row => row.path === 'guide').length === 1) return reply(503, fail('guide_busy'));
        }
        if (slowStart === 'continuation' && body.cursor) {
          slowStart = false;
          return route.fulfill({ status: 429, json: fail('too_many_attempts'), headers: { 'Retry-After': '1' } });
        }
        if (guideFailure) return reply(503, fail(guideFailure));
        if (body.cursor && busyContinuation) {
          busyContinuation = false;
          return reply(503, fail('guide_busy'));
        }
        return reply(200, guidePage(body));
      }
      if (editorToken && headers.authorization === 'Bearer ' + editorToken) {
        if (path === 'lineup/editor' && publishedDraft) return reply(200, { ...saved, draft: publishedDraft });
        if (path === 'lineup/update' && saved.state === 'published') {
          if (rateLimitEdit) {
            rateLimitEdit = false;
            return reply(429, fail('too_many_attempts'));
          }
          if (body.configRevision !== saved.configRevision || body.scopeEpoch !== saved.scopeEpoch) return reply(409, fail('lineup_revision_conflict'));
          saved = { ...saved, configRevision: ids.updatedRevision };
          return reply(200, saved);
        }
      }
      return reply(401, fail('browser_guide_session_required'));
    }
    if (url.pathname.startsWith('/api/v1/admin/')) {
      const request = route.request();
      const headers = await request.allHeaders();
      const body = request.postDataJSON();
      const path = url.pathname.slice('/api/v1/admin/'.length);
      paths.push({ path, headers, body, method: request.method(), search: url.search });
      const reply = (status, json) => route.fulfill({ status, json });
      if (!available) return reply(404, fail('not_found'));
      if (adminHttpBlocked) return reply(403, fail('lan_http_subnet_denied'));
      if (path.startsWith('session/plex')) {
        if (!ownerState) return reply(404, fail('not_found'));
        if (path === 'session/plex' && !headers.authorization) return reply(200, { state: ownerState });
        if (headers.authorization !== 'Bearer fixture-plex-owner') return reply(403, fail('plex_owner_required'));
        if (path === 'session/plex/link') {
          if (!authenticated || headers['x-nostalgex-csrf'] !== csrf) return reply(403, fail('csrf_required'));
          ownerState = 'linked';
          return reply(200, { state: ownerState });
        }
        if (path === 'session/plex/claim') ownerState = 'linked';
        authenticated = ownerState === 'linked';
        return reply(201, { role: 'admin', csrfToken: csrf });
      }
      if (path === 'session') {
        if (request.method() === 'DELETE') {
          authenticated = false;
          return reply(200, { state: 'signed_out' });
        }
        authenticated = body?.administratorSecret === fixtureKey;
        return authenticated ? reply(201, { role: 'admin', csrfToken: csrf }) : reply(401, fail('admin_authentication_required'));
      }
      if (!authenticated) return reply(401, fail('admin_authentication_required'));
      if (path === 'session/restore') return reply(200, { role: 'admin', csrfToken: csrf });
      if (headers['x-nostalgex-csrf'] !== csrf) return reply(403, fail('csrf_required'));
      if (path === 'lineup/current') return reply(200, { ...saved, ...(httpOrigin && { rokuHttpOrigin: httpOrigin }) });
      if (['roku/invite', 'pairing/approve'].includes(path) && approvalFailure) {
        const { status, code } = approvalFailure;
        approvalFailure = undefined;
        return route.fulfill({ status, json: fail(code), headers: { 'Retry-After': '1' } });
      }
      if (path === 'roku/invite' && httpOrigin) return reply(201, { origin: httpOrigin, state: 'registered' });
      if (path === 'lineup/editor' && (publishedDraft || draft?.lineup)) return reply(200, { ...saved, draft: publishedDraft || draft });
      if (path === 'lineup/stage') { staged = true; return reply(201, { draftId: ids.draftId }); }
      if (path === 'lineup/consent/start' && staged) {
        consentState = 'pending';
        return reply(201, { requestId: ids.requestId, authorizationUrl: 'https://app.plex.tv/auth#?code=FixtureCode' });
      }
      if (path === 'lineup/consent/resume') return reply(200, { state: consentState, draftId: ids.draftId, requestId: ids.requestId });
      if (path === 'lineup/consent/poll') {
        consentState = ++approvalPolls === 1 ? 'pending' : 'proof_ready';
        return reply(200, { state: consentState });
      }
      if (path === 'lineup/consent/verify') {
        if (++verificationAttempts === 1) return reply(502, fail('provider_dns_unavailable'));
        consentState = 'verified';
        return reply(200, { state: consentState });
      }
      if (path === 'lineup/publish' && consentState === 'verified') {
        consentState = 'idle';
        saved = { state: 'published', configRevision: ids.configRevision, scopeEpoch: ids.scopeEpoch };
        return reply(200, saved);
      }
      if (path === 'lineup/disable') {
        saved = { ...saved, state: 'disabled' };
        return reply(200, saved);
      }
      if (path === 'lineup/update' && saved.state === 'published') {
        if (body.configRevision !== saved.configRevision || body.scopeEpoch !== saved.scopeEpoch) return reply(409, fail('lineup_revision_conflict'));
        saved = { ...saved, configRevision: ids.updatedRevision };
        return reply(200, saved);
      }
      if (path === 'lineup/index-status') return reply(200, indexFailed ? { state: 'index_failed' } : { state: 'ready', items: 5 });
      if (path === 'lineup/schedule-status') return reply(200, indexFailed ? { state: 'index_required' } : { state: 'prepared', channels: 1 });
      if (path === 'guide' && saved.state === 'published') {
        return reply(200, guidePage(body));
      }
      if (path === 'pairing/approve') {
        if (pauseApproval) { approvalEntered?.(); await pauseApproval; }
        return providerVerified ? reply(200, { state: 'approved' }) : reply(403, fail('provider_access_unverified'));
      }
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
  await page.goto(origin + '/plex-tuner.html' + (approvalFragment || ''));
  if (!signInOnPage) await page.evaluate(({ kind, snapshot, proof, accountProof, link }) => {
    // Only the page's existing signed-in state is simulated. The Settings
    // route, markup, keyboard handling and networking run from the real tuner.
    mediaBackend = kind;
    plexConnected = true;
    if (snapshot) capturePlexLineupDraft = async () => snapshot;
    if (accountProof) sessionStorage.setItem('plex90_user_token', accountProof);
    if (proof) {
      sessionStorage.setItem('plex90_user_token', proof);
      localStorage.setItem('nostalgex_published_lineup', '1');
    }
    if (link) updateConfigPlexStatus();
    else if (!proof) showConfig();
  }, { kind: backend, snapshot: draft, proof: viewerProof, accountProof: plexProof, link: Boolean(approvalFragment) });
  if (!viewerProof && !approvalFragment && !signInOnPage) await page.getByRole('tab', { name: /servers & accounts/i }).last().click();
  return { context, page, paths, errors, providerReady: value => { providerVerified = value; },
    ids,
    indexReady: () => { indexFailed = false; },
    failApproval: (status, code) => { approvalFailure = { status, code }; },
    failGuide: code => { guideFailure = code; },
    busyNextContinuation: () => { busyContinuation = true; },
    limitNextEdit: () => { rateLimitEdit = true; },
    expireViewer: () => { viewerToken = editorToken = undefined; },
    expireSession: () => { authenticated = false; }, holdApproval(wait, entered) { pauseApproval = wait; approvalEntered = entered; } };
}

try {
  const phoneOrigin = 'http://192.168.40.2:8080';
  const setup = await fixture({ origin: phoneOrigin, ownerState: 'claimable', plexProof: 'fixture-plex-owner' });
  const claim = setup.page.getByRole('button', { name: 'MAKE THIS PLEX ACCOUNT THE OWNER', exact: true });
  await claim.waitFor();
  equal(setup.paths.find(row => row.path === 'session/plex').headers.authorization, undefined);
  equal(await setup.page.getByLabel('Server administrator key').isHidden(), true);
  await claim.click();
  await setup.page.getByRole('button', { name: 'APPROVE TV', exact: true }).waitFor();
  equal(setup.paths.find(row => row.path === 'session/plex/claim').headers.authorization, 'Bearer fixture-plex-owner');
  await setup.context.close();

  const phoneOwner = await fixture({ origin: phoneOrigin, ownerState: 'linked', plexProof: 'fixture-plex-owner' });
  await phoneOwner.page.getByRole('button', { name: 'APPROVE TV', exact: true }).waitFor();
  equal(phoneOwner.paths.filter(row => row.path === 'session/plex').map(row => row.headers.authorization),
    [undefined, 'Bearer fixture-plex-owner']);
  await phoneOwner.page.getByLabel('TV approval code').fill('ABCD2345');
  await phoneOwner.page.getByRole('button', { name: 'APPROVE TV', exact: true }).click();
  await phoneOwner.page.getByText('Device approved. Continue on the TV.').waitFor();
  equal(phoneOwner.paths.find(row => row.path === 'pairing/approve').body, { userCode: 'ABCD-2345' });
  const logout = phoneOwner.page.waitForResponse(res => res.url().endsWith('/admin/session') && res.request().method() === 'DELETE');
  await phoneOwner.page.evaluate(() => signOut());
  equal((await logout).status(), 200);
  await phoneOwner.context.close();

  const otherAccount = await fixture({ origin: phoneOrigin, ownerState: 'linked', plexProof: 'fixture-other-account' });
  await otherAccount.page.getByText('This Plex sign-in could not be verified as the server owner.').waitFor();
  equal(await otherAccount.page.getByRole('button', { name: 'APPROVE TV', exact: true }).isHidden(), true);
  await otherAccount.context.close();

  const migrate = await fixture({ origin: phoneOrigin, ownerState: 'unlinked', plexProof: 'fixture-plex-owner' });
  await migrate.page.getByLabel('Server administrator key').fill(fixtureKey);
  await migrate.page.getByLabel('Server administrator key').press('Enter');
  await migrate.page.getByRole('button', { name: 'MAKE THIS PLEX ACCOUNT THE OWNER', exact: true }).click();
  await migrate.page.getByRole('button', { name: 'APPROVE TV', exact: true }).waitFor();
  equal(migrate.paths.find(row => row.path === 'session/plex/link').headers['x-nostalgex-csrf'], csrf);
  await migrate.context.close();

  const { context, page, paths, errors, providerReady, expireSession, holdApproval, failApproval } = await fixture();
  await page.waitForFunction(() => bundles.some(b => b.id === 'telly'));
  equal(await page.evaluate(() => readLineupDraftPolicy().catalogVersion),
    JSON.parse(await readFile(resolve(root, 'channels.json'), 'utf8')).version);
  equal(await page.evaluate(() => {
    const before = new Set(enabledBundleIDs);
    try {
      enabledBundleIDs.add('telly');
      applyBundleFilter();
      return readLineupDraftPolicy().channels.some(ch => ch.id === 433 && ch.stock);
    } finally {
      enabledBundleIDs = before;
      applyBundleFilter();
    }
  }), true);
  const panel = page.locator('#cfg-device-pairing');
  await panel.waitFor(); checks++;
  equal(await panel.locator('.config-section-label').textContent(), 'SERVER SYNC');
  equal(await panel.locator('[aria-expanded]').count(), 0);
  const keyInput = panel.getByLabel('Server administrator key');
  await keyInput.waitFor();
  const keyHelp = panel.locator('#cfg-pair-secret-help');
  equal(await keyInput.getAttribute('aria-describedby'), 'cfg-pair-secret-help');
  equal(await keyHelp.isVisible(), true);
  equal(await keyHelp.locator('code').textContent(), '/var/lib/nostalgex/admin-output/administrator.secret');
  await keyInput.fill(fixtureKey);
  await keyInput.press('Enter');
  const input = panel.getByLabel('TV approval code');
  await input.waitFor();
  equal(await keyHelp.isVisible(), false);
  equal(await panel.getByText(/while this browser is closed/).isVisible(), true);
  equal(await keyInput.inputValue(), '');
  const openCode = 'abcd-3456';
  const feedback = panel.locator('[data-pair-approval-message]');
  const approvalSpinner = panel.locator('[data-pair-approval-spinner]');
  await input.fill('wrong');
  await input.press('Enter');
  equal(await feedback.textContent(), 'Enter the complete 8- or 32-character code shown on the TV.');
  equal(paths.some(row => row.path === 'pairing/approve'), false);
  providerReady(false);
  await input.fill(openCode);
  await input.press('Enter');
  const approve = panel.getByRole('button', { name: 'APPROVE' });
  await panel.getByText('Finish connecting the TV, then try approval again.').waitFor();
  equal(await input.inputValue(), openCode);
  equal(await approvalSpinner.isHidden(), true);
  equal(await panel.getByRole('button', { name: /^(review|deny)$/i }).count(), 0);
  providerReady(true);
  let started, complete;
  const requestStarted = new Promise(done => { started = done; });
  const requestPending = new Promise(done => { complete = done; });
  holdApproval(requestPending, started);
  await approve.click();
  await requestStarted;
  equal(await approvalSpinner.isVisible(), true);
  equal(await approve.isDisabled(), true);
  equal(await feedback.textContent(), 'Checking the TV code and approving the device…');
  complete();
  await panel.getByText('Device approved. Continue on the TV.').waitFor();
  equal(await approvalSpinner.isHidden(), true);
  equal(await input.inputValue(), '');
  equal(paths.filter(row => row.path.startsWith('pairing/')).map(row => row.path), ['pairing/approve', 'pairing/approve']);
  equal(paths.find(row => row.path === 'pairing/approve').body, { userCode: 'ABCD-3456' });
  equal(paths.find(row => row.path === 'pairing/approve').headers['x-nostalgex-csrf'], csrf);
  equal(paths.every(row => row.method === 'POST' && row.search === '' && row.headers.origin === base), true);
  equal(await page.evaluate(key => [...Object.values(localStorage), ...Object.values(sessionStorage)].some(value => value.includes(key)), fixtureKey), false);
  failApproval(409, 'already_decided');
  await input.fill(openCode);
  await input.press('Enter');
  await panel.getByText('A decision was already recorded for this code. Check the TV.').waitFor(); checks++;
  failApproval(429, 'too_many_attempts');
  await input.press('Enter');
  await panel.getByText('Server Sync is busy. Retrying approval in 1 second…').waitFor();
  equal(await approve.isDisabled(), true);
  await panel.getByText('Device approved. Continue on the TV.').waitFor();
  equal(paths.filter(row => row.path === 'pairing/approve').length, 5);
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
  const restoredCode = pair.getByLabel('TV approval code');
  await restoredCode.fill(openCode);
  await restoredCode.press('Enter');
  await pair.getByText('Device approved. Continue on the TV.').waitFor();
  equal(restored.paths.some(row => row.path === 'session'), false);
  let entered, release;
  const waiting = new Promise(done => { entered = done; });
  const pending = new Promise(done => { release = done; });
  restored.holdApproval(pending, entered);
  await restoredCode.fill(openCode);
  await restoredCode.press('Enter');
  await waiting;
  await restored.page.evaluate(() => switchConfigTab('general'));
  release();
  equal(await pair.isHidden(), true);
  equal(await pair.getByLabel('TV approval code').inputValue(), '');
  equal(await pair.locator('[data-pair-approval-message]').textContent(), '');
  await restored.context.close();

  for (const settings of [{ selfhost: false }, { backend: 'jellyfin' }, { available: false }]) {
    const fresh = await fixture(settings);
    equal(await fresh.page.locator('#cfg-device-pairing').isHidden(), true);
    assert.equal(fresh.paths.length, settings.available === false ? 1 : 0,
      `Unexpected pairing requests in ${JSON.stringify(settings)}`); checks++;
    equal(fresh.errors, []);
    await fresh.context.close();
  }

  const draft = { schemaVersion: 1, providerKind: 'plex', sources: [{ providerServerId: 'fixture-plex', libraryIds: ['1'] }],
    lineup: { catalogVersion: 1, channels: [], enabledBundleIds: [], enabledFranchiseIds: [], disabledFranchiseIds: [],
      collections: [], schedule: { timezone: 'UTC', episodeOrder: 'classic', watershed: false } } };
  const local = await fixture({ origin: 'http://tuner-fixture.example', draft, indexFailed: true });
  const localPanel = local.page.locator('#cfg-device-pairing');
  await localPanel.getByLabel('Server administrator key').fill(fixtureKey);
  const signIn = localPanel.getByRole('button', { name: 'SIGN IN' });
  equal(await signIn.isEnabled(), true);
  equal(await localPanel.getByRole('checkbox').count(), 0);
  await signIn.click();
  const allow = localPanel.getByRole('button', { name: 'ALLOW SYNC' });
  await allow.waitFor();
  await local.page.setViewportSize({ width: 420, height: 800 });
  equal(await allow.isVisible(), true);
  await local.page.setViewportSize({ width: 1280, height: 720 });
  const localCode = localPanel.getByLabel('TV approval code');
  await localCode.fill('ab12'.repeat(8));
  await localCode.press('Enter');
  await localPanel.getByText(/when this server has a published lineup/).waitFor();
  equal(local.paths.some(row => row.path === 'roku/invite' || row.path === 'pairing/approve'), false);
  await localCode.fill(openCode);
  await localPanel.getByRole('button', { name: 'APPROVE' }).click();
  await localPanel.getByText('Device approved. Continue on the TV.').waitFor();
  equal(local.paths.find(row => row.path === 'pairing/approve').body, { userCode: 'ABCD-3456' });
  await allow.click();
  await local.page.waitForURL('https://app.plex.tv/auth**');
  const returned = new URLSearchParams(new URL(local.page.url()).hash.slice(2)).get('forwardUrl');
  equal(returned, 'http://tuner-fixture.example/plex-tuner.html#sync-plex-return');
  equal(local.context.pages().length, 1);
  equal(local.paths.find(row => row.path === 'lineup/stage').body, { expectedRevision: null, draft });
  equal(local.paths.find(row => row.path === 'lineup/consent/start').body, { draftId: local.ids.draftId, allowLanHttp: false });
  await local.page.goto(returned);
  await local.page.evaluate(snapshot => {
    plexConnected = true;
    capturePlexLineupDraft = async () => snapshot;
    const { collections, ...lineup } = snapshot.lineup;
    readLineupDraftPolicy = () => ({ ...lineup, enabledCollectionKeys: [] });
    globalThis.fixtureTunes = [];
    playCurrentItem = (item, channel) => fixtureTunes.push({
      title: item.title, channel: channel.id, offset: item.offsetSeconds, server: item.serverID, key: item.ratingKey,
    });
    updateConfigPlexStatus();
  }, draft);
  await localPanel.getByText('Waiting for Plex approval…').waitFor();
  equal(await localPanel.locator('[data-pair-spinner]').isVisible(), true);
  equal(await localPanel.getByRole('button', { name: /check plex approval|verify and save|check status/i }).count(), 0);
  const retry = localPanel.getByRole('button', { name: 'RETRY' });
  await retry.waitFor({ timeout: 15000 });
  equal(await localPanel.getByText('The Nostalgex server could not resolve any address Plex provided. Retry to check again.').isVisible(), true);
  equal(await localPanel.locator('[data-pair-spinner]').isHidden(), true);
  equal(local.paths.some(row => row.path === 'lineup/publish'), false);
  await retry.click();
  await localPanel.getByText('Library indexing was interrupted. The server will retry automatically.').waitFor();
  equal(await localPanel.getByRole('button', { name: 'RETRY', exact: true }).isHidden(), true);
  local.indexReady();
  await localPanel.getByText('The shared guide is ready on this server.').waitFor({ timeout: 20000 });
  equal(local.paths.filter(row => row.path === 'lineup/consent/poll').length, 2);
  equal(local.paths.filter(row => row.path === 'lineup/consent/verify').length, 2);
  const grid = local.page.locator('#grid-body');
  await grid.getByText('Live <Fixture>', { exact: true }).waitFor({ state: 'attached' });
  equal(await localPanel.getByRole('button', { name: /view shared guide|use standalone/i }).count(), 0);
  const request = local.paths.find(row => row.path === 'guide');
  equal(request.body.toSec - request.body.fromSec, 10800);
  equal(request.headers.authorization, undefined);
  equal(request.headers['x-nostalgex-csrf'], csrf);
  equal(await grid.locator('[data-channel-id="70012"] .grid-ch-num').textContent(), '12');
  const [tuned] = await local.page.evaluate(() => fixtureTunes);
  equal({ title: tuned.title, channel: tuned.channel, server: tuned.server, key: tuned.key },
    { title: 'Live <Fixture>', channel: 70012, server: 'fixture-plex', key: '42' });
  equal(tuned.offset >= 30 && tuned.offset < 32, true);
  await grid.getByText('The next program', { exact: true }).waitFor({ state: 'attached' });
  equal(local.paths.filter(row => row.path === 'guide').at(-1).body, { ...request.body, cursor: 'fixture-cursor' });
  await local.page.evaluate(() => { toggleChannel(0); toggleChannel(0); });
  await grid.getByText('Updated program', { exact: true }).waitFor({ state: 'attached' });
  const updates = local.paths.filter(row => row.path === 'lineup/update');
  equal(updates.length, 1);
  equal(updates[0].body, { configRevision: local.ids.configRevision, scopeEpoch: local.ids.scopeEpoch, draft });
  await local.page.evaluate(() => { fetchPlexLibrary = async () => {}; });
  await localPanel.getByRole('button', { name: 'DISABLE SYNC' }).click();
  await allow.waitFor();
  await grid.getByText('Updated program', { exact: true }).waitFor({ state: 'detached' });
  equal(await local.page.evaluate(() => localStorage.getItem('nostalgex_published_lineup')), null);
  equal(local.paths.find(row => row.path === 'lineup/publish').body, { requestId: local.ids.requestId, confirm: true });
  equal(local.paths.find(row => row.path === 'lineup/disable').body,
    { configRevision: local.ids.updatedRevision, scopeEpoch: local.ids.scopeEpoch, confirm: true });
  equal(new URL(local.page.url()).hash, '');
  equal(local.errors, []);
  await local.context.close();
  const publishedDraft = { ...draft, lineup: {
    catalogVersion: draft.lineup.catalogVersion,
    enabledBundleIds: ['nostalgex'], enabledFranchiseIds: [], disabledFranchiseIds: [], collections: [],
    schedule: { timezone: 'UTC', episodeOrder: 'classic', watershed: false },
    channels: [{ id: 70012, number: 12, name: 'Published channel', colorHex: '#FF00FF', minItems: 1,
      stock: false, enabled: true, category: 'general', rules: {} }],
  } };
  const httpOrigin = 'http://192.168.40.2:8080';
  const phoneEditor = await fixture({ origin: httpOrigin, lanViewer: true, publishedDraft, viewerProof: 'fixture-phone-owner' });
  await phoneEditor.page.setViewportSize({ width: 390, height: 844 });
  equal(await phoneEditor.page.evaluate(async () => {
    plexToken = 'fixture-phone-owner';
    selectedServers = [{ machineIdentifier: 'fixture-plex' }];
    setLibraryPickOwed(false);
    switchChannel = () => {};
    globalThis.fixtureLibraryReads = 0;
    readLibraryListings = async () => {
      fixtureLibraryReads++;
      return [{ providerServerId: 'fixture-plex', selectionId: 'fixture-plex', rows: null }];
    };
    return restoreSharedGuide();
  }), true);
  await phoneEditor.page.waitForFunction(revision => sharedTuner.editRevision === revision, phoneEditor.ids.configRevision);
  await phoneEditor.page.evaluate(() => toggleWatershed());
  await phoneEditor.page.waitForFunction(() => sharedTuner.editVersion === sharedTuner.publishedEditVersion || sharedTuner.editBlocked);
  equal(await phoneEditor.page.evaluate(() => sharedTuner.editMessage), '');
  equal(await phoneEditor.page.evaluate(() => fixtureLibraryReads), 0);
  const phoneUpdate = phoneEditor.paths.find(row => row.path === 'lineup/update');
  equal(phoneUpdate.body.draft.sources, publishedDraft.sources);
  equal(phoneUpdate.body.draft.lineup.schedule.watershed, true);
  equal(phoneEditor.errors, []);
  await phoneEditor.context.close();
  const franchises = await fixture({ origin: httpOrigin, lanViewer: true, guideFranchises: true, viewerProof: 'fixture-franchise-owner',
    publishedDraft: { ...publishedDraft, lineup: { ...publishedDraft.lineup, enabledBundleIds: ['nostalgex', 'franchises'],
      collections: [{ providerServerId: 'fixture-plex', collectionId: '52' }] } } });
  equal(await franchises.page.evaluate(async () => {
    plexToken = 'fixture-franchise-owner';
    selectedServers = [{ machineIdentifier: 'fixture-plex' }];
    setLibraryPickOwed(false);
    switchChannel = () => {};
    return restoreSharedGuide();
  }), true);
  await franchises.page.waitForFunction(revision => sharedTuner.snapshot && sharedTuner.editRevision === revision, franchises.ids.configRevision);
  equal(await franchises.page.evaluate(() => {
    const entries = guidePackageEntries();
    return [entries.find(entry => entry.id === 'franchises')?.ids.includes(71110),
      entries.find(entry => entry.id === 'collections-custom')?.ids.includes(71210)];
  }), [true, true]);
  await franchises.page.evaluate(() => showChannelsPage('list'));
  equal(await franchises.page.locator('#channels-list-rows .chan-link-value').allTextContents(),
    ['1 ON', '2 ON AIR', '1 ON', 'NOT SET']);
  await franchises.page.evaluate(() => showChannelsPage('franchises'));
  const franchiseRows = franchises.page.locator('#franchise-list .bundle-row');
  equal((await franchiseRows.first().textContent()).includes('CHANNELS ON AIR'), true);
  const classic = franchiseRows.filter({ hasText: 'STAR WARS' });
  const discovered = franchiseRows.filter({ hasText: 'Found Franchise' });
  equal(await classic.locator('.toggle-switch.on').count(), 1);
  equal((await classic.textContent()).includes('CH 300'), true);
  equal((await discovered.textContent()).includes('CH 310'), true);
  await classic.evaluate(row => row.click());
  equal(await classic.locator('.toggle-switch.on').count(), 0);
  await franchises.page.waitForFunction(() => sharedTuner.publishedEditVersion === 1);
  equal(franchises.paths.find(row => row.path === 'lineup/update').body.draft.lineup.disabledFranchiseIds, ['dict:STAR WARS']);
  await franchises.page.evaluate(() => showChannelsPage('collections'));
  equal(await franchises.page.locator('#collections-status').textContent(), 'Collection selection is available in standalone mode.');
  equal(franchises.errors, []);
  await franchises.context.close();
  const httpApproval = '0123456789ABCDEF0123456789ABCDEF';
  const scanned = await fixture({ origin: httpOrigin, httpOrigin, publishedDraft, ownerState: 'linked', plexProof: 'fixture-plex-owner',
    approvalFragment: '#approve-tv=' + httpApproval });
  const approvalPaths = ({ path }) => ['pairing/approve', 'roku/invite'].includes(path);
  const scannedCode = scanned.page.getByLabel('TV approval code');
  await scannedCode.waitFor();
  equal(await scannedCode.inputValue(), '0123-4567-89AB-CDEF-0123-4567-89AB-CDEF');
  equal(new URL(scanned.page.url()).hash, '');
  equal(scanned.paths.filter(approvalPaths), []);
  await scanned.page.getByRole('button', { name: 'APPROVE TV', exact: true }).click();
  await scanned.page.getByText('Setup code accepted.', { exact: false }).waitFor();
  equal(scanned.paths.filter(approvalPaths).map(row => row.body), [{ code: httpApproval.toLowerCase() }]);
  await scanned.page.evaluate(() => { location.hash = '#approve-tv=WXYZ6789'; });
  await scanned.page.waitForFunction(() => document.querySelector('#cfg-pair-code').value === 'WXYZ-6789');
  equal(scanned.paths.filter(approvalPaths).length, 1);
  await scanned.context.close();

  const afterSignIn = await fixture({ publishedDraft, ownerState: 'linked', viewerProof: 'fixture-plex-owner', signInOnPage: true,
    approvalFragment: '#approve-tv=ABCD2345' });
  equal(new URL(afterSignIn.page.url()).hash, '');
  equal(afterSignIn.paths.filter(approvalPaths), []);
  await afterSignIn.page.getByRole('button', { name: 'CONNECT WITH PLEX', exact: true }).first().click();
  const afterSignInCode = afterSignIn.page.getByLabel('TV approval code');
  await afterSignInCode.waitFor();
  equal(await afterSignInCode.inputValue(), 'ABCD-2345');
  equal(afterSignIn.paths.filter(approvalPaths), []);
  await afterSignIn.page.getByRole('button', { name: 'APPROVE TV', exact: true }).click();
  await afterSignIn.page.getByText('Device approved. Continue on the TV.').waitFor();
  equal(afterSignIn.paths.filter(approvalPaths).map(row => row.body), [{ userCode: 'ABCD-2345' }]);
  await afterSignIn.context.close();

  const malformed = await fixture({ ownerState: 'linked', plexProof: 'fixture-plex-owner', approvalFragment: '#approve-tv=ABCD2345&extra=1' });
  equal(new URL(malformed.page.url()).hash, '');
  equal(await malformed.page.getByLabel('TV approval code').isHidden(), true);
  equal(malformed.paths.filter(approvalPaths), []);
  await malformed.context.close();

  const wrongAccount = await fixture({ ownerState: 'linked', plexProof: 'fixture-other-account', approvalFragment: '#approve-tv=ABCD2345' });
  await wrongAccount.page.getByText('This Plex sign-in could not be verified as the server owner.').waitFor();
  equal(await wrongAccount.page.getByLabel('TV approval code').isHidden(), true);
  equal(wrongAccount.paths.filter(approvalPaths), []);
  await wrongAccount.context.close();

  const deniedHttp = await fixture({ origin: 'http://tuner-fixture.example', adminHttpBlocked: true });
  await deniedHttp.page.getByText(/Server Sync over HTTP is unavailable from this network.*localhost web address on the Docker host/).waitFor();
  equal(await deniedHttp.page.locator('#cfg-pair-secret').isHidden(), true);
  equal(deniedHttp.paths.map(row => row.path), ['lineup/current']);
  await deniedHttp.context.close();
  const locked = await fixture({ publishedDraft, origin: 'http://tuner-fixture.example', httpOrigin });
  equal(await locked.page.evaluate(async () => {
    sessionStorage.setItem('plex90_user_token', 'fixture-plex-account');
    const restored = await restoreSharedGuide();
    sessionStorage.removeItem('plex90_user_token');
    return restored;
  }), false);
  equal(locked.paths.filter(row => row.path === 'guide-session').map(row => row.headers.authorization), [undefined]);
  await locked.page.evaluate(() => {
    hideConfig();
    showSharedGuide();
  });
  const recovery = locked.page.getByRole('button', { name: 'Open Server Sync Settings' });
  await recovery.waitFor();
  await locked.page.locator('#grid-body .grid-row[data-channel-id]').first().waitFor({ state: 'detached' });
  await recovery.click();
  equal(await locked.page.locator('#rail-server').getAttribute('aria-selected'), 'true');
  const recoveryPanel = locked.page.locator('#cfg-device-pairing');
  await recoveryPanel.getByLabel('Server administrator key').fill(fixtureKey);
  await recoveryPanel.getByRole('button', { name: 'SIGN IN' }).click();
  await locked.page.locator('#grid-body').getByText('Live <Fixture>', { exact: true }).waitFor({ state: 'attached' });
  equal(await recoveryPanel.getByLabel('TV approval code').count(), 1);
  await recoveryPanel.getByLabel('TV approval code').fill('ab12'.repeat(8));
  await recoveryPanel.getByRole('button', { name: 'APPROVE TV' }).click();
  await recoveryPanel.getByText(/Setup code accepted/).waitFor();
  equal(locked.paths.find(row => row.path === 'roku/invite').body, { code: 'ab12'.repeat(8) });
  equal(await recovery.isHidden(), true);
  equal(locked.errors, []);
  await locked.context.close();
  const viewerProof = 'fixture-plex-account';
  const lan = await fixture({ publishedDraft, viewerProof, origin: 'http://tuner-fixture.example', lanViewer: true });
  await lan.page.evaluate(async () => {
    maybeChooseLibraries = async () => { throw new Error('Shared guide opened the standalone library picker'); };
    await fetchPlexLibrary();
  });
  await lan.page.locator('#grid-body').getByText('Live <Fixture>', { exact: true }).waitFor({ state: 'attached' });
  equal(lan.paths.filter(row => row.path === 'guide-session').map(row => row.headers.authorization), [undefined, 'Bearer ' + viewerProof]);
  equal(lan.paths.some(row => row.path === 'session' || row.path === 'lineup/current'), false);
  equal(lan.errors, []);
  await lan.context.close();
  const multi = await fixture({ publishedDraft, viewerProof, origin: 'http://tuner-fixture.example', lanViewer: true });
  await multi.context.route('https://plex.tv/api/v2/resources?**', route => route.fulfill({ json: [
    { name: 'Unrelated Plex', provides: 'server', clientIdentifier: 'other-plex', owned: true, connections: [{ uri: 'https://other-plex.fixture.example' }] },
    { name: 'Published Plex', provides: 'server', clientIdentifier: 'fixture-plex', owned: true, connections: [{ uri: 'https://shared-plex.fixture.example' }] },
  ] }));
  const selectedSources = await multi.page.evaluate(async proof => {
    plexToken = proof;
    findWorkingConnection = async server => server.connections[0];
    switchChannel = () => {};
    await discoverServers();
    return selectedServers.map(server => server.machineIdentifier);
  }, viewerProof);
  equal(selectedSources, ['fixture-plex']);
  equal(await multi.page.locator('#server-picker').isHidden(), true);
  await multi.page.locator('#grid-body').getByText('Live <Fixture>', { exact: true }).waitFor({ state: 'attached' });
  equal(multi.errors, []);
  await multi.context.close();
  const viewer = await fixture({ slowStart: true, publishedDraft, viewerProof, origin: 'http://localhost:8081', guideChannelId: 1, guideShowKey: '43' });
  await viewer.context.route('https://shared-plex.fixture.example/photo/**', route => {
    const url = new URL(route.request().url());
    if (url.searchParams.get('url') !== '/library/metadata/43/thumb' ||
        url.searchParams.get('X-Plex-Token') !== 'shared-token') return route.abort();
    return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="3"><rect width="2" height="3" fill="blue"/></svg>' });
  });
  await viewer.page.evaluate(() => {
    // The playback fixture above exercises tuning. Here the Plex data is only artwork.
    switchChannel = () => {};
    plexServerUrl = 'https://first-plex.fixture.example';
    plexToken = 'first-token';
    selectedServers = [
      { machineIdentifier: 'first-plex', url: plexServerUrl, token: plexToken },
      { machineIdentifier: 'fixture-plex', url: 'https://shared-plex.fixture.example', token: 'shared-token' },
    ];
  });
  equal(await viewer.page.evaluate(() => restoreSharedGuide()), true);
  await viewer.page.locator('#grid-body').getByText('Live <Fixture>', { exact: true }).waitFor({ state: 'attached' });
  await viewer.page.locator('#grid-body').getByText('The next program', { exact: true }).waitFor({ state: 'attached' });
  equal(await viewer.page.getByRole('button', { name: 'Open Server Sync Settings' }).count(), 0);
  equal(await viewer.page.evaluate(() => {
    const item = sharedTuner.snapshot.channels[0]._manifestBlocks[0].item;
    return [item.videoCodec, item.audioCodec];
  }), ['hevc', 'eac3']);
  equal(viewer.paths.filter(row => row.path === 'guide').map(row => row.body.cursor),
    [undefined, undefined, 'fixture-cursor', 'fixture-cursor']);
  const beforeRefresh = viewer.paths.filter(row => row.path === 'guide').length;
  equal(await viewer.page.evaluate(async () => {
    const { channels, expiresAt } = sharedTuner.snapshot;
    await refreshSharedGuide(sharedTuner);
    return sharedTuner.snapshot.channels === channels && sharedTuner.snapshot.expiresAt > expiresAt;
  }), true);
  equal(viewer.paths.filter(row => row.path === 'guide').slice(beforeRefresh).map(row => row.body.ifCacheTag), ['a'.repeat(43)]);
  for (const code of ['guide_busy', 'guide_verification_pending', 'guide_unavailable']) {
    viewer.failGuide(code);
    await viewer.page.evaluate(() => refreshSharedGuide(sharedTuner));
    equal(await viewer.page.locator('#guide-source').textContent(),
      code === 'guide_unavailable' ? 'Waiting for the updated shared guide…' : 'Shared TV guide');
    equal(await viewer.page.locator('#grid-body').getByText('Live <Fixture>', { exact: true }).count(), 1);
  }
  viewer.failGuide(undefined);
  viewer.expireViewer();
  await viewer.page.evaluate(() => refreshSharedGuide(sharedTuner));
  equal(viewer.paths.filter(row => row.path === 'guide-session').map(row => row.headers.authorization),
    ['Bearer ' + viewerProof, 'Bearer ' + viewerProof]);
  equal(viewer.paths.filter(row => row.path === 'guide').every(row =>
    row.headers.authorization?.startsWith('Bearer nx_viewer_') && !row.headers.cookie && !row.headers['x-nostalgex-csrf']), true);
  equal(await viewer.page.locator('#grid-body').getByText('Live <Fixture>', { exact: true }).count(), 1);
  const displays = await viewer.page.evaluate(() => {
    const item = sharedTuner.snapshot.channels[0].schedule[0];
    setInfoPoster(item);
    const src = document.getElementById('info-poster').getAttribute('src');
    const bundle = { id: 'nostalgex', name: 'Nostalgex', channelIDs: [1, 2] };
    const row = bundleRowElement(bundle, 0);
    return { src, playbackKey: item.ratingKey, count: row.textContent.replace(/\s+/g, ' ').trim(),
      missing: row.querySelector('.chan-amber')?.textContent || '',
      withoutPoster: infoPosterUrls({ ...item, showKey: undefined }),
      unrelated: infoPosterUrls({ ...item, serverID: 'other-server' }) };
  });
  const image = new URL(displays.src);
  equal(image.origin, 'https://shared-plex.fixture.example');
  equal(image.searchParams.get('url'), '/library/metadata/43/thumb');
  equal(image.searchParams.get('X-Plex-Token'), 'shared-token');
  equal(displays.playbackKey, '42');
  equal(displays.withoutPoster, []);
  await viewer.page.waitForFunction(() => document.getElementById('info-poster').naturalWidth === 2);
  equal(displays.unrelated, []);
  equal(displays.count.includes('1/2 CHANNELS ON AIR'), true);
  equal(displays.missing, '');
  await viewer.page.waitForFunction(revision => sharedTuner.editRevision === revision, viewer.ids.configRevision);
  viewer.expireViewer();
  viewer.limitNextEdit();
  await viewer.page.evaluate(() => toggleWatershed());
  await viewer.page.getByText('Server Sync is busy. Retrying your lineup changes…').first().waitFor();
  equal(await viewer.page.evaluate(() => Boolean(sharedTuner.editTimer) && !sharedTuner.editBlocked), true);
  viewer.failGuide('guide_unavailable');
  await viewer.page.evaluate(() => {
    clearTimeout(sharedTuner.editTimer);
    return publishSharedLineupEdit(sharedTuner);
  });
  await viewer.page.locator('#guide-source').getByText('Lineup saved. Waiting for the updated shared guide…').waitFor();
  viewer.failGuide(undefined);
  viewer.busyNextContinuation();
  const beforeUpdatedGuide = viewer.paths.length;
  await viewer.page.evaluate(() => refreshSharedGuide(sharedTuner));
  equal(viewer.paths.slice(beforeUpdatedGuide).filter(row => row.path === 'guide').map(row => row.body.cursor),
    [undefined, 'fixture-cursor', 'fixture-cursor']);
  await viewer.page.locator('#grid-body').getByText('Updated program', { exact: true }).waitFor({ state: 'attached' });
  const editorRequests = viewer.paths.filter(row => ['lineup/editor', 'lineup/update'].includes(row.path));
  equal(editorRequests.every(row => row.headers.authorization?.startsWith('Bearer nx_editor_') &&
    !row.headers.cookie && !row.headers['x-nostalgex-csrf']), true);
  equal(editorRequests.filter(row => row.path === 'lineup/update').at(-1).body.draft.lineup.schedule.watershed, true);
  equal(viewer.paths.some(row => row.path.startsWith('session') || row.path === 'lineup/current'), false);
  equal(viewer.errors, []);
  await viewer.context.close();
  const attached = await fixture({ existingSession: true, publishedDraft, httpOrigin });
  await attached.page.waitForFunction(() => CHANNELS.some(ch => ch.id === 70012 && ch.name === 'Published channel'));
  const setupCode = attached.page.getByLabel('TV approval code');
  equal(await attached.page.locator('[data-pair-approval] input').count(), 1);
  equal(await attached.page.locator('[data-pair-invite]').count(), 0);
  await setupCode.fill('AB12-AB12-AB12-AB12-AB12-AB12-AB12-AB12');
  attached.failApproval(429, 'too_many_attempts');
  await attached.page.getByRole('button', { name: 'APPROVE TV' }).click();
  await attached.page.getByText(/Setup code accepted/).waitFor();
  const registration = attached.paths.find(row => row.path === 'roku/invite');
  equal(registration.headers['x-nostalgex-csrf'], csrf);
  equal(registration.body, { code: 'ab12'.repeat(8) });
  equal(await setupCode.inputValue(), '');
  await setupCode.fill('ab cd 3456');
  await setupCode.press('Enter');
  await attached.page.getByText('Device approved. Continue on the TV.').waitFor();
  equal(attached.paths.find(row => row.path === 'pairing/approve').body, { userCode: 'ABCD-3456' });
  equal(attached.paths.filter(row => row.path === 'roku/invite').map(row => row.body), [registration.body, registration.body]);
  equal(attached.paths.some(row => row.path === 'lineup/editor'), true);
  equal(attached.paths.some(row => row.path === 'lineup/update'), false);
  const legacy = await attached.page.evaluate(async () => {
    const before = selectedServers;
    const oldFetch = plexLibraryFetchForServer;
    try {
      selectedServers = [{ url: 'https://fixture.example', machineIdentifier: '' }];
      let probes = 0;
      plexLibraryFetchForServer = async path => {
        if (path !== '/identity') throw new Error('Unexpected request');
        probes++;
        return { MediaContainer: { machineIdentifier: 'fixture-plex' } };
      };
      return {
        mismatch: await selectedSharedPlexServer('different-plex') === null,
        matched: await selectedSharedPlexServer('fixture-plex') === selectedServers[0],
        probes,
      };
    } finally {
      selectedServers = before;
      plexLibraryFetchForServer = oldFetch;
    }
  });
  equal(legacy, { mismatch: true, matched: true, probes: 1 });
  equal(attached.errors, []);
  await attached.context.close();
  console.log(`pairing Settings browser smoke: ${checks} checks passed (${engine.name()}, direct approval, progress, session reuse and standalone gating)`);
} finally {
  await browser.close();
}
