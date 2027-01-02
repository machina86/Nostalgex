// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
import { sourceCodecs } from './source-codecs.mjs';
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
  const showKey = playback.providerKind === 'plex' && typeof item.showKey === 'string' &&
    /^\d{1,24}$/.test(item.showKey) && item.showKey !== playback.ratingKey ? item.showKey : undefined;
  return {
    ...sourceCodecs(item),
    type: item.type, title: text(item.title, 192), contentRating: text(item.contentRating, 32),
    ...(item.type === 'episode' ? { episodeTitle: text(item.episodeTitle, 128),
      season: positiveInt(item.season) ? item.season : 0, episode: positiveInt(item.episode) ? item.episode : 0,
      ...(showKey ? { showKey } : {}) } : {}),
    playback,
  };
}

export function createGuideReader({ canonical, credentials, channelSchedule, libraryIndex, playbackReference, now = Date.now }) {
  const cursorKey = randomBytes(32);
  const administratorCursors = new WeakMap();
  let reading = false;
  function readGuide(secret, query) {
    return read(query, verified => {
      const device = credentials.getScopedDevice(secret);
      const libraries = authorizedLibraries(verified, device);
      if (!libraries.length) return null;
      const { id, scopeEpoch, grant, grantValidUntil } = device;
      return { id, scope: { scopeEpoch, grant }, validUntil: grantValidUntil,
        sources: [[grant.providerServerId, { kind: grant.providerKind, libraries }]] };
    }, scopeEpoch => credentials.getScopedDevice(secret)?.scopeEpoch === scopeEpoch);
  }
  readGuide.forAdministrator = (actor, query) => {
    if (actor?.role !== 'admin' || !actor.isCurrent()) fail('guide_access_required');
    if (!administratorCursors.has(actor.binding)) administratorCursors.set(actor.binding, randomBytes(32).toString('base64url'));
    return read(query, verified => {
      if (!actor.isCurrent() || !verified?.consent.sources.length) return null;
      return { id: administratorCursors.get(actor.binding), scope: verified.scopeEpoch, validUntil: verified.verifiedUntil,
        sources: verified.consent.sources.map(({ grant }) =>
          [grant.providerServerId, { kind: grant.providerKind, libraries: grant.libraryIds }]) };
    }, () => actor.isCurrent(), true);
  };
  readGuide.forBrowser = (actor, query) => read(query, verified => {
    if (!actor.isCurrent() || verified?.scopeEpoch !== actor.scopeEpoch ||
        !verified.consent.sources.length || verified.consent.sources.some(({ grant }) => grant.principalId !== actor.principal)) return null;
    return { id: actor.id, scope: verified.scopeEpoch, validUntil: actor.expiresAt,
      sources: verified.consent.sources.map(({ grant }) =>
        [grant.providerServerId, { kind: grant.providerKind, libraries: grant.libraryIds }]) };
  }, scopeEpoch => actor.isCurrent() && actor.scopeEpoch === scopeEpoch, true);
  return readGuide;

  async function read(query, accessFor, canWaitForVerification, browseByDefault = false) {
    const { fromSec, toSec, channelIds, allChannels, cursor, ifCacheTag } = query ?? {};
    const selectChannels = channelIds === undefined;
    const browseLineup = selectChannels && (browseByDefault || allChannels === true);
    if (!positiveInt(fromSec) || !positiveInt(toSec) || fromSec >= toSec ||
        toSec - fromSec > maxWindow ||
        (allChannels !== undefined && (typeof allChannels !== 'boolean' || !selectChannels)) ||
        (!selectChannels && (!Array.isArray(channelIds) || !channelIds.length || channelIds.length > maxChannels ||
          ![...channelIds].every(positiveInt) || new Set(channelIds).size !== channelIds.length)) ||
        (cursor !== undefined && (typeof cursor !== 'string' || !/^[1-9]\d{0,5}\.[\w-]{43}$/.test(cursor))) ||
        (ifCacheTag !== undefined && (cursor !== undefined || typeof ifCacheTag !== 'string' || !/^[\w-]{43}$/.test(ifCacheTag)))) {
      fail('invalid_guide_window');
    }
    function currentAccess() {
      const current = canonical.getVerifiedLineup();
      if (!current) {
        const status = canonical.status();
        // Maintenance temporarily withholds verification for published lineups.
        // A caller with current authorization for that scope can retry, but
        // cannot receive any guide data or extend its existing expiry yet.
        if (status.state === 'published' && canWaitForVerification(status.scopeEpoch)) fail('guide_verification_pending');
        fail('guide_access_required');
      }
      const access = accessFor(current);
      if (!access) fail('guide_access_required');
      return { current, access };
    }
    // A renewed grant keeps the same scope and guide content. Its expiry
    // bounds the response lease but does not identify a snapshot or page.
    const { access: { validUntil: _validUntil, ...access } } = currentAccess();
    const sources = new Map(access.sources);
    const window = channelSchedule.openWindow(fromSec, toSec);
    if (!window) fail(cursor ? 'guide_cursor_stale' : 'guide_unavailable');
    const channelSet = selectChannels ? null : new Set([...channelIds].sort((a, b) => a - b));
    const cursorContext = JSON.stringify([window.generation, window.scope, access.id, access.scope, access.sources, fromSec, toSec,
      channelSet ? [...channelSet] : null, browseLineup]);
    const signature = position => createHmac('sha256', cursorKey).update(cursorContext).update('.' + position).digest('base64url');
    const cacheTag = signature('snapshot');
    function metadata() {
      const { current, access: { validUntil: accessValidUntil, ...verifiedAccess } } = currentAccess();
      if (!isDeepStrictEqual(verifiedAccess, access)) fail('guide_access_required');
      if (!window.isCurrent()) fail(cursor ? 'guide_cursor_stale' : 'guide_unavailable');
      const serverTimeSec = Math.floor(now() / 1000);
      const validUntil = Math.min(serverTimeSec + 60, current.verifiedUntil, accessValidUntil, window.validUntil);
      if (!(validUntil > serverTimeSec)) fail('guide_unavailable');
      return { configRevision: window.scope.configRevision, generation: window.generation,
        fromSec, toSec, serverTimeSec, validUntil, cacheTag };
    }
    // The tag is scoped to the authenticated reader and exact guide window.
    // Renewing its validity only needs the current schedule and access checks.
    if (ifCacheTag === cacheTag) return { ...metadata(), unchanged: true };
    if (reading) fail('guide_busy');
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
        if (!sources.get(item.providerServerId)?.libraries.includes(item.libraryId)) continue;
        if (selectChannels && !browseLineup && !selected.has(channel.id)) {
          if (selected.size === maxChannels) break;
          selected.add(channel.id);
        }
        if (seen++ < skip) continue;
        if (blocks.length === pageSize) { more = true; break; }
        const bundle = channel.bundle ? { id: text(channel.bundle.id, 64), name: text(channel.bundle.name, 128) } : undefined;
        blocks.push({ channel: { id: channel.id, number: channel.number, name: text(channel.name, 128), ...(bundle && { bundle }) },
          startSec, endSec, ratingKey });
        items.set(ratingKey, null);
      }

      if (items.size) {
        for await (const row of libraryIndex.readItems(window.scope)) {
          const source = sources.get(row.providerServerId);
          if (row.providerKind !== source?.kind || !source.libraries.includes(row.libraryId)) continue;
          const key = scheduleItemKey(row);
          if (items.has(key)) {
            if (items.get(key)) fail('guide_unavailable');
            items.set(key, projectItem(row, playbackReference(row)));
          }
        }
        if ([...items.values()].some(item => !item)) fail('guide_unavailable');
      }

      const next = skip + blocks.length;
      const page = { ...metadata(), nextCursor: more ? next + '.' + signature(next) : null,
        airings: blocks.map(({ ratingKey, ...block }) => ({ ...block, ...items.get(ratingKey) })) };
      if (Buffer.byteLength(JSON.stringify(page)) > maxPageBytes) fail('guide_unavailable');
      return page;
    } catch (error) {
      if (error instanceof GuideReadError) throw error;
      fail('guide_unavailable');
    } finally { reading = false; }
  };
}
