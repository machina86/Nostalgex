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
const catalog = filter.withAddOns(JSON.parse(await readFile(new URL('../channels.json', import.meta.url), 'utf8')), ['countries']);
const definitions = JSON.parse(await readFile(new URL('../franchises.json', import.meta.url), 'utf8'));
const collections = globalThis.NostalgexCollections;
const franchises = globalThis.NostalgexFranchiseLineup;
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
const stock = new Map(catalog.channels.map(channel => [channel.id, channel]));
const libraryKey = row => sourcesKey(row.providerServerId, row.libraryId);
const collectionKey = row => sourcesKey(row.providerServerId, row.collectionId);
const indexed = [], rawCollections = new Map();
const historyByChannel = new Map(), unavailable = new Set();
let days, dayKeys;

let job, supported, packageOn, selectedCollections, matches = 0;
for await (const line of lines) {
  const row = JSON.parse(line);
  if (!job) {
    job = row;
    const policy = job.lineup;
    const current = engine.startOfLocalDayMs(job.nowMs);
    days = [engine.startOfLocalDayMs(current - 1), current, engine.startOfNextLocalDayMs(current)];
    dayKeys = days.map(engine.localDayKey);
    for (const [key, text] of Object.entries(job.history?.manifests ?? {})) {
      const manifest = JSON.parse(text);
      if (!dayKeys.includes(manifest.dayKey)) continue;
      if (!historyByChannel.has(manifest.channelId)) historyByChannel.set(manifest.channelId, []);
      historyByChannel.get(manifest.channelId).push({ key, text, blocks: manifest.blocks });
      for (const { ratingKey } of manifest.blocks) unavailable.add(ratingKey);
    }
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
  if (unavailable.size) unavailable.delete(itemKey(row));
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

const stored = new Map();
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

const publishedChannels = job.history?.channels ?? [];
const hasRemainingSlots = id => historyByChannel.get(id)?.some(({ blocks }) => blocks.some(block => block.endSec * 1000 > job.nowMs));
const reservedNumbers = new Map(publishedChannels.filter(channel => hasRemainingSlots(channel.id))
  .map(channel => [channel.number, channel]));
const airing = supported.map(({ channel, pool }) => ({ channel, pool: dynamic.stockAdditions?.has(channel.id)
  ? [...pool, ...dynamic.stockAdditions.get(channel.id)] : pool })).filter(entry => {
  const reserved = reservedNumbers.get(entry.channel.number ?? entry.channel.id);
  return canAir(entry) && (!reserved || (reserved.id === entry.channel.id && reserved.dynamicKey === undefined));
});
const channelIds = new Set(airing.map(({ channel }) => channel.id)), channelNumbers = new Set(airing.map(({ channel }) => channel.number ?? channel.id));
const configuredIds = new Set(channelIds), configuredNumbers = new Set(channelNumbers);
const retain = id => {
  for (const { key, text } of historyByChannel.get(id) ?? []) stored.set(key, text);
};
for (const { channel } of airing) retain(channel.id);

const candidates = dynamic.channels.map(channel => ({ channel, pool: channel.itemPool })).filter(canAir);
const dynamicKey = channel => channel.collection ? 'c:' + channel.collectionID : 'f:' + channel.franchiseID;
function dynamicIdBase(id) {
  if (id >= collections.ID_BASE) return collections.ID_BASE;
  if (id >= collections.FRANCHISE_COLLECTION_ID_BASE) return collections.FRANCHISE_COLLECTION_ID_BASE;
  return collections.FOUND_ID_BASE;
}
function addChannel(channel, pool, description) {
  channelIds.add(channel.id);
  channelNumbers.add(description?.number ?? channel.number ?? channel.id);
  airing.push({ channel, pool, description });
}

// A scan can change which collections qualify and shift generated IDs and numbers.
// Reserve published identities before allocating positions to new channels.
for (const published of publishedChannels) {
  if (channelIds.has(published.id)) continue;
  let possible = [];
  if (published.dynamicKey !== undefined) {
    possible = candidates.filter(({ channel }) => published.dynamicKey === dynamicKey(channel));
  } else if (published.id >= collections.DYNAMIC_BASE) {
    // Older schedules only stored the generated ID and guide label. Match within the same ID range.
    possible = candidates.filter(({ channel }) => channel.name === published.name &&
      dynamicIdBase(channel.id) === dynamicIdBase(published.id));
  }
  const match = possible.find(({ channel }) => channel.id === published.id) ?? (possible.length === 1 ? possible[0] : undefined);
  if (match && !channelNumbers.has(published.number)) {
    retain(published.id);
    addChannel({ ...match.channel, id: published.id }, match.pool, { ...published, dynamicKey: dynamicKey(match.channel) });
    candidates.splice(candidates.indexOf(match), 1);
  } else if (hasRemainingSlots(published.id)) {
    retain(published.id);
    addChannel(published, [], published);
  }
}

function allocate(value, used, first, capacity) {
  if (!used.has(value)) return value;
  for (let candidate = first; candidate < first + capacity; candidate++) {
    if (!used.has(candidate)) return candidate;
  }
  return null;
}
let dynamicConflicts = 0;
for (const { channel, pool } of candidates) {
  if (configuredIds.has(channel.id) || configuredNumbers.has(channel.number)) { dynamicConflicts++; continue; }
  const franchise = channel.category === 'franchises';
  const capacity = franchise ? collections.FRANCHISE_CAPACITY : collections.CAPACITY;
  const firstNumber = franchise ? collections.FRANCHISE_NUMBER_BASE : collections.NUMBER_BASE;
  const firstId = dynamicIdBase(channel.id);
  const id = allocate(channel.id, channelIds, firstId, capacity);
  const number = allocate(channel.number, channelNumbers, firstNumber, capacity);
  if (id === null || number === null) { dynamicConflicts++; continue; }
  addChannel({ ...channel, id, number }, pool);
}
// Collection resolution above uses native keys. Namespace each shared item once for scheduling.
const keyed = new WeakSet();
for (const { pool } of airing) for (const row of pool) {
  if (keyed.has(row)) continue;
  keyed.add(row);
  row.ratingKey = itemKey(row);
  if (row.showKey) row.showKey = sourcesKey(row.providerServerId, row.libraryId, row.showKey);
}
const [yesterday, current, tomorrow] = days;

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
  for (const blockList of engine.packLineupDay(airing, null, day, 'canonical', { preservePublished: true }).values()) blocks += blockList.length;
  if (blocks > 170000) throw new Error('schedule_capacity');
}
const manifests = Object.fromEntries([...stored].filter(([key]) => dayKeys.some(day => key.endsWith('_' + day))));
const visibleBundles = catalog.bundles.filter(bundle => policy.enabledBundleIds?.includes(bundle.id));
const channels = airing.map(({ channel, description }) => {
  if (description) return description;
  const bundled = visibleBundles.find(bundle => bundle.channelIDs.includes(channel.id) ||
    (bundle.id === 'franchises' && (channel.foundFranchise || channel.collection && channel.category === 'franchises')));
  const bundle = bundled ? { id: bundled.id, name: bundled.name } :
    channel.collection ? { id: 'other-collections', name: 'OTHER COLLECTIONS' } : undefined;
  return { id: channel.id, number: channel.number ?? channel.id, name: channel.name, ...(bundle && { bundle }),
    ...(channel.collection || channel.foundFranchise ? { dynamicKey: dynamicKey(channel) } : {}) };
});
process.stdout.write(JSON.stringify({ from: current, until: tomorrow, windowUntil: engine.startOfNextLocalDayMs(tomorrow),
  dayKeys, channels, blocks, manifests, unavailable: [...unavailable],
  limitations: { timedChannels,
    unavailableCollections: selectedCollections.size - rawCollections.size, dynamicConflicts, dynamicOverCap: dynamic.overCap + dynamic.overCapFound } }));
