// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { allowsLibraryRead } from './access-policy.mjs';
import { parseScheduleItemKey, scheduleItemKey } from './schedule-item-key.mjs';

const pageSize = 48;
const maxWindow = 6 * 3600;
const maxChannels = 16;
const maxPageBytes = 128 * 1024;
const positiveInt = value => Number.isSafeInteger(value) && value > 0;
const text = (value, max) => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, '').slice(0, max) : '';
const fail = code => { throw new GuideReadError(code); };

export class GuideReadError extends Error {
  constructor(code) { super(code); this.code = code; }
}

function authorizedLibraries(verified, device) {
  if (!verified || !device || device.scopeEpoch !== verified.scopeEpoch) return [];
  const source = verified.consent.sources.find(({ grant }) => grant.providerServerId === device.grant.providerServerId);
  if (!source) return [];
  const { libraryIds, ...identity } = source.grant;
  return libraryIds.filter(libraryId => allowsLibraryRead(device.grant, { ...identity, libraryId })).sort();
}

function projectItem(item, playback) {
  if (!playback || (item.type !== 'movie' && item.type !== 'episode')) fail('guide_unavailable');
  return {
    type: item.type, title: text(item.title, 192), contentRating: text(item.contentRating, 32),
    ...(item.type === 'episode' ? { episodeTitle: text(item.episodeTitle, 128),
      season: positiveInt(item.season) ? item.season : 0, episode: positiveInt(item.episode) ? item.episode : 0 } : {}),
    playback,
  };
}

// The network adapter will own ingress policy and transport. This reader takes
// a device secret and server-owned stores, and has no browser session path.
export function createGuideReader({ canonical, credentials, channelSchedule, libraryIndex, playbackReference, now = Date.now }) {
  const cursorKey = randomBytes(32);
  let reading = false;
  return async function readGuide(secret, query) {
    const { fromSec, toSec, channelIds, cursor } = query ?? {};
    const selectChannels = channelIds === undefined;
    if (!positiveInt(fromSec) || !positiveInt(toSec) || fromSec >= toSec ||
        toSec - fromSec > maxWindow ||
        (!selectChannels && (!Array.isArray(channelIds) || !channelIds.length || channelIds.length > maxChannels ||
          ![...channelIds].every(positiveInt) || new Set(channelIds).size !== channelIds.length)) ||
        (cursor !== undefined && (typeof cursor !== 'string' || !/^[1-9]\d{0,5}\.[\w-]{43}$/.test(cursor)))) fail('invalid_guide_window');
    const device = credentials.getScopedDevice(secret);
    const verified = device && canonical.getVerifiedLineup();
    const libraries = authorizedLibraries(verified, device);
    if (!libraries.length) fail('guide_access_required');
    const window = channelSchedule.openWindow(fromSec, toSec);
    if (!window) fail(cursor ? 'guide_cursor_stale' : 'guide_unavailable');
    if (reading) fail('guide_busy');

    const channelSet = selectChannels ? null : new Set([...channelIds].sort((a, b) => a - b));
    const cursorContext = JSON.stringify([window.generation, window.scope, device.id, device.grant, libraries, fromSec, toSec,
      channelSet ? [...channelSet] : null]);
    const signature = position => createHmac('sha256', cursorKey).update(cursorContext).update('.' + position).digest('base64url');
    let skip = 0;
    if (cursor) {
      const [position, digest] = cursor.split('.');
      if (!timingSafeEqual(Buffer.from(digest), Buffer.from(signature(position)))) fail('guide_cursor_stale');
      skip = Number(position);
    }

    reading = true;
    try {
      const blocks = [], items = new Map(), selected = new Set();
      let seen = 0, more = false;
      for (const { channel, ratingKey, startSec, endSec } of window.airings(channelSet)) {
        const item = parseScheduleItemKey(ratingKey);
        if (!item || !positiveInt(startSec) || !positiveInt(endSec) || endSec <= startSec ||
            !positiveInt(channel.id) || !positiveInt(channel.number)) fail('guide_unavailable');
        if (item.providerServerId !== device.grant.providerServerId || !libraries.includes(item.libraryId)) continue;
        if (selectChannels && !selected.has(channel.id)) {
          if (selected.size === maxChannels) break;
          selected.add(channel.id);
        }
        if (seen++ < skip) continue;
        if (blocks.length === pageSize) { more = true; break; }
        blocks.push({ channel: { id: channel.id, number: channel.number, name: text(channel.name, 128) },
          startSec, endSec, ratingKey });
        items.set(ratingKey, null);
      }

      if (items.size) {
        for await (const row of libraryIndex.readItems(window.scope)) {
          if (row.providerKind !== device.grant.providerKind || row.providerServerId !== device.grant.providerServerId ||
              !libraries.includes(row.libraryId)) continue;
          const key = scheduleItemKey(row);
          if (items.has(key)) {
            if (items.get(key)) fail('guide_unavailable');
            items.set(key, projectItem(row, playbackReference(row)));
          }
        }
        if ([...items.values()].some(item => !item)) fail('guide_unavailable');
      }

      const currentDevice = credentials.getScopedDevice(secret);
      const current = canonical.getVerifiedLineup();
      if (!isDeepStrictEqual(currentDevice, device) || !isDeepStrictEqual(authorizedLibraries(current, currentDevice), libraries)) {
        fail('guide_access_required');
      }
      if (!window.isCurrent()) fail(cursor ? 'guide_cursor_stale' : 'guide_unavailable');
      const serverTimeSec = Math.floor(now() / 1000);
      const validUntil = Math.min(serverTimeSec + 60, current.verifiedUntil, device.grantValidUntil, window.validUntil);
      if (!(validUntil > serverTimeSec)) fail('guide_unavailable');
      const next = skip + blocks.length;
      const page = { configRevision: window.scope.configRevision, generation: window.generation,
        fromSec, toSec, serverTimeSec, validUntil, nextCursor: more ? next + '.' + signature(next) : null,
        airings: blocks.map(({ ratingKey, ...block }) => ({ ...block, ...items.get(ratingKey) })) };
      if (Buffer.byteLength(JSON.stringify(page)) > maxPageBytes) fail('guide_unavailable');
      return page;
    } catch (error) {
      if (error instanceof GuideReadError) throw error;
      fail('guide_unavailable');
    } finally { reading = false; }
  };
}
