// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
(function (global) {
  'use strict';

  async function readWindow(read, signal, clock = Date.now, elapsed = () => performance.now()) {
    const fromSec = Math.floor(clock() / 1800000) * 1800;
    const window = { fromSec, toSec: fromSec + 10800 };
    const channels = new Map(), cursors = new Set();
    let cursor, generation, revision, serverSec, receivedAt, expiresAt = Infinity;
    for (let index = 0; index < 64; index++) {
      const started = elapsed();
      const page = await read('guide', signal, cursor ? { ...window, cursor } : window);
      const ttl = page.validUntil - page.serverTimeSec;
      if (page.fromSec !== window.fromSec || page.toSec !== window.toSec || !Number.isSafeInteger(ttl) ||
          ttl < 1 || ttl > 60 || !Number.isSafeInteger(page.serverTimeSec) || typeof page.generation !== 'string' ||
          typeof page.configRevision !== 'string' || !Array.isArray(page.airings) || page.airings.length > 48 ||
          (index > 0 && (page.generation !== generation || page.configRevision !== revision))) throw new Error('Invalid shared guide page');
      generation = page.generation;
      revision = page.configRevision;
      serverSec = page.serverTimeSec;
      receivedAt = elapsed();
      expiresAt = Math.min(expiresAt, started + ttl * 1000);
      for (const airing of page.airings) {
        const { channel, startSec, endSec, playback, title, episodeTitle } = airing;
        if (!Number.isSafeInteger(channel?.id) || channel.id <= 0 || !Number.isSafeInteger(channel.number) || channel.number <= 0 ||
            typeof channel.name !== 'string' || typeof title !== 'string' || !['movie', 'episode'].includes(airing.type) ||
            !Number.isSafeInteger(startSec) || !Number.isSafeInteger(endSec) || endSec <= startSec ||
            endSec <= window.fromSec || startSec >= window.toSec || playback?.providerKind !== 'plex' ||
            typeof playback.providerServerId !== 'string' || typeof playback.ratingKey !== 'string' ||
            !/^\d{1,24}$/.test(playback.ratingKey) || playback.metadataPath !== '/library/metadata/' + playback.ratingKey) {
          throw new Error('Invalid shared guide airing');
        }
        if (!channels.has(channel.id)) channels.set(channel.id, { id: channel.id, number: channel.number,
          name: channel.name, enabled: true, shared: true, schedule: [], _manifestBlocks: [] });
        const item = { title, shared: true, episodeTitle: typeof episodeTitle === 'string' ? episodeTitle : '',
          type: airing.type, seasonNumber: airing.season, episodeNumber: airing.episode, contentRating: airing.contentRating,
          ratingKey: playback.ratingKey, serverID: playback.providerServerId, startSec, endSec, duration: (endSec - startSec) / 60 };
        channels.get(channel.id)._manifestBlocks.push({ startSec, endSec, item });
      }
      cursor = page.nextCursor;
      if (cursor === null) {
        if (elapsed() >= expiresAt) throw new Error('Shared guide expired while loading');
        return { channels: [...channels.values()], revision, expiresAt, nowSec: () => serverSec + (elapsed() - receivedAt) / 1000 };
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
