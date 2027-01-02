// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
import { sourceCodecs } from './source-codecs.mjs';
import { createPlexJsonClient, PlexAccessError } from './plex-client.mjs';
import { createPlexSelectionReader } from './plex-selection.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import channelFilter from '../scripts/nostalgex-channel-filter.cjs';
import '../scripts/nostalgex-collections.js';
import '../scripts/nostalgex-daily-manifest.js';

const { fetchPlexPaged, plexWindowPath } = globalThis.NostalgexCollections;
const { minutesFromPlexMs, exactSecondsFromPlexMs } = globalThis.NostalgexDailyManifest;
const pageSize = 50;
const fail = code => { throw new PlexAccessError(code); };
const plexId = value => (typeof value === 'string' || Number.isSafeInteger(value)) && /^\d{1,24}$/.test(String(value));
export function plexGuidePlaybackReference({ providerKind, providerServerId, libraryId, ratingKey }) {
  if (providerKind !== 'plex' || typeof ratingKey !== 'string' || !plexId(ratingKey)) return null;
  return { providerKind, providerServerId, libraryId, ratingKey, metadataPath: `/library/metadata/${ratingKey}` };
}
const text = (value, maximum) => typeof value === 'string' ? value.slice(0, maximum) : '';
const number = value => Number.isFinite(value) && value >= 0 ? value : 0;
const tmdbId = row => number(channelFilter.parseTmdbIdFromPlex({ guid: text(row.guid, 1024),
  parentGuid: text(row.parentGuid, 1024), grandparentGuid: text(row.grandparentGuid, 1024),
  Guid: Array.isArray(row.Guid) ? row.Guid.filter(value => typeof value?.id === 'string') : [] }, row.type === 'episode')) || null;

function itemMetadata(row) {
  return {
    title: text(row.title, 256), year: number(row.year), studio: text(row.studio, 128),
    rating: number(row.rating), userRating: number(row.userRating), contentRating: text(row.contentRating, 64),
    genres: Array.isArray(row.Genre) ? row.Genre.slice(0, 32).map(row => text(row?.tag, 96)).filter(Boolean) : [],
    countries: Array.isArray(row.Country) ? row.Country.slice(0, 32).map(row => text(row?.tag, 96)).filter(Boolean) : [],
    tmdbID: tmdbId(row),
    originallyAvailableAt: text(row.originallyAvailableAt, 32),
  };
}

function program(row, library, source, show) {
  // Shared Plex playback selects mediaIndex=0. Use that episode's runtime
  // when Plex supplies it, since the episode-level duration can disagree.
  const media = show ? row.Media?.[0] : null;
  const durationMs = number(media?.duration) ||
    (media?.Part?.length === 1 ? number(media.Part[0]?.duration) : 0) || number(row.duration);
  const duration = minutesFromPlexMs(durationMs);
  if (duration <= 0) return null;
  const metadata = show ?? itemMetadata(row);
  const musicSection = /music.?video|^music$|^mv[s]?$/i.test(library.name.trim());
  const musicVideo = musicSection || (!show && duration <= 10 && metadata.genres.some(genre => /music/i.test(genre)));
  const season = number(row.parentIndex), episode = number(row.index);
  return { ...metadata, ...sourceCodecs(row.Media?.[0]), title: metadata.title || 'Unknown', type: show ? 'episode' : 'movie',
    providerKind: source.providerKind, providerServerId: source.providerServerId, libraryId: library.id, ratingKey: String(row.ratingKey),
    librarySource: musicVideo ? 'musicVideo' : show ? 'tv' : 'movie', duration,
    genres: musicSection && !metadata.genres.some(genre => /music/i.test(genre)) ? [...metadata.genres, 'Music Video'] : metadata.genres,
    exactDurationSeconds: exactSecondsFromPlexMs(durationMs), viewCount: number(row.viewCount), addedAt: number(row.addedAt),
    summary: text(row.summary, 1024), ...(show ? { showKey: String(row.grandparentRatingKey), episodeTitle: text(row.title, 256),
      season, episode, tmdbID: metadata.tmdbID ?? tmdbId(row),
      seTag: `${season ? 'S' + String(season).padStart(2, '0') : ''}${episode ? 'E' + String(episode).padStart(2, '0') : ''}`,
      originallyAvailableAt: text(row.originallyAvailableAt, 32) || metadata.originallyAvailableAt } : {}) };
}

export function createPlexLibraryScan({ clientId, fetch }) {
  const request = createPlexJsonClient({ clientId, fetch, timeoutMs: 15000 });
  return async function scan({ consent, draft }, { check, append, signal }) {
    let requests = 0;
    const reader = createPlexSelectionReader({ async json(url, token) {
      for (let attempt = 0; ; attempt++) {
        await check();
        if (++requests > 6000) fail('index_capacity');
        let data;
        try { data = await request(url, token, { signal }); }
        catch (error) {
          if (attempt >= 2 || !error.retryable) throw error;
          await delay(250 * (attempt + 1), undefined, { signal });
          continue;
        }
        await check();
        return data;
      }
    } });

    for (const source of await reader.indexSources(consent)) {
      const { libraries, getPage } = await source.open();
      const selectedCollections = new Set((draft?.lineup.collections ?? [])
        .filter(collection => collection.providerServerId === source.grant.providerServerId).map(collection => collection.collectionId));
      const foundCollections = new Set();
      for (const library of libraries) {
        if (!plexId(library.id)) fail('index_invalid_page');
        async function pages(path, onPage, allowMixedChildren = false) {
          return fetchPlexPaged(async (endpoint, win) => {
            const result = await getPage(plexWindowPath(endpoint, win));
            const page = result?.MediaContainer;
            if (!page || (page.librarySectionID !== undefined && String(page.librarySectionID) !== library.id) ||
                (page.offset !== undefined && page.offset !== win.start) ||
                (!Array.isArray(page.Metadata) && !(page.Metadata == null && page.size === 0)) ||
                (page.Metadata?.length ?? 0) > win.size || page.Metadata?.some(row => !plexId(row?.ratingKey) ||
                  (!allowMixedChildren && row.librarySectionID !== undefined && String(row.librarySectionID) !== library.id))) fail('index_invalid_page');
            return result;
          }, path, 'Metadata', pageSize, { requireComplete: true, maxPages: 2001, onPage });
        }
        const root = `/library/sections/${library.id}/all?includeGuids=1`;
        if (selectedCollections.size) {
          await pages(`/library/sections/${library.id}/collections`, async rows => {
            for (const collection of rows) {
              const collectionId = String(collection.ratingKey);
              if (!selectedCollections.has(collectionId)) continue;
              if (foundCollections.has(collectionId) || collection.type !== 'collection') fail('index_invalid_page');
              foundCollections.add(collectionId);
              await pages(`/library/collections/${collectionId}/children`, children => append([{
                recordType: 'collection', collectionId, title: text(collection.title, 256),
                providerKind: source.grant.providerKind, providerServerId: source.grant.providerServerId, libraryId: library.id,
                childKeys: children.filter(child => child.librarySectionID === undefined || String(child.librarySectionID) === library.id)
                  .map(child => String(child.ratingKey)),
              }]), true);
            }
          });
        }
        if (library.type === 'movie') {
          await pages(root + '&type=1', rows => {
            if (rows.some(row => row.type !== 'movie')) fail('index_invalid_page');
            return append(rows.map(row => program(row, library, source.grant)).filter(Boolean));
          });
          continue;
        }
        const shows = new Map();
        await pages(root + '&type=2', rows => {
          for (const row of rows) {
            if (row.type !== 'show') fail('index_invalid_page');
            if (shows.size >= 20000) fail('index_capacity');
            shows.set(String(row.ratingKey), itemMetadata(row));
          }
        });
        if (!shows.size) continue;
        function episodes(rows, parent) {
          return append(rows.map(row => {
            const showId = String(row.grandparentRatingKey ?? parent);
            const show = shows.get(showId);
            if (row.type !== 'episode' || !show || (parent && parent !== showId)) fail('index_invalid_page');
            return program({ ...row, grandparentRatingKey: showId }, library, source.grant, show);
          }).filter(Boolean));
        }
        try {
          await pages(root + '&type=4', (rows, offset) => {
            if (offset === 0 && (!rows.length || rows.every(row => row.type === 'show'))) fail('index_bulk_unsupported');
            return episodes(rows);
          });
        } catch (error) {
          if (error.code !== 'index_bulk_unsupported') throw error;
          for (const showId of shows.keys()) {
            await pages(`/library/metadata/${showId}/allLeaves?includeGuids=1`, rows => episodes(rows, showId));
          }
        }
      }
    }
  };
}
