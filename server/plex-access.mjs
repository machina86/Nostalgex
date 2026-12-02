// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
// Plex access verification, not a media scan or a PIN/login UI. Proof tokens
// come only from a trusted server-owned, per-request sign-in-proof adapter.
import { transportAllowed, validateAccessGrant } from './access-policy.mjs';

export class PlexAccessError extends Error {
  constructor(code) { super(code); this.code = code; }
}
const fail = (code) => { throw new PlexAccessError(code); };
const id = (value) => typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= 128 && !/[\x00-\x1f\x7f]/.test(value);
const secret = (value) => typeof value === 'string' && value.length > 0 && value.length <= 8192 && !/[\x00-\x20\x7f]/.test(value);
function origin(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('Invalid origin');
  return url;
}

export function createPlexAccessVerifier({
  serverUrl, providerServerId, indexerPrincipalId, libraryIds, clientId,
  allowLanHttp = false, getProof = async () => null,
  fetch: fetcher = globalThis.fetch, now = () => Math.floor(Date.now() / 1000),
}) {
  let target, configured;
  try {
    target = origin(serverUrl);
    const address = target.hostname.replace(/^\[|\]$/g, '');
    if (target.protocol === 'http:' && !transportAllowed({ allowLanHttp, remoteAddress: address })) throw new Error('Untrusted HTTP target');
    configured = validateAccessGrant({ providerKind: 'plex', providerServerId, principalId: indexerPrincipalId, libraryIds });
    if (!id(clientId) || typeof getProof !== 'function' || typeof fetcher !== 'function') throw new Error('Invalid verifier');
  } catch { fail('invalid_provider_configuration'); }

  async function json(url, token) {
    let reader, response;
    try {
      const headers = { Accept: 'application/json', 'X-Plex-Client-Identifier': clientId };
      if (token) headers['X-Plex-Token'] = token;
      response = await fetcher(url, { headers, redirect: 'error', signal: AbortSignal.timeout(5000) });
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
  }

  return async function verify({ requestId }) {
    if (!id(requestId)) fail('provider_proof_required');
    let proof;
    try {
      const saved = await getProof(requestId);
      proof = saved && Object.freeze({ requestId: saved.requestId, accountToken: saved.accountToken, expiresAt: saved.expiresAt });
    } catch { fail('provider_proof_required'); }
    if (!proof || proof.requestId !== requestId || !secret(proof.accountToken)
        || !Number.isSafeInteger(proof.expiresAt) || proof.expiresAt <= now() || proof.expiresAt > now() + 300) fail('provider_proof_required');
    const account = await json('https://plex.tv/api/v2/user', proof.accountToken);
    const principal = id(account?.uuid) ? account.uuid : Number.isSafeInteger(account?.id) && account.id > 0 ? String(account.id) : id(account?.id) ? account.id : '';
    // Same library can contain different content for restricted users. Until
    // per-principal indexing exists, only the verified indexer account is safe.
    if (principal !== configured.principalId) fail('provider_access_denied');
    const resources = await json('https://clients.plex.tv/api/v2/resources?includeHttps=1&includeRelay=1&includeIPv6=1', proof.accountToken);
    if (!Array.isArray(resources)) fail('provider_unavailable');
    const candidates = resources.filter((r) => r?.clientIdentifier === configured.providerServerId && typeof r.provides === 'string' && r.provides.split(',').map((v) => v.trim()).includes('server'));
    if (candidates.length !== 1 || !secret(candidates[0].accessToken)) fail('provider_access_denied');
    const resource = candidates[0];
    const listed = Array.isArray(resource.connections) && resource.connections.some((c) => {
      try { return origin(c.uri).origin === target.origin; } catch { return false; }
    });
    if (!listed) fail('provider_access_denied');
    const identity = await json(target.origin + '/identity'); // No token to an unverified origin.
    if (identity?.MediaContainer?.machineIdentifier !== configured.providerServerId) fail('provider_access_denied');
    const sections = await json(target.origin + '/library/sections', resource.accessToken);
    if (!Array.isArray(sections?.MediaContainer?.Directory)) fail('provider_unavailable');
    const visible = new Set(sections.MediaContainer.Directory.filter((s) => s && ['movie', 'show'].includes(s.type)).map((s) => String(s.key)));
    if (!configured.libraryIds.every((key) => visible.has(key))) fail('provider_access_denied');
    if (proof.expiresAt <= now()) fail('provider_proof_required');
    return Object.freeze({ requestId, grant: configured, verifiedUntil: Math.min(proof.expiresAt, now() + 300) });
  };
}
