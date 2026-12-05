// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
export class PlexAccessError extends Error {
  constructor(code) { super(code); this.code = code; }
}
const fail = (code) => { throw new PlexAccessError(code); };
const transientTransport = new Set(['ABORT_ERR', 'ECONNRESET', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET']);

// Match the existing account UUID/native-ID fallback in all trusted adapters.
export function plexPrincipalId(account) {
  const id = (v) => typeof v === 'string' && v.trim() === v && v.length > 0 && v.length <= 128 && !/[\x00-\x1f\x7f]/.test(v);
  return id(account?.uuid) ? account.uuid : Number.isSafeInteger(account?.id) && account.id > 0 ? String(account.id) : id(account?.id) ? account.id : '';
}

// Internal HTTP primitive. Callers own the fixed/verified URL boundary.
export function createPlexJsonClient({ clientId, fetch: fetcher = globalThis.fetch, timeoutMs = 5000 }) {
  return async function json(url, token, { method = 'GET', signal } = {}) {
    let reader, response, failure = 'network';
    let stage = 'media';
    const timeout = AbortSignal.timeout(timeoutMs);
    try {
      const target = new URL(url);
      stage = ['plex.tv', 'clients.plex.tv'].includes(target.hostname)
        ? target.pathname === '/api/v2/user' ? 'account' : target.pathname === '/api/v2/resources' ? 'resources' : 'sign_in'
        : 'media';
      const headers = { Accept: 'application/json', 'X-Plex-Client-Identifier': clientId, 'X-Plex-Product': 'Nostalgex Server' };
      if (token) headers['X-Plex-Token'] = token;
      response = await fetcher(url, { method, headers, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      failure = 'authentication';
      if ([401, 403, 498].includes(response.status)) fail('provider_auth_failed');
      failure = 'http_status';
      if (!response.ok) fail('provider_unavailable');
      failure = 'redirect';
      if (response.redirected) fail('provider_unavailable');
      failure = 'content_type';
      if (!/^application\/json(?:;|$)/i.test(response.headers.get('content-type') || '')) fail('provider_unavailable');
      failure = 'response_size';
      if (Number(response.headers.get('content-length')) > 512 * 1024) fail('provider_unavailable');
      reader = response.body?.getReader();
      if (!reader) { failure = 'empty_body'; fail('provider_unavailable'); }
      const parts = []; let bytes = 0;
      while (true) {
        failure = 'body_read';
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        failure = 'response_size';
        if (bytes > 512 * 1024) fail('provider_unavailable');
        parts.push(Buffer.from(chunk.value));
      }
      failure = 'json';
      return JSON.parse(Buffer.concat(parts).toString('utf8'));
    } catch (error) {
      // Fixed stages/reasons and numeric status only. Never log URL, headers,
      // body, IDs, token, exception message or media-server address.
      const nativeCode = error?.cause?.code;
      const hostnameMismatch = nativeCode === 'ERR_TLS_CERT_ALTNAME_INVALID';
      const dnsUnavailable = nativeCode === 'ENOTFOUND' || nativeCode === 'EAI_AGAIN';
      if (hostnameMismatch) failure = 'tls_hostname';
      if (dnsUnavailable) failure = 'dns';
      const timedOut = timeout.aborted || error?.name === 'TimeoutError' || error?.name === 'AbortError';
      const reason = timedOut ? 'timeout' : failure;
      if (!signal?.aborted) console.warn(`Plex request failed: stage=${stage} reason=${reason} status=${response?.status ?? 0}`);
      if (hostnameMismatch) fail('provider_tls_hostname_mismatch');
      if (dnsUnavailable) fail('provider_dns_unavailable');
      if (method === 'GET' && !signal?.aborted && (timedOut ||
          (['network', 'body_read'].includes(failure) && transientTransport.has(nativeCode)) ||
          (failure === 'http_status' && [502, 503, 504].includes(response?.status)))) {
        throw Object.assign(new PlexAccessError('provider_unavailable'), { retryable: true });
      }
      if (error instanceof PlexAccessError) throw error;
      fail('provider_unavailable');
    } finally {
      if (reader) { await reader.cancel().catch(() => {}); reader.releaseLock(); }
      else if (response?.body) await response.body.cancel().catch(() => {});
    }
  };
}
