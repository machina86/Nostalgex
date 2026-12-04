#!/usr/bin/env node
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openChannelSchedule } from '../server/channel-schedule.mjs';

const dataDirectory = await mkdtemp(join(tmpdir(), 'nx-schedule-'));
const target = join(dataDirectory, 'channel-schedule.json');
const catalog = JSON.parse(await readFile(new URL('../channels.json', import.meta.url), 'utf8'));
const now = Date.parse('2025-03-09T16:00:00Z');
const base = { configRevision: randomUUID(), scopeEpoch: randomUUID() };
const gated = catalog.channels.find(channel => channel.timeRestrictions);
const draft = { providerKind: 'plex', lineup: { catalogVersion: catalog.version, collections: [], enabledFranchiseIds: [],
  schedule: { timezone: 'America/New_York', episodeOrder: 'classic', watershed: true }, channels: [
    { id: 3, stock: true, enabled: true }, { id: gated.id, stock: true, enabled: true },
    { id: 70000, stock: false, enabled: true, number: 70000, name: 'Fixture Drama', category: 'general', minItems: 1,
      rules: { type: 'movie', genres: { include: ['Drama'] } } },
  ] } };
const item = (server, library, key, genre, contentRating = 'PG') => ({ providerServerId: server, libraryId: library,
  ratingKey: key, type: 'movie', title: 'Fixture ' + genre + server + library, genres: [genre], duration: 80, contentRating });
const items = [item('first', '1', '1', 'Comedy'), item('first', '2', '1', 'Comedy'), item('second', '1', '1', 'Comedy'),
  { ...item('first', '1', '8', 'Drama'), title: 'Distant Horizon' }, item('first', '1', '9', 'Drama', 'R')];
let checks = 0, schedule, generation = randomUUID(), verified = true, scanCount = 0, pause;
const equal = (a, b) => { assert.deepEqual(a, b); checks++; };
const canonical = { base: () => base, getVerifiedLineup: () => verified ? { ...base, draft } : null };
const libraryIndex = {
  generation: () => verified ? generation : null,
  async *readItems() { scanCount++; if (pause) await pause; yield* items; },
};
const open = () => openChannelSchedule({ dataDirectory, canonical, libraryIndex, now: () => now });
try {
  schedule = await open();
  equal(schedule.status(), { state: 'pending' });
  await schedule.update();
  equal(schedule.status(), { state: 'prepared', channels: 2, limitations: { timeRestrictedChannels: 1,
    conservativeWatershed: true, unavailableCollections: 0, dynamicConflicts: 0, dynamicOverCap: 0 } });
  const before = await readFile(target, 'utf8'), manifest = JSON.parse(before);
  equal(manifest.until - manifest.from, 23 * 3600000);
  equal(manifest.channels.map(channel => channel.id), [3, 70000]);
  const comedy = JSON.parse(manifest.manifests['plex90_manifest_canonical_3_2025-03-09']);
  const ids = [...new Set(comedy.blocks.map(block => block.ratingKey))].map(key => JSON.parse(Buffer.from(key, 'base64url')));
  equal(ids.map(JSON.stringify).sort(), [['first', '1', '1'], ['first', '2', '1'], ['second', '1', '1']].map(JSON.stringify).sort());
  const drama = JSON.parse(manifest.manifests['plex90_manifest_canonical_70000_2025-03-09']);
  equal([...new Set(drama.blocks.map(block => JSON.parse(Buffer.from(block.ratingKey, 'base64url'))[2]))], ['8']);
  equal(comedy.blocks[0].startSec >= manifest.from / 1000, true);

  await schedule.close(); schedule = await open();
  await schedule.update(); equal(scanCount, 1);
  verified = false; equal(schedule.status(), { state: 'index_required' });
  await schedule.update(); equal(scanCount, 1);
  verified = true; generation = randomUUID();
  let resume;
  pause = new Promise(done => { resume = done; });
  const stale = schedule.update();
  generation = randomUUID(); pause = undefined; resume(); await stale;
  equal(await readFile(target, 'utf8'), before);
  equal(schedule.status(), { state: 'pending' });
  await schedule.update(); equal(schedule.status().state, 'prepared');
  equal(JSON.parse(await readFile(target, 'utf8')).indexGeneration, generation);
  draft.lineup.collections = [{ providerServerId: 'first', collectionId: '70' }, { providerServerId: 'first', collectionId: '71' }];
  draft.lineup.enabledBundleIds = ['franchises'];
  draft.lineup.enabledFranchiseIds = ['dict:JOHN WICK'];
  items.push(...['1', '2', '3'].map((part, i) => ({ ...item('first', '2', String(i + 80), 'Action'), title: `John Wick ${part}` })));
  items.push({ ...item('first', '1', '10', 'Drama'), title: 'Autumn Letters' },
    { ...item('first', '1', '11', 'Drama'), title: 'Midnight Bicycle' }, item('second', '1', '99', 'Drama'));
  items.push({ recordType: 'collection', providerServerId: 'first', libraryId: '1', collectionId: '70', title: 'Fixture Picks', childKeys: ['8', '10'] },
    { recordType: 'collection', providerServerId: 'first', libraryId: '1', collectionId: '70', title: 'Fixture Picks', childKeys: ['11', '99'] });
  generation = randomUUID();
  await schedule.update();
  const dynamic = JSON.parse(await readFile(target, 'utf8'));
  equal(dynamic.limitations.unavailableCollections, 1);
  const picks = dynamic.channels.find(channel => channel.name === 'FIXTURE PICKS');
  const wick = dynamic.channels.find(channel => channel.name === 'JOHN WICK');
  equal(picks?.number, 400); equal(wick?.number, 310);
  const pickBlocks = JSON.parse(dynamic.manifests[`plex90_manifest_canonical_${picks.id}_2025-03-09`]).blocks;
  const pickKeys = [...new Set(pickBlocks.map(block => JSON.parse(Buffer.from(block.ratingKey, 'base64url'))[2]))];
  equal(pickKeys.sort(), ['10', '11', '8']); // The same native key on a different server cannot become a member.
  draft.lineup.enabledFranchiseIds = []; draft.lineup.disabledFranchiseIds = ['dict:JOHN WICK'];
  generation = randomUUID(); await schedule.update();
  equal(JSON.parse(await readFile(target, 'utf8')).channels.some(channel => channel.name === 'JOHN WICK'), false);
  console.log(`server channel schedule smoke: ${checks} checks passed (shared rules, scoped IDs, DST, restart and stale index)`);
} finally {
  await schedule?.close(); await rm(dataDirectory, { recursive: true, force: true });
}
