// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
// Runs in a separate Node process so the existing scheduler sees the lineup timezone.
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import filter from '../scripts/nostalgex-channel-filter.cjs';
import '../scripts/nostalgex-daily-manifest.js';

const engine = globalThis.NostalgexDailyManifest;
const membership = JSON.parse(await readFile(new URL('../channels-memberships.json', import.meta.url), 'utf8'));
const catalog = JSON.parse(await readFile(new URL('../channels.json', import.meta.url), 'utf8'));
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
const stock = new Map(catalog.channels.map(channel => [channel.id, channel]));
const sourcesKey = (...ids) => Buffer.from(JSON.stringify(ids)).toString('base64url');

let job, entries, supported, limited, matches = 0;
for await (const line of lines) {
  const row = JSON.parse(line);
  if (!job) {
    job = row;
    const policy = job.lineup;
    if (policy.catalogVersion !== catalog.version) throw new Error('schedule_catalog_mismatch');
    entries = policy.channels.filter(channel => channel.enabled).map(channel => ({
      channel: channel.stock ? stock.get(channel.id) : channel, pool: [],
    }));
    limited = entries.filter(({ channel }) => channel.timeRestrictions).length;
    supported = entries.filter(({ channel }) => !channel.timeRestrictions);
    continue;
  }
  if (!supported.length) continue;
  const { schedule } = job.lineup;
  if (schedule.watershed && ['R', 'NC-17', 'TV-MA'].includes(filter.usContentRating(row.contentRating, row.type))) continue;
  const item = { ...row, ratingKey: sourcesKey(row.providerServerId, row.libraryId, row.ratingKey),
    showKey: row.showKey ? sourcesKey(row.providerServerId, row.libraryId, row.showKey) : undefined };
  for (const entry of supported) {
    if (filter.itemPasses(row, entry.channel, { manifest: membership, exclusiveRules: catalog.exclusiveRules,
      backend: job.providerKind, nowSec: Math.floor(job.nowMs / 1000) })) {
      if (++matches > 2000000) throw new Error('schedule_capacity');
      entry.pool.push(item);
    }
  }
}
if (!job) throw new Error('schedule_input_missing');

const history = new Map(Object.entries(job.history ?? {}));
const stored = new Map(history);
globalThis.localStorage = { getItem: key => stored.get(key) ?? null, setItem: (key, text) => stored.set(key, text) };
engine.setEpisodeOrder(job.lineup.schedule.episodeOrder);
const airing = supported.filter(({ channel, pool }) => pool.length && pool.length >= (channel.minItems ?? 50));
const current = engine.startOfLocalDayMs(job.nowMs);
const yesterday = engine.startOfLocalDayMs(current - 1);
const tomorrow = engine.startOfNextLocalDayMs(current);
const days = [yesterday, current, tomorrow];
const dayKeys = days.map(engine.localDayKey);
let blocks = 0;
for (const day of days) {
  for (const blockList of engine.packLineupDay(airing, null, day, 'canonical').values()) blocks += blockList.length;
  if (blocks > 170000) throw new Error('schedule_capacity');
}
const manifests = Object.fromEntries([...stored].filter(([key]) => dayKeys.some(day => key.endsWith('_' + day))));
const channels = airing.map(({ channel }) => ({ id: channel.id, number: channel.number ?? channel.id, name: channel.name }));
process.stdout.write(JSON.stringify({ from: current, until: tomorrow, channels, blocks, manifests,
  limitations: { timeRestrictedChannels: limited, conservativeWatershed: job.lineup.schedule.watershed,
    selectedCollections: job.lineup.collections.length, enabledFranchises: job.lineup.enabledFranchiseIds.length } }));
