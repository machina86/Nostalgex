#!/usr/bin/env node
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openChannelSchedule } from '../server/channel-schedule.mjs';

const dataDirectory = await mkdtemp(join(tmpdir(), 'nx-schedule-'));
const target = join(dataDirectory, 'channel-schedule.json');
const catalog = JSON.parse(await readFile(new URL('../channels.json', import.meta.url), 'utf8'));
let now = Date.parse('2025-03-09T16:00:00Z');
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
  equal(schedule.status(), { state: 'prepared', channels: 3, limitations: { timedChannels: 2,
    unavailableCollections: 0, dynamicConflicts: 0, dynamicOverCap: 0 } });
  const before = await readFile(target, 'utf8'), manifest = JSON.parse(before);
  equal(manifest.until - manifest.from, 23 * 3600000);
  equal(manifest.channels.map(channel => channel.id), [3, gated.id, 70000]);
  const comedy = JSON.parse(manifest.manifests['plex90_manifest_canonical_3_2025-03-09']);
  const ids = [...new Set(comedy.blocks.map(block => block.ratingKey))].map(key => JSON.parse(Buffer.from(key, 'base64url')));
  equal(ids.map(JSON.stringify).sort(), [['first', '1', '1'], ['first', '2', '1'], ['second', '1', '1']].map(JSON.stringify).sort());
  const drama = JSON.parse(manifest.manifests['plex90_manifest_canonical_70000_2025-03-09']);
  const mature = drama.blocks.filter(block => JSON.parse(Buffer.from(block.ratingKey, 'base64url'))[2] === '9');
  equal(mature.length > 0, true);
  equal(mature.every(block => block.startSec >= Date.parse('2025-03-10T01:00:00Z') / 1000 && block.endSec <= manifest.until / 1000), true);
  const vault = JSON.parse(manifest.manifests[`plex90_manifest_canonical_${gated.id}_2025-03-09`]);
  equal(vault.blocks.some(block => block.startSec < Date.parse('2025-03-10T01:00:00Z') / 1000), true);
  equal(vault.blocks.filter(block => JSON.parse(Buffer.from(block.ratingKey, 'base64url'))[2] === '9')
    .every(block => block.startSec >= Date.parse('2025-03-10T01:00:00Z') / 1000 && block.endSec <= manifest.until / 1000), true);
  equal(comedy.blocks[0].startSec >= manifest.from / 1000, true);
  equal(comedy.blocks.at(-1).endSec > manifest.until / 1000, true); // A programme allowed through midnight stays whole.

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

  // Simulate a routine scan near midnight with additions, removals and a runtime correction.
  now = manifest.until - 30 * 60_000;
  const runover = comedy.blocks.at(-1);
  equal(runover.startSec < manifest.until / 1000, true);
  const removed = comedy.blocks.find(block => block.ratingKey !== runover.ratingKey);
  const [server, library, key] = JSON.parse(Buffer.from(removed.ratingKey, 'base64url'));
  items.splice(items.findIndex(row => row.providerServerId === server && row.libraryId === library && row.ratingKey === key), 1);
  items.filter(row => row.type === 'movie').forEach(row => { row.duration = 100; });
  items.push(item('first', '1', '101', 'Comedy'));
  generation = randomUUID();
  await schedule.close();
  // A server upgraded from schema 5 must keep its published slots through a rescan.
  const prior = JSON.parse(await readFile(target, 'utf8'));
  for (const [key, text] of Object.entries(prior.manifests)) {
    prior.manifests[key] = JSON.stringify({ ...JSON.parse(text), schemaVersion: 5 });
  }
  await writeFile(target, JSON.stringify(prior));
  schedule = await open();
  await schedule.update();
  const refreshed = JSON.parse(await readFile(target, 'utf8'));
  equal(refreshed.manifests, prior.manifests);
  equal(refreshed.unavailable.includes(removed.ratingKey), true);
  const airings = (from, to) => [...schedule.openWindow(from, to).airings(new Set([3]))];
  equal(airings(removed.startSec, removed.endSec), []);
  equal(airings(manifest.until / 1000, manifest.until / 1000 + 60).map(({ channel, ...block }) => block), [runover]);

  // A scan completing after midnight still publishes the same runover and the same next day.
  now = manifest.until + 10_000;
  generation = randomUUID();
  await schedule.update();
  const extended = JSON.parse(await readFile(target, 'utf8'));
  equal(airings(manifest.until / 1000, manifest.until / 1000 + 60).map(({ channel, ...block }) => block), [runover]);
  equal(extended.manifests['plex90_manifest_canonical_3_2025-03-10'], prior.manifests['plex90_manifest_canonical_3_2025-03-10']);
  const ending = JSON.parse(extended.manifests['plex90_manifest_canonical_3_2025-03-10']).blocks.at(-1);
  const extension = JSON.parse(extended.manifests['plex90_manifest_canonical_3_2025-03-11']).blocks;
  equal(extension[0].startSec, Math.max(extended.until / 1000, ending.endSec));
  equal(extension.some(block => JSON.parse(Buffer.from(block.ratingKey, 'base64url'))[2] === '101'), true);
  equal(extension.some(block => block.ratingKey === removed.ratingKey), false);
  equal(extension.some(block => block.endSec - block.startSec === 100 * 60), true);

  now = Date.parse('2025-03-09T16:00:00Z');
  draft.lineup.collections = ['70', '71', '72'].map(collectionId => ({ providerServerId: 'first', collectionId }));
  draft.lineup.enabledBundleIds = ['franchises'];
  draft.lineup.enabledFranchiseIds = ['dict:JOHN WICK'];
  items.push(...['1', '2', '3'].map((part, i) => ({ ...item('first', '2', String(i + 80), 'Action'), title: `John Wick ${part}` })));
  items.push({ ...item('first', '1', '10', 'Drama'), title: 'Autumn Letters' },
    { ...item('first', '1', '11', 'Drama'), title: 'Midnight Bicycle' }, item('second', '1', '99', 'Drama'));
  items.push({ recordType: 'collection', providerServerId: 'first', libraryId: '1', collectionId: '70', title: 'Fixture Picks', childKeys: ['8', '10'] },
    { recordType: 'collection', providerServerId: 'first', libraryId: '1', collectionId: '70', title: 'Fixture Picks', childKeys: ['11', '99'] });
  base.configRevision = randomUUID();
  generation = randomUUID();
  await schedule.update();
  const dynamic = JSON.parse(await readFile(target, 'utf8'));
  equal(dynamic.limitations.unavailableCollections, 2);
  const picks = dynamic.channels.find(channel => channel.name === 'FIXTURE PICKS');
  const wick = dynamic.channels.find(channel => channel.name === 'JOHN WICK');
  // The published short franchise still airs after the upstream number range moves to 311.
  equal(picks?.number, 400); equal(wick?.number, 311);
  equal(wick?.bundle, { id: 'franchises', name: 'FRANCHISES' });
  equal(picks?.bundle, { id: 'other-collections', name: 'OTHER COLLECTIONS' });
  // Film rotation can defer a title already playing on the drama channel.
  const pickBlocks = Object.values(dynamic.manifests).map(text => JSON.parse(text))
    .filter(day => day.channelId === picks.id).flatMap(day => day.blocks);
  const pickKeys = [...new Set(pickBlocks.map(block => JSON.parse(Buffer.from(block.ratingKey, 'base64url'))[2]))];
  equal(pickKeys.sort(), ['10', '11', '8']); // The same native key on a different server cannot become a member.
  // A pre-upgrade schedule has only the generated IDs and guide labels.
  await schedule.close();
  await writeFile(target, JSON.stringify({ ...dynamic,
    channels: dynamic.channels.map(({ dynamicKey, ...channel }) => channel),
  }));
  schedule = await open();
  items.push({ recordType: 'collection', providerServerId: 'first', libraryId: '1', collectionId: '72',
    title: 'Earlier Collection', childKeys: ['9', '10', '11'] });
  generation = randomUUID(); await schedule.update();
  const withCollection = JSON.parse(await readFile(target, 'utf8'));
  equal(withCollection.channels.find(channel => channel.name === picks.name), picks);
  equal(withCollection.manifests[`plex90_manifest_canonical_${picks.id}_2025-03-09`], dynamic.manifests[`plex90_manifest_canonical_${picks.id}_2025-03-09`]);
  const added = withCollection.channels.find(channel => channel.name === 'EARLIER COLLECTION');
  equal(added?.number, 401);
  equal(added?.id !== picks.id, true);
  items.splice(items.findIndex(row => row.collectionId === '70' && row.libraryId === '1'), 1);
  const collectionSlot = Math.floor(now / 1000);
  const visiblePicks = () => [...schedule.openWindow(collectionSlot, collectionSlot + 3600).airings(new Set([picks.id]))];
  const publishedPicks = visiblePicks();
  equal(publishedPicks.length > 0, true);
  generation = randomUUID(); await schedule.update();
  equal(visiblePicks(), publishedPicks);

  draft.lineup.enabledFranchiseIds = []; draft.lineup.disabledFranchiseIds = ['dict:JOHN WICK'];
  base.configRevision = randomUUID();
  generation = randomUUID(); await schedule.update();
  equal(JSON.parse(await readFile(target, 'utf8')).channels.some(channel => channel.name === 'JOHN WICK'), false);
  // A mature-only channel has a genuine daytime gap on a 25-hour day, not a
  // cut programme at 21:00 or at the start of the next local day.
  now = Date.parse('2025-11-02T16:00:00Z');
  draft.lineup.collections = [];
  draft.lineup.enabledBundleIds = [];
  draft.lineup.channels = [{ ...draft.lineup.channels[2], id: 70001, number: 70001, name: 'Mature Drama' }];
  base.scopeEpoch = randomUUID();
  items.splice(0, items.length, item('first', '1', '31', 'Drama', 'GB-18'));
  generation = randomUUID(); await schedule.update();
  const autumn = JSON.parse(await readFile(target, 'utf8'));
  const held = JSON.parse(autumn.manifests['plex90_manifest_canonical_70001_2025-11-02']).blocks;
  equal(autumn.until - autumn.from, 25 * 3600000);
  equal(held[0].startSec, Date.parse('2025-11-03T02:00:00Z') / 1000);
  equal(held.every(block => block.endSec - block.startSec === 80 * 60), true);
  equal(held.at(-1).endSec <= autumn.until / 1000, true);
  // THE TELLY uses the same country gate as standalone, including mixed productions.
  draft.lineup.enabledBundleIds = ['telly'];
  draft.lineup.channels = [{ id: 433, stock: true, enabled: true }];
  items.splice(0, items.length, ...Array.from({ length: 7 }, (_, i) => ({
    ...item('first', '1', String(i), 'Drama'), countries: i < 5 ? ['United Kingdom'] : i === 5 ? ['GB', 'US'] : [],
  })));
  base.configRevision = randomUUID();
  generation = randomUUID(); await schedule.update();
  const telly = JSON.parse(await readFile(target, 'utf8'));
  equal(telly.channels[0].bundle.id, 'telly');
  const pictures = JSON.parse(telly.manifests['plex90_manifest_canonical_433_2025-11-02']).blocks;
  equal(pictures.length > 0 && pictures.every(block => Number(JSON.parse(Buffer.from(block.ratingKey, 'base64url'))[2]) < 5), true);
  console.log(`server channel schedule smoke: ${checks} checks passed (shared rules, DST, restart, refresh and runover)`);
} finally {
  await schedule?.close(); await rm(dataDirectory, { recursive: true, force: true });
}
