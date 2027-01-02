// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
(function (global) {
  'use strict';

  async function readWindow(read, signal, previous, clock = Date.now, elapsed = () => performance.now()) {
    const deadline = elapsed() + 40000;
    const fromSec = Math.floor(clock() / 1800000) * 1800;
    const window = { fromSec, toSec: fromSec + 10800 };
    const channels = new Map(), cursors = new Set();
    const ifCacheTag = previous?.fromSec === window.fromSec ? previous.cacheTag : undefined;
    let cursor, generation, revision, cacheTag, serverSec, receivedAt, expiresAt = Infinity;
    for (let index = 0; index < 64; index++) {
      const query = cursor ? { ...window, cursor } : { ...window, ifCacheTag };
      let started, page;
      // Keep pages already downloaded when another device is reading the index.
      for (let attempt = 0; attempt < 3; attempt++) {
        signal?.throwIfAborted();
        started = elapsed();
        try {
          page = await read('guide', signal, query);
          break;
        } catch (error) {
          const limited = error.status === 429 && error.code === 'too_many_attempts' &&
            Number.isInteger(error.retryAfter) && error.retryAfter > 0;
          const wait = (limited ? error.retryAfter : 1) * 1000 + Math.random() * 500;
          if ((!limited && error.code !== 'guide_busy') || attempt === 2 ||
              elapsed() + wait >= Math.min(expiresAt, deadline)) throw error;
          signal?.throwIfAborted();
          await new Promise(resolve => {
            const timer = setTimeout(done, wait);
            function done() {
              clearTimeout(timer);
              signal?.removeEventListener('abort', done);
              resolve();
            }
            signal?.addEventListener('abort', done, { once: true });
          });
          if (elapsed() >= expiresAt) throw error;
        }
      }
      const ttl = page.validUntil - page.serverTimeSec;
      if (page.fromSec !== window.fromSec || page.toSec !== window.toSec || !Number.isSafeInteger(ttl) ||
          ttl < 1 || ttl > 60 || !Number.isSafeInteger(page.serverTimeSec) || typeof page.generation !== 'string' ||
          typeof page.configRevision !== 'string' || (page.cacheTag !== undefined && !/^[\w-]{43}$/.test(page.cacheTag)) ||
          (index > 0 && (page.generation !== generation || page.configRevision !== revision))) throw new Error('Invalid shared guide page');
      if (page.unchanged === true) {
        const until = started + ttl * 1000;
        const received = elapsed();
        if (index !== 0 || !ifCacheTag || page.cacheTag !== ifCacheTag || page.generation !== previous.generation ||
            page.configRevision !== previous.revision || received >= until) throw new Error('Invalid shared guide cache reply');
        return { ...previous, expiresAt: until, nowSec: () => page.serverTimeSec + (elapsed() - received) / 1000 };
      }
      if (!Array.isArray(page.airings) || page.airings.length > 48) throw new Error('Invalid shared guide page');
      if (index === 0) cacheTag = page.cacheTag;
      generation = page.generation;
      revision = page.configRevision;
      serverSec = page.serverTimeSec;
      receivedAt = elapsed();
      expiresAt = Math.min(expiresAt, started + ttl * 1000);
      for (const airing of page.airings) {
        const { channel, startSec, endSec, playback, title, episodeTitle, showKey } = airing;
        if (!Number.isSafeInteger(channel?.id) || channel.id <= 0 || !Number.isSafeInteger(channel.number) || channel.number <= 0 ||
            typeof channel.name !== 'string' || typeof title !== 'string' || !['movie', 'episode'].includes(airing.type) ||
            !Number.isSafeInteger(startSec) || !Number.isSafeInteger(endSec) || endSec <= startSec ||
            endSec <= window.fromSec || startSec >= window.toSec || playback?.providerKind !== 'plex' ||
            typeof playback.providerServerId !== 'string' || typeof playback.ratingKey !== 'string' ||
            !/^\d{1,24}$/.test(playback.ratingKey) || playback.metadataPath !== '/library/metadata/' + playback.ratingKey) {
          throw new Error('Invalid shared guide airing');
        }
        if (!channels.has(channel.id)) channels.set(channel.id, { id: channel.id, number: channel.number,
          name: channel.name, bundleId: channel.bundle?.id, enabled: true, shared: true, schedule: [], _manifestBlocks: [] });
        const item = { title, shared: true, episodeTitle: typeof episodeTitle === 'string' ? episodeTitle : '',
          videoCodec: typeof airing.videoCodec === 'string' ? airing.videoCodec : '',
          audioCodec: typeof airing.audioCodec === 'string' ? airing.audioCodec : '',
          type: airing.type, seasonNumber: airing.season, episodeNumber: airing.episode, contentRating: airing.contentRating,
          ratingKey: playback.ratingKey, serverID: playback.providerServerId, startSec, endSec, duration: (endSec - startSec) / 60 };
        if (item.type === 'episode' && typeof showKey === 'string' && /^\d{1,24}$/.test(showKey) &&
            showKey !== item.ratingKey) item.showKey = showKey;
        channels.get(channel.id)._manifestBlocks.push({ startSec, endSec, item });
      }
      cursor = page.nextCursor;
      if (cursor === null) {
        if (elapsed() >= expiresAt) throw new Error('Shared guide expired while loading');
        return { channels: [...channels.values()], revision, generation, cacheTag, fromSec, expiresAt,
          nowSec: () => serverSec + (elapsed() - receivedAt) / 1000 };
      }
      if (typeof cursor !== 'string' || !cursor || cursors.has(cursor)) throw new Error('Invalid shared guide cursor');
      cursors.add(cursor);
    }
    throw new Error('Shared guide exceeds the page limit');
  }

  function atTime(channel, nowSec, formatTime) {
    const entries = channel._manifestBlocks;
    const index = entries.findIndex(entry => entry.startSec <= nowSec && nowSec < entry.endSec);
    if (index < 0) return [];
    return entries.slice(index, index + 4).map(({ item, startSec, endSec }, i) => {
      if (i > 0) return item;
      const offsetSeconds = Math.max(0, nowSec - startSec);
      const duration = endSec - startSec;
      return { ...item, offsetSeconds, progress: 100 * offsetSeconds / duration, position: formatTime(offsetSeconds), total: formatTime(duration) };
    });
  }

  global.NostalgexSharedGuide = Object.freeze({ readWindow, atTime });
})(globalThis);
