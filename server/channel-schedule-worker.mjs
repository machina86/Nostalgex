// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
// Runs in a separate Node process so the existing scheduler sees the lineup timezone.
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { scheduleItemKey as itemKey, sourcesKey } from './schedule-item-key.mjs';
import filter from '../scripts/nostalgex-channel-filter.cjs';
import '../scripts/nostalgex-daily-manifest.js';
import '../scripts/nostalgex-collections.js';
import '../scripts/nostalgex-franchise-builder.js';
import '../scripts/nostalgex-franchise-lineup.js';

const engine = globalThis.NostalgexDailyManifest;
const membership = JSON.parse(await readFile(new URL('../channels-memberships.json', import.meta.url), 'utf8'));
const catalog = JSON.parse(await readFile(new URL('../channels.json', import.meta.url), 'utf8'));
const definitions = JSON.parse(await readFile(new URL('../franchises.json', import.meta.url), 'utf8'));
const collections = globalThis.NostalgexCollections;
const franchises = globalThis.NostalgexFranchiseLineup;
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
const stock = new Map(catalog.channels.map(channel => [channel.id, channel]));
const libraryKey = row => sourcesKey(row.providerServerId, row.libraryId);
const collectionKey = row => sourcesKey(row.providerServerId, row.collectionId);
const indexed = [], rawCollections = new Map();

let job, supported, packageOn, selectedCollections, matches = 0;
for await (const line of lines) {
  const row = JSON.parse(line);
  if (!job) {
    job = row;
    const policy = job.lineup;
    if (policy.catalogVersion !== catalog.version) throw new Error('schedule_catalog_mismatch');
    packageOn = policy.enabledBundleIds?.includes('franchises') === true;
    selectedCollections = new Set(policy.collections.map(collectionKey));
    supported = policy.channels.filter(channel => channel.enabled).map(channel => ({
      channel: channel.stock ? { id: channel.id, ...stock.get(channel.id), stock: true } : channel, pool: [],
    }));
    continue;
  }
  if (row.recordType === 'collection') {
    const id = collectionKey(row), serverKey = libraryKey(row);
    if (!selectedCollections.has(id)) throw new Error('schedule_collection_scope');
    if (!rawCollections.has(id)) rawCollections.set(id, { id, serverKey, title: row.title, childKeys: [] });
    const collection = rawCollections.get(id);
    if (collection.serverKey !== serverKey) throw new Error('schedule_collection_scope');
    collection.childKeys.push(...row.childKeys);
    continue;
  }
  if (packageOn || selectedCollections.size) indexed.push(row);
  for (const entry of supported) {
    if (filter.itemPasses(row, entry.channel, { manifest: membership, exclusiveRules: catalog.exclusiveRules,
      backend: job.providerKind, nowSec: Math.floor(job.nowMs / 1000) })) {
      if (++matches > 2000000) throw new Error('schedule_capacity');
      entry.pool.push(row);
    }
  }
}
if (!job) throw new Error('schedule_input_missing');

const history = new Map(Object.entries(job.history ?? {}));
const stored = new Map(history);
globalThis.localStorage = { getItem: key => stored.get(key) ?? null, setItem: (key, text) => stored.set(key, text) };
engine.setEpisodeOrder(job.lineup.schedule.episodeOrder);
const bundleChannelIDs = catalog.bundles.find(bundle => bundle.id === 'franchises')?.channelIDs ?? [];
const policy = job.lineup;
const enabledIDs = new Set(policy.enabledFranchiseIds), disabledIDs = new Set(policy.disabledFranchiseIds);
const switchedOffStock = franchises.switchedOffStockChannelIDs(definitions, enabledIDs, disabledIDs);
const gate = { packageOn, bundleChannelIDs, switchedOffStock };
const canAir = ({ channel, pool }) => pool.length && pool.length >= (channel.minItems ?? 50) && franchises.franchiseChannelVisible(channel, gate);
const staticChannels = supported.filter(entry => entry.channel.stock && canAir(entry)).map(({ channel }) => channel);
const collectionInputs = { raw: [...rawCollections.values()], indexByServer: collections.indexLibrary(indexed, libraryKey),
  staticChannels, enabledKeys: selectedCollections };
const dynamic = packageOn ? franchises.build({ definitions, packageOn, enabledIDs, disabledIDs, items: indexed, bundleChannelIDs,
  stockChannels: supported.filter(entry => entry.channel.stock && canAir(entry) && bundleChannelIDs.includes(entry.channel.id))
    .map(({ channel, pool }) => ({ ...channel, itemPool: pool })),
  // Published shared lineups predate the browser's franchise-number freeze.
  // Keep their established admission rules when rebuilding from the index.
  keepAll: true,
  itemKey, manifest: membership, exclusiveRules: catalog.exclusiveRules, collections: collectionInputs,
}) : collections.materialize(collections.buildCandidates(collectionInputs.raw, collectionInputs.indexByServer, {
  classify: true, staticChannels, enabledKeys: selectedCollections, itemKey, manifest: membership,
}));

const airing = supported.map(({ channel, pool }) => ({ channel, pool: dynamic.stockAdditions?.has(channel.id)
  ? [...pool, ...dynamic.stockAdditions.get(channel.id)] : pool })).filter(canAir);
const channelIds = new Set(airing.map(({ channel }) => channel.id)), channelNumbers = new Set(airing.map(({ channel }) => channel.number ?? channel.id));
let dynamicConflicts = 0;
for (const channel of dynamic.channels) {
  if (!canAir({ channel, pool: channel.itemPool })) continue;
  if (channelIds.has(channel.id) || channelNumbers.has(channel.number)) { dynamicConflicts++; continue; }
  channelIds.add(channel.id); channelNumbers.add(channel.number);
  airing.push({ channel, pool: channel.itemPool });
}
// Collection resolution above uses native keys. Namespace each shared item once for scheduling.
const keyed = new WeakSet();
for (const { pool } of airing) for (const row of pool) {
  if (keyed.has(row)) continue;
  keyed.add(row);
  row.ratingKey = itemKey(row);
  if (row.showKey) row.showKey = sourcesKey(row.providerServerId, row.libraryId, row.showKey);
}
const current = engine.startOfLocalDayMs(job.nowMs);
const yesterday = engine.startOfLocalDayMs(current - 1);
const tomorrow = engine.startOfNextLocalDayMs(current);
const days = [yesterday, current, tomorrow];
const dayKeys = days.map(engine.localDayKey);

// Walk actual elapsed minutes in the worker's local timezone. Repeated hours
// keep their policy and skipped hours never introduce a window on DST days.
const hourChanges = [];
const horizon = engine.startOfNextLocalDayMs(engine.startOfNextLocalDayMs(tomorrow)) / 1000;
for (let at = yesterday / 1000; at < horizon; at += 60) {
  const hour = new Date(at * 1000).getHours();
  if (hourChanges.at(-1)?.hour !== hour) hourChanges.push({ at, hour });
}
let timedChannels = 0;
for (const entry of airing) {
  const restrictions = entry.channel.timeRestrictions, watershed = policy.schedule.watershed;
  if (!restrictions && !watershed) continue;
  const allowed = new Map(), windows = [];
  let previousFlags;
  for (const { at, hour } of hourChanges) {
    const flags = filter.channelTimeFlags(restrictions, hour, watershed);
    if (flags === previousFlags) continue;
    previousFlags = flags;
    if (!allowed.has(flags)) {
      const pool = filter.filterChannelPool(entry.pool, restrictions, hour, watershed);
      allowed.set(flags, pool.length === entry.pool.length ? null : new Set(pool));
    }
    windows.push({ at, allowed: allowed.get(flags) });
  }
  if ([...allowed.values()].every(set => set === null)) continue;
  timedChannels++;
  entry.timing = {
    allows(item, start, duration) {
      const end = start + duration;
      if (start < windows[0].at || end > horizon) return false;
      let index = windows.findLastIndex(window => window.at <= start);
      // A show can run over a boundary only while it remains eligible.
      for (; index < windows.length && windows[index].at < end; index++) {
        const set = windows[index].allowed;
        if (set && !set.has(item)) return false;
      }
      return true;
    },
    nextChange: at => windows.find(window => window.at > at)?.at,
  };
}
let blocks = 0;
for (const day of days) {
  for (const blockList of engine.packLineupDay(airing, null, day, 'canonical').values()) blocks += blockList.length;
  if (blocks > 170000) throw new Error('schedule_capacity');
}
const manifests = Object.fromEntries([...stored].filter(([key]) => dayKeys.some(day => key.endsWith('_' + day))));
const visibleBundles = catalog.bundles.filter(bundle => policy.enabledBundleIds?.includes(bundle.id));
const channels = airing.map(({ channel }) => {
  const bundled = visibleBundles.find(bundle => bundle.channelIDs.includes(channel.id) ||
    (bundle.id === 'franchises' && (channel.foundFranchise || channel.collection && channel.category === 'franchises')));
  const bundle = bundled ? { id: bundled.id, name: bundled.name } :
    channel.collection ? { id: 'other-collections', name: 'OTHER COLLECTIONS' } : undefined;
  return { id: channel.id, number: channel.number ?? channel.id, name: channel.name, ...(bundle && { bundle }) };
});
process.stdout.write(JSON.stringify({ from: current, until: tomorrow, windowUntil: engine.startOfNextLocalDayMs(tomorrow),
  dayKeys, channels, blocks, manifests,
  limitations: { timedChannels,
    unavailableCollections: selectedCollections.size - rawCollections.size, dynamicConflicts, dynamicOverCap: dynamic.overCap + dynamic.overCapFound } }));
