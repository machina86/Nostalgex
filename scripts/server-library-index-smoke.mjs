#!/usr/bin/env node
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLibraryIndex } from '../server/library-index.mjs';
import { createPlexLibraryScan } from '../server/plex-library-scan.mjs';

const dataDirectory = await mkdtemp(join(tmpdir(), 'nx-index-'));
const file = join(dataDirectory, 'library-index.ndjson');
let checks = 0, index, verified = true, mode = 'ok', hold, time = 1000000;
const equal = (a, b) => { assert.deepEqual(a, b); checks++; };
const scope = () => ({ configRevision: randomUUID(), scopeEpoch: randomUUID() });
let base = scope();
const draft = { lineup: { collections: [] } };
const serverUrl = 'https://fixture.example.test';
const grant = { providerKind: 'plex', providerServerId: 'fixture-server', principalId: 'fixture-owner', libraryIds: ['1', '2'] };
const canonical = {
  base: () => base,
  isVerifiedLineup: expected => verified && expected.configRevision === base.configRevision && expected.scopeEpoch === base.scopeEpoch,
  getVerifiedLineup: () => verified ? { ...base, draft, consent: { accountToken: 'fixture-account-token', sources: [{ grant, serverUrl }] } } : null,
};
const requests = [];
let accessFailures = 0, pageTimedOut = false;
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
const movies = Array.from({ length: 56 }, (_, i) => ({ ratingKey: String(i + 1), type: 'movie', title: 'Fixture Film', year: 2001,
  duration: 9012345, Country: [{ tag: 'Ireland' }], Guid: [{ id: 'tmdb://42' }], Media: [{ Part: [{ key: '/fixture-private-media-path' }] }], token: 'fixture-raw-token' }));
Object.assign(movies[0].Media[0], { videoCodec: ' HEVC ', audioCodec: 'eac3', duration: 1000 });
Object.assign(movies[1].Media[0], { videoCodec: '/fixture-private-media-path', audioCodec: ['aac'] });
const shows = [{ ratingKey: '500', type: 'show', title: 'Fixture Show', Country: [{ tag: 'United Kingdom' }], Genre: [{ tag: 'Comedy' }], Guid: [{ id: 'tmdb://999' }] }];
const episodes = [{ ratingKey: '501', type: 'episode', grandparentRatingKey: '500', parentIndex: 1, index: 2,
  duration: 17 * 60 * 60_000, title: 'Fixture Episode', Media: [
    { videoCodec: 'h264', audioCodec: 'aac', duration: 2878345, Part: [{ duration: 2878345 }] }, { duration: 3000000 },
  ] }];
async function fetch(url, options) {
  const parsed = new URL(url), path = parsed.pathname, query = parsed.searchParams;
  requests.push({ path, query, token: options.headers['X-Plex-Token'], redirect: options.redirect });
  if (path === '/api/v2/user') return json({ uuid: 'fixture-owner' });
  if (path === '/api/v2/resources') return json([{ clientIdentifier: grant.providerServerId, provides: 'server',
    accessToken: 'fixture-resource-token', connections: [{ uri: serverUrl }] }]);
  if (path === '/identity') return json({ MediaContainer: { machineIdentifier: mode === 'wrong-identity' ? 'different' : grant.providerServerId } });
  if (path === '/library/sections') return json({ MediaContainer: { Directory: [
    { key: '1', type: 'movie', title: 'Movies' }, { key: '2', type: 'show', title: 'TV' }, { key: '3', type: 'movie', title: 'Unselected' },
  ] } });
  if (hold) await hold();
  if (mode === 'malformed') return json({ MediaContainer: { totalSize: 55 } });
  if (mode === 'outage') return json({}, 503);
  if (mode === 'denied') return json({}, 403);
  const start = Number(query.get('X-Plex-Container-Start')), size = Number(query.get('X-Plex-Container-Size'));
  if (mode === 'transient' && path.includes('/sections/1/') && start === 50 && !pageTimedOut) {
    pageTimedOut = true;
    throw new DOMException('Fixture page timeout', 'TimeoutError');
  }
  assert.ok(size > 0 && size <= 50);
  let rows;
  if (path.endsWith('/collections')) rows = path.includes('/sections/1/') ? [
    { ratingKey: '700', title: 'Fixture Collection', type: 'collection' }, { ratingKey: '701', title: 'Unselected', type: 'collection' },
  ] : [];
  else if (path.endsWith('/collections/700/children')) rows = [
    ...movies.map(movie => ({ ratingKey: movie.ratingKey, librarySectionID: 1 })), { ratingKey: '888', librarySectionID: 3 },
  ];
  else if (mode === 'fallback' && path.endsWith('/allLeaves')) {
    rows = episodes.map(row => ({ ...row, duration: 1234567, Media: [{ Part: [{ duration: 1000 }, {}] }] }));
  } else rows = path.includes('/sections/1/') ? movies : query.get('type') === '2' ? shows
    : mode === 'fallback' && query.get('type') === '4' ? shows : episodes;
  const windowStart = mode === 'duplicate' ? 0 : start;
  return json({ MediaContainer: { offset: start, totalSize: rows.length, Metadata: rows.slice(windowStart, windowStart + size) } });
}
const scan = createPlexLibraryScan({ clientId: 'fixture-index', fetch });
const open = () => openLibraryIndex({ dataDirectory, canonical, scan, onAccessFailure: () => { accessFailures++; }, now: () => time });
const read = async (scope = base) => { const rows = []; for await (const row of index.readItems(scope)) rows.push(row); return rows; };
try {
  index = await open();
  verified = false;
  await index.update(); equal(requests.length, 0); equal(index.status().state, 'verification_required');
  verified = true;
  await index.update();
  equal(index.status(), { state: 'ready', items: 57, indexedAt: time });
  equal(requests.filter(r => r.path === '/library/sections/1/all').map(r => r.query.get('X-Plex-Container-Start')), ['0', '50']);
  equal(requests.some(r => r.path.includes('/sections/3/')), false);
  equal(requests.findIndex(r => r.path === '/identity') < requests.findIndex(r => r.token === 'fixture-resource-token'), true);
  equal(requests.find(r => r.path === '/identity').token, undefined);
  equal(requests.every(r => r.redirect === 'error'), true);
  const rows = await read();
  equal([rows[0].videoCodec, rows[0].audioCodec], ['hevc', 'eac3']);
  equal([rows.at(-1).videoCodec, rows.at(-1).audioCodec], ['h264', 'aac']);
  equal([rows[1].videoCodec, rows[1].audioCodec], [undefined, undefined]);
  equal(rows[0].duration, 150); equal(rows[0].exactDurationSeconds, 9012.345); equal(rows[0].tmdbID, 42);
  equal(rows.at(-1).seTag, 'S01E02'); equal(rows.at(-1).title, 'Fixture Show'); equal(rows.at(-1).tmdbID, 999);
  equal(rows.at(-1).genres, ['Comedy']);
  equal(rows[0].countries, ['Ireland']);
  equal(rows.at(-1).countries, ['United Kingdom']);
  equal(rows.at(-1).duration, 47); equal(rows.at(-1).exactDurationSeconds, 2878.345);
  const original = await readFile(file, 'utf8');
  for (const hidden of ['fixture-account-token', 'fixture-resource-token', 'fixture-raw-token', 'fixture-private-media-path', serverUrl]) {
    equal(original.includes(hidden), false);
  }
  await index.close(); index = await open();
  const callsBeforeReuse = requests.length;
  await index.update(); equal(requests.length, callsBeforeReuse); equal((await read()).length, 57);
  verified = false;
  await assert.rejects(read(), { code: 'index_scope_unavailable' }); checks++;
  verified = true;
  time += 24 * 60 * 60_000;
  mode = 'outage'; await index.update();
  equal(await readFile(file, 'utf8'), original); equal((await read()).length, 57);

  for (const failure of ['malformed', 'duplicate']) {
    base = scope(); mode = failure;
    await index.update(); equal(index.status().state, 'index_failed'); equal(await readFile(file, 'utf8'), original);
  }
  base = scope(); mode = 'wrong-identity';
  const beforeIdentity = requests.length;
  await index.update(); equal(accessFailures, 1);
  equal(requests.slice(beforeIdentity).some(r => r.token === 'fixture-resource-token'), false);
  base = scope(); mode = 'denied';
  await index.update(); equal(accessFailures, 2); equal(await readFile(file, 'utf8'), original);
  base = scope(); mode = 'ok';
  let arrived, resume;
  const entered = new Promise(done => { arrived = done; }), paused = new Promise(done => { resume = done; });
  hold = () => { arrived(); return paused; };
  const stale = index.update(); await entered;
  base = scope(); verified = false; resume(); hold = undefined;
  await stale;
  equal(await readFile(file, 'utf8'), original);
  equal(index.status().state, 'verification_required');

  verified = true; mode = 'transient';
  const beforeTimeout = requests.length;
  await index.update();
  equal(index.status().items, 57);
  equal(requests.slice(beforeTimeout).filter(r => r.path === '/library/sections/1/all')
    .map(r => r.query.get('X-Plex-Container-Start')), ['0', '50', '50']);

  base = scope();
  verified = true; mode = 'fallback'; await index.update();
  equal(requests.some(r => r.path === '/library/metadata/500/allLeaves'), true);
  equal((await read()).at(-1).title, 'Fixture Show');
  equal((await read()).at(-1).exactDurationSeconds, 1234.567);
  equal(index.status().items, 57);
  base = scope(); mode = 'ok';
  draft.lineup.collections.push({ providerServerId: grant.providerServerId, collectionId: '700' });
  await index.update();
  equal(index.status().items, 57); equal((await read()).length, 57);
  const membership = [];
  for await (const row of index.readItems(base, { includeCollections: true })) if (row.recordType === 'collection') membership.push(row);
  equal(membership.length, 2);
  equal(membership.flatMap(row => row.childKeys), movies.map(movie => movie.ratingKey));
  equal(membership.every(row => row.libraryId === '1' && row.providerServerId === grant.providerServerId && row.collectionId === '700'), true);
  equal(requests.some(r => r.path.includes('/collections/701/') || r.path.includes('/sections/3/')), false);
  // Simulate a still-fresh pre-codec index. It remains readable through a
  // failed upgrade, then gets replaced without waiting for the daily refresh.
  await index.close();
  const legacy = (await readFile(file, 'utf8')).trimEnd().split('\n').map(line => {
    const row = JSON.parse(line);
    delete row.sourceCodecs;
    delete row.videoCodec;
    delete row.audioCodec;
    return JSON.stringify(row);
  }).join('\n') + '\n';
  await writeFile(file, legacy);
  index = await open();
  mode = 'outage';
  const beforeUpgrade = requests.length;
  await index.update();
  equal(requests.length > beforeUpgrade, true);
  equal(await readFile(file, 'utf8'), legacy);
  equal((await read()).length, 57);
  await index.close();
  mode = 'ok';
  index = await open();
  await index.update();
  equal((await read())[0].videoCodec, 'hevc');
  await index.close();
  index = await open();
  const afterUpgrade = requests.length;
  await index.update();
  equal(requests.length, afterUpgrade);
  const replacement = await readFile(file, 'utf8');
  await index.close(); base = scope();
  index = await openLibraryIndex({ dataDirectory, canonical, async scan(_, { append }) {
    await append(Array(100001).fill({ type: 'movie' }));
  } });
  await index.update(); equal(index.status().state, 'index_failed'); equal(await readFile(file, 'utf8'), replacement);
  console.log(`server library index smoke: ${checks} checks passed (scope, Plex pages, atomic persistence, restart and failure)`);
} finally {
  await index?.close();
  await rm(dataDirectory, { recursive: true, force: true });
}
