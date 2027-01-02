// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
import '../scripts/nostalgex-playback-info.js';

// Keep only codec identifiers recognized by the playback panel. Never carry
// raw Plex Media or Part objects into the library index or shared guide.
export function sourceCodecs(media) {
  const codecs = {};
  for (const field of ['videoCodec', 'audioCodec']) {
    const value = media?.[field];
    if (typeof value !== 'string' || value.length > 32) continue;
    const key = value.trim().toLowerCase();
    if (globalThis.NostalgexPlaybackInfo.codecLabel(key, field === 'videoCodec') !== 'Unknown') codecs[field] = key;
  }
  return codecs;
}
