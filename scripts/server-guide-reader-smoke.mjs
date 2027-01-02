#!/usr/bin/env node
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openChannelSchedule } from '../server/channel-schedule.mjs';
import { bootstrapAdministrator, openCredentialStore } from '../server/credentials.mjs';
import { scheduleItemKey } from '../server/schedule-item-key.mjs';
import { createGuideReader } from '../server/guide-reader.mjs';
import { createGuideHandler } from '../server/guide-http.mjs';
import { createBrowserGuideSessions } from '../server/browser-guide-sessions.mjs';
import { createAdminSessions } from '../server/admin-sessions.mjs';
import { createAdministratorAuthorizer } from '../server/admin-authorization.mjs';
import { createIngressPolicy } from '../server/ingress.mjs';
import { openLibraryIndex } from '../server/library-index.mjs';
import { plexGuidePlaybackReference } from '../server/plex-library-scan.mjs';

if (process.platform !== 'linux') {
  console.log('server guide reader smoke: NOT RUN (Linux storage/IPC target required)');
  process.exit(0);
}
const root = await mkdtemp(join(tmpdir(), 'nx-guide-'));
const dataDirectory = join(root, 'data'), tokenFile = join(root, 'administrator.key');
const catalog = JSON.parse(await readFile(new URL('../channels.json', import.meta.url), 'utf8'));
const seconds = value => Date.parse(value) / 1000;
let now = Date.parse('2025-11-03T04:55:00Z'), indexTime = now, confirmed = true;
const time = () => Math.floor(now / 1000);
const scope = { scopeEpoch: randomUUID(), configRevision: randomUUID() };
const grant = (providerServerId = 'source-one', libraryIds = ['1'], principalId = 'fixture-principal') =>
  ({ providerKind: 'plex', providerServerId, libraryIds, principalId });
const sources = [grant('source-one', ['1', '2']), grant('source-two')].map(grant => ({
  grant, serverUrl: 'https://fixture.example', allowLanHttp: false,
}));
const channel = (id, name, genre, type = 'movie') => ({ id, number: id, name, stock: false, enabled: true, minItems: 1, category: 'general',
  rules: { type, genres: { include: [genre] } } });
const draft = { providerKind: 'plex', lineup: { catalogVersion: catalog.version, collections: [], enabledFranchiseIds: [],
  schedule: { timezone: 'America/New_York', episodeOrder: 'classic', watershed: true },
  channels: [channel(70001, 'Shorts', 'Comedy'), channel(70002, 'Series', 'Drama', 'episode'),
    channel(70003, 'Late Features', 'Thriller')] } };
const item = (resource, libraryId, title, genre, duration, contentRating = 'PG', ratingKey = '1') => ({
  providerKind: 'plex', providerServerId: resource, libraryId, title, type: 'movie', genres: [genre],
  ratingKey, duration, contentRating, serverToken: 'fixture-media-secret', serverUrl: 'https://hidden.example',
});
const items = [
  { ...item('source-one', '1', 'Authorized Short', 'Comedy', 1), videoCodec: 'hevc', audioCodec: 'eac3' },
  item('source-one', '2', 'Restricted Short', 'Comedy', 1),
  item('source-two', '1', 'Other Server Short', 'Comedy', 1),
  { ...item('source-one', '1', 'Authorized Series', 'Drama', 80, 'PG', '2'), type: 'episode',
    showKey: '22', episodeTitle: 'Pilot', season: 1, episode: 1 },
  item('source-one', '1', 'Late Feature', 'Thriller', 80, 'R', '3'),
];
const canonical = {
  base: () => ({ ...scope }),
  status: () => ({ state: 'published', ...scope }),
  isVerifiedLineup: expected => confirmed && expected.scopeEpoch === scope.scopeEpoch && expected.configRevision === scope.configRevision,
  getVerifiedLineup: () => confirmed ? { ...scope, draft, verifiedUntil: time() + 90,
    consent: { accountToken: 'internal-account-secret', sources } } : null,
};
let store, index, schedule, server, pause, started, scans = 0, checks = 0;
const equal = (actual, expected) => { assert.deepEqual(actual, expected); checks++; };
const rejects = async (read, code) => { await assert.rejects(read, { code }); checks++; };
const request = (from, to, ...channelIds) => ({ fromSec: seconds(from), toSec: seconds(to), channelIds });
const dense = request('2025-11-03T01:00:00Z', '2025-11-03T03:30:00Z', 70001);
const automatic = { fromSec: dense.fromSec, toSec: dense.toSec };

try {
  const options = { dataDirectory, now: time };
  await bootstrapAdministrator({ ...options, tokenFile });
  const admin = (await readFile(tokenFile, 'utf8')).trim();
  store = await openCredentialStore(options);
  const issue = (grant, scopeEpoch = scope.scopeEpoch, grantValidUntil = time() + 120) =>
    store.issueVerifiedDevice({ deviceCode: randomBytes(32).toString('base64url'), label: 'Fixture TV',
      pairingExpiresAt: time() + 300, grant, scopeEpoch: scopeEpoch || undefined, grantValidUntil });
  const [first, second, other, legacy, old, invalidPrincipal] = await Promise.all([
    issue(grant()), issue(grant()), issue(grant('source-two')), issue(grant(), null),
    issue(grant(), randomUUID()), issue(grant('source-one', ['1'], 'other-principal')),
  ]);
  await store.close();
  store = await openCredentialStore(options);
  equal(store.getScopedDevice(first.token).scopeEpoch, scope.scopeEpoch);
  equal(store.getScopedDevice(legacy.token), null);

  index = await openLibraryIndex({ dataDirectory, canonical, scan: (_verified, { append }) => append(items), now: () => indexTime });
  await index.update();
  schedule = await openChannelSchedule({ dataDirectory, canonical, libraryIndex: index, now: () => now });
  await schedule.update();
  const libraryIndex = {
    async *readItems(scope) {
      scans++;
      yield* index.readItems(scope);
      started?.();
      await pause;
    },
  };
  let elapsed = 0;
  const guide = createGuideReader({ canonical, credentials: store, channelSchedule: schedule, libraryIndex,
    playbackReference: plexGuidePlaybackReference, now: () => now, elapsed: () => elapsed });
  equal(plexGuidePlaybackReference({ ...items[0], ratingKey: '../outside' }), null);
  for (const secret of [admin, 'invalid', legacy.token, old.token, invalidPrincipal.token]) {
    await rejects(() => guide(secret, dense), 'guide_access_required');
  }
  equal(scans, 0);
  await rejects(() => guide(first.token, { ...dense, toSec: dense.fromSec + 21601 }), 'invalid_guide_window');
  await rejects(() => guide(first.token, { ...dense, channelIds: Array.from({ length: 17 }, (_, i) => i + 1) }), 'invalid_guide_window');
  await rejects(() => guide(first.token, { ...dense, channelIds: [70001, 70001] }), 'invalid_guide_window');
  await rejects(() => guide(first.token, { ...dense, channelIds: Array(1) }), 'invalid_guide_window');
  const page = await guide(first.token, dense);
  equal(page.airings.length, 48);
  equal(page.airings.every(airing => airing.title === 'Authorized Short'), true);
  equal([page.airings[0].videoCodec, page.airings[0].audioCodec], ['hevc', 'eac3']);
  equal(page.airings[0].playback, { providerKind: 'plex', providerServerId: 'source-one', libraryId: '1',
    ratingKey: '1', metadataPath: '/library/metadata/1' });
  equal(page.validUntil, page.serverTimeSec + 60);
  equal(page.configRevision, scope.configRevision);
  const initialScans = scans;
  const unchanged = await guide(first.token, { ...dense, ifCacheTag: page.cacheTag });
  equal(unchanged, { configRevision: page.configRevision, generation: page.generation, fromSec: page.fromSec,
    toSec: page.toSec, serverTimeSec: page.serverTimeSec, validUntil: page.validUntil, cacheTag: page.cacheTag, unchanged: true });
  equal(scans, initialScans);
  now += 5000;
  const expectedGrant = store.getScopedDevice(first.token);
  const extendedGrant = time() + 240;
  await store.renewScopedGrant(first.token, expectedGrant, expectedGrant.grant, extendedGrant, () => true);
  equal(store.getScopedDevice(first.token).grantValidUntil, extendedGrant);
  const renewed = await guide(first.token, { ...dense, ifCacheTag: page.cacheTag });
  equal(renewed.unchanged, true);
  equal(renewed.validUntil, time() + 60);
  equal(scans, initialScans);
  equal((await guide(second.token, { ...dense, ifCacheTag: page.cacheTag })).unchanged, undefined);
  const narrowed = await issue(grant('source-one', ['1', '2']));
  const broadPage = await guide(narrowed.token, dense);
  equal(broadPage.airings.some(airing => airing.title === 'Restricted Short'), true);
  await store.updateVerifiedGrant(narrowed.deviceId, grant(), time() + 240);
  const narrowPage = await guide(narrowed.token, { ...dense, ifCacheTag: broadPage.cacheTag });
  equal(narrowPage.unchanged, undefined);
  equal(narrowPage.airings.every(airing => airing.title === 'Authorized Short'), true);
  equal((await guide(first.token, { ...dense, toSec: dense.toSec + 1, ifCacheTag: page.cacheTag })).unchanged, undefined);
  await rejects(() => guide(first.token, { ...dense, cursor: page.nextCursor, ifCacheTag: page.cacheTag }), 'invalid_guide_window');
  equal(JSON.stringify(page).match(/secret|https:|Restricted Short|Other Server Short|fixture-principal/), null);
  const remaining = await guide(first.token, { ...dense, cursor: page.nextCursor });
  equal(remaining.nextCursor, null);
  equal(remaining.airings.length > 0, true);
  equal(remaining.airings[0].startSec > page.airings.at(-1).startSec, true);
  const automaticPage = await guide(first.token, automatic);
  equal(automaticPage.airings, page.airings);
  equal((await guide(first.token, { ...automatic, cursor: automaticPage.nextCursor })).airings.slice(0, remaining.airings.length), remaining.airings);
  await rejects(() => guide(first.token, { ...automatic, cursor: page.nextCursor }), 'guide_cursor_stale');
  await rejects(() => guide(first.token, { ...dense, cursor: automaticPage.nextCursor }), 'guide_cursor_stale');
  const sampleWindow = schedule.openWindow(dense.fromSec, dense.toSec);
  const sampleAirings = [...sampleWindow.airings(new Set(dense.channelIds))];
  const firstAiring = sampleAirings.find(airing => airing.startSec === page.airings[0].startSec);
  // 960 distinct entries, 20 pages per browser. All pages retain the
  // caller's own cache tag and cursor even when the index work is shared.
  const lineup = Array.from({ length: 960 }, (_, i) => ({ ...items[0], ratingKey: String(i + 1) }));
  let passes = 0;
  const large = createGuideReader({ canonical, credentials: store, playbackReference: plexGuidePlaybackReference,
    now: () => now, elapsed: () => elapsed,
    libraryIndex: { async *readItems() { passes++; yield* lineup; } },
    channelSchedule: { openWindow: () => ({ ...sampleWindow, *airings() {
      for (const row of lineup) yield { ...firstAiring, ratingKey: scheduleItemKey(row) };
    } }) } });
  async function openBrowser(id) {
    const actor = { id, scopeEpoch: scope.scopeEpoch, principal: 'fixture-principal', expiresAt: time() + 120, isCurrent: () => true };
    const keys = [];
    let cursor, tag;
    do {
      const part = await large.forBrowser(actor, { ...dense, cursor });
      tag ??= part.cacheTag;
      assert.equal(part.cacheTag, tag);
      keys.push(...part.airings.map(row => row.playback.ratingKey));
      cursor = part.nextCursor;
    } while (cursor);
    equal(keys, lineup.map(row => row.ratingKey));
    return tag;
  }
  const [phoneTag, desktopTag] = await Promise.all([openBrowser('phone'), openBrowser('desktop')]);
  equal(phoneTag !== desktopTag, true);
  equal(passes, 2);
  await openBrowser('another');
  equal(passes, 2);
  elapsed += 60_000;
  await openBrowser('phone');
  equal(passes, 4);

  const manyChannelsGuide = createGuideReader({ canonical, credentials: store, libraryIndex,
    playbackReference: plexGuidePlaybackReference, now: () => now, channelSchedule: {
      openWindow: () => ({ ...sampleWindow, *airings(channelIds) {
        equal(channelIds, null);
        for (let offset = 0; offset < 55; offset++) {
          const id = firstAiring.channel.id + offset;
          yield { ...firstAiring, channel: { id, number: id, name: 'Fixture channel',
            bundle: { id: 'fixture', name: 'Fixture bundle' } } };
        }
      } }),
    } });
  const capped = await manyChannelsGuide(first.token, automatic);
  equal(capped.airings.map(airing => airing.channel.id), Array.from({ length: 16 }, (_, index) => 70001 + index));
  equal(capped.nextCursor, null);
  const complete = { ...automatic, allChannels: true };
  const firstBatch = await manyChannelsGuide(first.token, complete);
  const secondBatch = await manyChannelsGuide(first.token, { ...complete, cursor: firstBatch.nextCursor });
  equal(firstBatch.airings.length, 48);
  equal(secondBatch.airings.map(airing => airing.channel.id), Array.from({ length: 7 }, (_, index) => 70049 + index));
  equal(secondBatch.airings[0].channel.bundle, { id: 'fixture', name: 'Fixture bundle' });
  equal(secondBatch.nextCursor, null);
  await rejects(() => manyChannelsGuide(first.token, { ...automatic, cursor: firstBatch.nextCursor }), 'guide_cursor_stale');
  await rejects(() => manyChannelsGuide(first.token, { ...dense, allChannels: true }), 'invalid_guide_window');
  equal((await guide(other.token, dense)).airings.every(airing => airing.title === 'Other Server Short'), true);
  equal((await guide(second.token, dense)).airings, page.airings);
  await rejects(() => guide(second.token, { ...dense, cursor: page.nextCursor }), 'guide_cursor_stale');
  await rejects(() => guide(first.token, { ...dense, toSec: dense.toSec + 1, cursor: page.nextCursor }), 'guide_cursor_stale');
  const tampered = page.nextCursor.replace(/^\d+/, '49');
  await rejects(() => guide(first.token, { ...dense, cursor: tampered }), 'guide_cursor_stale');

  const beforePolicy = await guide(first.token, request('2025-11-03T00:00:00Z', '2025-11-03T02:00:00Z', 70003));
  equal(beforePolicy.airings, []);
  const afterPolicy = await guide(first.token, request('2025-11-03T01:50:00Z', '2025-11-03T02:15:00Z', 70003));
  equal(afterPolicy.airings.map(({ startSec, endSec }) => [startSec, endSec]),
    [[seconds('2025-11-03T02:00:00Z'), seconds('2025-11-03T03:20:00Z')]]);
  const overnight = request('2025-11-03T04:50:00Z', '2025-11-03T05:20:00Z', 70002);
  const overnightPage = await guide(first.token, overnight);
  const midnight = seconds('2025-11-03T05:00:00Z');
  equal(overnightPage.airings.every(row => !('videoCodec' in row) && !('audioCodec' in row)), true);
  equal(overnightPage.airings.some(block => block.startSec < midnight && block.endSec > midnight), true);
  equal(overnightPage.airings.every(block => block.endSec - block.startSec === 4800), true);
  equal(overnightPage.airings.every(({ type, showKey, playback }) =>
    type === 'episode' && showKey === '22' && playback.ratingKey === '2'), true);
  equal(page.airings[0].showKey, undefined);

  // Simultaneous starts share one scanner. Cache hits still bypass it.
  elapsed += 60_000;
  const beforeConcurrent = scans;
  const concurrent = await Promise.all([guide(first.token, dense), guide(second.token, dense)]);
  equal(scans, beforeConcurrent + 1);
  equal(concurrent[0].airings, concurrent[1].airings);
  equal(concurrent[0].cacheTag !== concurrent[1].cacheTag, true);
  const warm = await guide(second.token, dense);
  equal(warm.airings, concurrent[1].airings);
  equal(scans, beforeConcurrent + 1);
  async function duringRead(secret, change, expected) {
    elapsed += 60_000;
    const reached = new Promise(done => { started = done; });
    let resume;
    pause = new Promise(done => { resume = done; });
    const read = guide(secret, dense);
    const outcome = rejects(() => read, expected);
    try { await reached; await change(); }
    finally { started = pause = undefined; resume(); }
    await outcome;
  }
  // A fifth distinct lookup backs off, but a matching reader can still join.
  const busyReader = createGuideReader({ canonical, credentials: store, libraryIndex,
    playbackReference: plexGuidePlaybackReference, now: () => now, channelSchedule: {
      openWindow: from => ({ ...sampleWindow, generation: String(from), *airings() {
        yield firstAiring;
      } }),
    } });
  const inFlight = [1, 2, 3, 4].map(i => busyReader(first.token, { ...dense, fromSec: dense.fromSec - i }));
  await rejects(() => busyReader(first.token, dense), 'guide_busy');
  equal((await busyReader(second.token, { ...dense, fromSec: dense.fromSec - 1 })).airings.length, 1);
  await Promise.all(inFlight);
  let stillAllowed, otherSource;
  await duringRead(second.token, async () => {
    stillAllowed = guide(first.token, dense);
    otherSource = guide(other.token, dense);
    equal((await guide(first.token, { ...dense, ifCacheTag: page.cacheTag })).unchanged, true);
    await store.revokeDevice(admin, second.deviceId);
  }, 'guide_access_required');
  equal((await stillAllowed).airings, page.airings);
  equal((await otherSource).airings.every(row => row.title === 'Other Server Short'), true);
  await rejects(() => guide(second.token, dense), 'guide_access_required');
  await duringRead(first.token, () => { confirmed = false; }, 'guide_verification_pending');
  await rejects(() => guide(first.token, { ...dense, ifCacheTag: page.cacheTag }), 'guide_verification_pending');
  await rejects(() => guide(old.token, dense), 'guide_access_required');
  await rejects(() => guide(second.token, dense), 'guide_access_required');
  confirmed = true;
  await duringRead(first.token, async () => { indexTime += 86400000; await index.update(); }, 'guide_unavailable');
  await rejects(() => guide(first.token, dense), 'guide_unavailable');
  await schedule.update();
  await rejects(() => guide(first.token, { ...dense, cursor: page.nextCursor }), 'guide_cursor_stale');
  const beforeReplacement = scans;
  const replacement = await guide(first.token, dense);
  equal(scans, beforeReplacement + 1);
  equal(replacement.generation === page.generation, false);
  equal((await guide(first.token, { ...dense, ifCacheTag: page.cacheTag })).cacheTag, replacement.cacheTag);

  let handle;
  server = createServer((request, response) => handle(request, response));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const sessions = createAdminSessions({ credentials: store });
  const administratorAuthorization = createAdministratorAuthorizer({ credentials: store, sessions });
  const viewerOptions = { canonical, clientId: 'fixture-browser', now: time, fetch: async (url, options) => {
    equal(url, 'https://plex.tv/api/v2/user');
    equal(options.redirect, 'error');
    const proof = options.headers['X-Plex-Token'];
    if (proof === 'fixture-invalid') return new Response(null, { status: 401 });
    return Response.json({ uuid: proof === 'fixture-owner' ? 'fixture-principal' : 'fixture-other' });
  } };
  const mountGuide = browserSessions => createGuideHandler({
    ingress: createIngressPolicy({ origins: [origin], allowLanHttp: true }), credentials: store, readGuide: guide,
    sessions, administratorAuthorization, browserSessions });
  const viewerSessions = createBrowserGuideSessions(viewerOptions);
  handle = mountGuide(viewerSessions);
  const ask = (token, body = dense, { path = '/api/v1/guide', method = 'POST', headers } = {}) => fetch(origin + path, {
    method, headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }), ...headers },
    body: method === 'POST' ? JSON.stringify(body) : undefined,
  });
  for (const token of [null, admin, legacy.token, second.token]) equal((await ask(token)).status, 401);
  equal((await ask(first.token, dense, { path: '/api/v1/guide?secret=ignored' })).status, 400);
  equal((await ask(first.token, dense, { method: 'GET' })).status, 405);
  equal((await ask(first.token, dense, { headers: { 'X-Forwarded-For': '127.0.0.1' } })).status, 400);
  equal((await ask(first.token, dense, { headers: { Origin: 'http://another.example' } })).status, 403);
  equal((await ask(first.token, { ...dense, role: 'administrator' })).status, 400);
  equal((await ask(first.token, { ...dense, cursor: page.nextCursor })).status, 409);
  equal((await ask(invalidPrincipal.token)).status, 403);
  const response = await ask(first.token);
  equal(response.status, 200);
  equal(response.headers.get('cache-control'), 'no-store');
  equal(await response.json(), replacement);
  const wrongCase = await ask(first.token, { fromsec: dense.fromSec, tosec: dense.toSec, ifCacheTag: replacement.cacheTag });
  equal(wrongCase.status, 400);
  equal(await wrongCase.json(), { error: { code: 'invalid_guide_window' } });
  const cachedReply = await ask(first.token, { ...dense, ifCacheTag: replacement.cacheTag });
  equal(cachedReply.status, 200);
  equal((await cachedReply.json()).unchanged, true);
  const automaticResponse = await ask(first.token, automatic);
  equal(automaticResponse.status, 200);
  equal((await automaticResponse.json()).airings, replacement.airings);
  equal((await ask(first.token, { ...automatic, allChannels: true })).status, 200);

  const adminPath = { path: '/api/v1/admin/guide' };
  const viewerPath = path => ({ path: '/api/v1/browser/' + path, headers: { Origin: origin } });
  const connectViewer = token => ask(token, {}, viewerPath('guide-session'));
  const readViewer = (token, body) => ask(token, body, viewerPath('guide'));
  await rejects(() => viewerSessions.start({ origin: 'http://192.168.1.2', remoteAddress: '192.168.1.1',
    encrypted: false }, 'fixture-owner'), 'browser_guide_requires_secure_origin');
  equal((await connectViewer(null)).status, 401);
  equal((await connectViewer('fixture-invalid')).status, 401);
  equal((await connectViewer('fixture-stranger')).status, 403);
  equal((await readViewer('fixture-owner', dense)).status, 401);
  const signed = await connectViewer('fixture-owner');
  equal(signed.status, 200);
  equal(signed.headers.get('cache-control'), 'no-store');
  const viewer = await signed.json();
  equal(viewer.view, { state: 'published', ...scope, providerServerIds: ['source-one', 'source-two'] });
  equal((await ask(viewer.token, dense, { ...adminPath, headers: { Origin: origin } })).status, 400);
  equal((await ask(viewer.token)).status, 401);

  const browser = sessions.start({ administratorSecret: admin, origin, encrypted: false });
  const browserHeaders = { Origin: origin, Cookie: 'nostalgex_admin=' + browser.sessionToken, 'X-Nostalgex-CSRF': browser.csrfToken };
  equal((await ask(null, dense, { ...adminPath, headers: { Origin: origin } })).status, 401);
  equal((await ask(null, dense, { ...adminPath, headers: { ...browserHeaders, 'X-Nostalgex-CSRF': '' } })).status, 403);
  equal((await ask(first.token, dense, { ...adminPath, headers: browserHeaders })).status, 400);
  equal((await ask(null, dense, { ...adminPath, headers: { ...browserHeaders, Origin: 'http://another.example' } })).status, 403);
  const browserRead = body => ask(null, body, { ...adminPath, headers: browserHeaders });
  const sameChannel = { ...dense, channelIds: [70002] };
  const web = await browserRead(sameChannel);
  const roku = await guide(first.token, sameChannel);
  equal(web.status, 200);
  equal(web.headers.get('cache-control'), 'no-store');
  equal(roku.airings.length > 0, true);
  const { cacheTag: webTag, ...webGuide } = await web.json();
  const { cacheTag: rokuTag, ...rokuGuide } = roku;
  equal(webTag === rokuTag, false);
  equal(webGuide, rokuGuide);
  const ownerGuide = await readViewer(viewer.token, sameChannel);
  equal(ownerGuide.status, 200);
  const ownerPage = await ownerGuide.json();
  equal(ownerPage.airings, roku.airings);
  const beforePoll = scans;
  const poll = await readViewer(viewer.token, { ...sameChannel, ifCacheTag: ownerPage.cacheTag });
  equal(poll.status, 200);
  equal((await poll.json()).unchanged, true);
  equal(scans, beforePoll);
  handle = mountGuide(createBrowserGuideSessions(viewerOptions));
  equal((await readViewer(viewer.token, sameChannel)).status, 401);
  const reconnected = await (await connectViewer('fixture-owner')).json();
  equal((await (await readViewer(reconnected.token, sameChannel)).json()).airings, roku.airings);
  const widerWeb = await (await browserRead(dense)).json();
  equal(JSON.stringify(widerWeb).match(/secret|https:|fixture-principal/), null);
  equal(typeof widerWeb.nextCursor, 'string');
  equal((await browserRead({ ...dense, cursor: widerWeb.nextCursor })).status, 200);
  equal((await ask(first.token, { ...dense, cursor: widerWeb.nextCursor })).status, 409);
  const anotherBrowser = sessions.start({ administratorSecret: admin, origin, encrypted: false });
  equal((await ask(null, { ...dense, cursor: widerWeb.nextCursor }, { ...adminPath, headers: { Origin: origin,
    Cookie: 'nostalgex_admin=' + anotherBrowser.sessionToken, 'X-Nostalgex-CSRF': anotherBrowser.csrfToken } })).status, 409);
  confirmed = false;
  const pending = await readViewer(reconnected.token, sameChannel);
  equal(pending.status, 503);
  equal(await pending.json(), { error: { code: 'guide_verification_pending' } });
  equal((await browserRead(dense)).status, 503);
  confirmed = true;
  sessions.logout({ ...browser, origin, encrypted: false });
  equal((await browserRead(dense)).status, 401);
  sessions.close();

  const narrowing = await issue(grant('source-one', ['1', '2']));
  const widerPage = await guide(narrowing.token, dense);
  equal(widerPage.airings.some(airing => airing.title === 'Restricted Short'), true);
  await duringRead(narrowing.token, () => store.updateVerifiedGrant(narrowing.deviceId, grant(), time() + 120),
    'guide_access_required');
  await rejects(() => guide(narrowing.token, { ...dense, cursor: widerPage.nextCursor }), 'guide_cursor_stale');
  equal((await guide(narrowing.token, dense)).airings, replacement.airings);

  const expiring = await issue(grant(), scope.scopeEpoch, time() + 5);
  equal((await guide(expiring.token, dense)).validUntil, time() + 5);
  now += 5000;
  await rejects(() => guide(expiring.token, dense), 'guide_access_required');

  const rolloverDevice = await issue(grant(), scope.scopeEpoch, time() + 600);
  const followingDay = request('2025-11-03T05:00:00Z', '2025-11-03T07:30:00Z', 70001);
  const oldDayPage = await guide(rolloverDevice.token, followingDay);
  equal(oldDayPage.validUntil <= midnight, true);
  equal(typeof oldDayPage.nextCursor, 'string');
  const sameIndex = index.generation(scope);
  now = midnight * 1000;
  await schedule.update();
  equal(index.generation(scope), sameIndex);
  await rejects(() => guide(rolloverDevice.token, { ...followingDay, cursor: oldDayPage.nextCursor }), 'guide_cursor_stale');
  equal((await guide(rolloverDevice.token, followingDay)).airings, oldDayPage.airings);
  equal((await guide(rolloverDevice.token, request('2025-11-03T05:00:00Z', '2025-11-03T05:20:00Z', 70002))).airings,
    overnightPage.airings.filter(block => block.endSec > midnight));

  scope.scopeEpoch = randomUUID();
  await rejects(() => guide(rolloverDevice.token, followingDay), 'guide_access_required');
  console.log(`server guide reader smoke: ${checks} checks passed (scoped credentials, paging, gaps, runover and in-flight invalidation)`);
} finally {
  if (server) await new Promise(resolve => server.close(resolve));
  await schedule?.close();
  await index?.close();
  await store?.close();
  await rm(root, { recursive: true, force: true });
}
