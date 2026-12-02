// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
export class PlexAccessError extends Error {
  constructor(code) { super(code); this.code = code; }
}
const fail = (code) => { throw new PlexAccessError(code); };

// Match the existing account UUID/native-ID fallback in all trusted adapters.
export function plexPrincipalId(account) {
  const id = (v) => typeof v === 'string' && v.trim() === v && v.length > 0 && v.length <= 128 && !/[\x00-\x1f\x7f]/.test(v);
  return id(account?.uuid) ? account.uuid : Number.isSafeInteger(account?.id) && account.id > 0 ? String(account.id) : id(account?.id) ? account.id : '';
}

// Internal HTTP primitive. Callers own the fixed/verified URL boundary.
export function createPlexJsonClient({ clientId, fetch: fetcher = globalThis.fetch }) {
  return async function json(url, token, { method = 'GET' } = {}) {
    let reader, response;
    try {
      const headers = { Accept: 'application/json', 'X-Plex-Client-Identifier': clientId, 'X-Plex-Product': 'Nostalgex Server' };
      if (token) headers['X-Plex-Token'] = token;
      response = await fetcher(url, { method, headers, redirect: 'error', signal: AbortSignal.timeout(5000) });
      if ([401, 403, 498].includes(response.status)) fail('provider_auth_failed');
      if (!response.ok || response.redirected || !/^application\/json(?:;|$)/i.test(response.headers.get('content-type') || '')) fail('provider_unavailable');
      if (Number(response.headers.get('content-length')) > 512 * 1024) fail('provider_unavailable');
      reader = response.body?.getReader();
      if (!reader) fail('provider_unavailable');
      const parts = []; let bytes = 0;
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > 512 * 1024) fail('provider_unavailable');
        parts.push(Buffer.from(chunk.value));
      }
      return JSON.parse(Buffer.concat(parts).toString('utf8'));
    } catch (error) {
      if (error instanceof PlexAccessError) throw error;
      fail('provider_unavailable');
    } finally {
      if (reader) { await reader.cancel().catch(() => {}); reader.releaseLock(); }
      else if (response?.body) await response.body.cancel().catch(() => {});
    }
  };
}
