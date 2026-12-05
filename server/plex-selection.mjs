// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
// Authenticated metadata choices only. Never scan items or accept a client URL.
import { randomUUID } from 'node:crypto';
import { hasPlexIdentity, plexServerOrigin, PlexAccessError } from './plex-access.mjs';
import { plexPrincipalId } from './plex-client.mjs';
import { transportAllowed, validateAccessGrant } from './access-policy.mjs';
import '../scripts/nostalgex-server-resolve.js';

const resolver = globalThis.NostalgexServerResolve;

const fail = (code, reason) => {
  if (reason) console.warn(`Plex selection failed: reason=${reason}`); // Fixed reasons only, no provider metadata.
  throw new PlexAccessError(code);
};
const validId = (value) => typeof value === 'string' && value.length > 0 && value.length <= 128 && value.trim() === value && !/[\x00-\x1f\x7f]/.test(value);
const label = (value, fallback) => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 128) || fallback : fallback;
const resourceToken = (value) => typeof value === 'string' && /^[^\x00-\x20\x7f]{1,8192}$/.test(value);

function registeredOrigin(connection) {
  try {
    if (typeof connection?.uri === 'string' && connection.uri.length <= 256) return plexServerOrigin(connection.uri);
  } catch { /* Ignore malformed advertised connections. */ }
  return null;
}

function privateHttp(target) {
  return transportAllowed({ allowLanHttp: true, remoteAddress: target.hostname.replace(/^\[|\]$/g, '') });
}

export function createPlexSelectionReader({ json }) {
  async function resources(accountToken) {
    const principalId = plexPrincipalId(await json('https://plex.tv/api/v2/user', accountToken));
    if (!principalId) fail('provider_unavailable', 'account_shape');
    const rows = await json('https://clients.plex.tv/api/v2/resources?includeHttps=1&includeRelay=1&includeIPv6=1', accountToken);
    if (!Array.isArray(rows)) fail('provider_unavailable', 'resources_shape');
    if (rows.length > 128) fail('provider_unavailable', 'resources_limit');
    const servers = rows.filter((r) => typeof r?.provides === 'string' && r.provides.split(',').some((v) => v.trim() === 'server'));
    if (servers.length > 32) fail('provider_unavailable', 'servers_limit');
    const ids = new Set();
    for (const row of servers) {
      if (!validId(row.clientIdentifier)) fail('provider_unavailable', 'server_id');
      if (ids.has(row.clientIdentifier)) fail('provider_unavailable', 'duplicate_server');
      ids.add(row.clientIdentifier);
    }
    return { principalId, servers };
  }
  async function listLibraries(serverUrl, token, signal) {
    const sections = await json(serverUrl + '/library/sections', token, { signal });
    const rows = sections?.MediaContainer?.Directory;
    if (!Array.isArray(rows)) fail('provider_unavailable', 'libraries_shape');
    const visible = rows.filter((r) => r && ['movie', 'show'].includes(r.type));
    if (visible.length > 128) fail('provider_unavailable', 'libraries_limit');
    const libraries = new Map();
    for (const row of visible) {
      if (typeof row.key !== 'string' && !(Number.isSafeInteger(row.key) && row.key >= 0)) fail('provider_unavailable', 'library_id');
      const id = String(row.key);
      if (!validId(id) || libraries.has(id)) fail('provider_unavailable', 'library_id');
      libraries.set(id, Object.freeze({ id, name: label(row.title, 'Video library'), type: row.type }));
    }
    return libraries;
  }
  return {
    async indexSources(consent) {
      const { principalId, servers } = await resources(consent.accountToken);
      const byId = new Map(servers.map(server => [server.clientIdentifier, server]));
      return consent.sources.map(source => {
        const { grant, serverUrl } = source;
        const server = byId.get(grant.providerServerId);
        if (principalId !== grant.principalId || !server || !resourceToken(server.accessToken) ||
            !Array.isArray(server.connections) || !server.connections.some(connection => registeredOrigin(connection)?.origin === serverUrl)) {
          fail('provider_access_denied');
        }
        return { grant, async open() {
          if (!hasPlexIdentity(await json(serverUrl + '/identity'), grant.providerServerId)) fail('provider_access_denied');
          const visible = await listLibraries(serverUrl, server.accessToken);
          const libraries = grant.libraryIds.map(id => visible.get(id));
          if (libraries.some(library => !library)) fail('provider_access_denied');
          return { libraries, getPage: path => json(serverUrl + path, server.accessToken) };
        } };
      });
    },
    async choices(accountToken) {
      const { principalId, servers } = await resources(accountToken), choices = new Map();
      for (const server of servers) {
        if (!Array.isArray(server.connections)) fail('provider_unavailable', 'connections_shape');
        const origins = new Set();
        // Plex can advertise many Docker/VPN/IPv6 interfaces. Bound inspection
        // and advertised choices independently instead of rejecting the server.
        for (const connection of server.connections.slice(0, 64)) {
          const target = registeredOrigin(connection);
          if (!target) continue;
          const allowLanHttp = target.protocol === 'http:';
          if (allowLanHttp && !privateHttp(target)) continue;
          if (origins.has(target.origin)) continue;
          origins.add(target.origin);
          choices.set(randomUUID(), Object.freeze({ serverUrl: target.origin, providerServerId: server.clientIdentifier,
            name: label(server.name, 'Plex server'), requiresLanHttp: allowLanHttp }));
          if (origins.size === 8) break;
        }
      }
      // No resource tokens survive in these saved choices or returned DTOs.
      return { principalId, choices };
    },
    async libraries(accountToken, choice, principalId, allowLanHttp) {
      if (choice.requiresLanHttp && allowLanHttp !== true) fail('lan_http_confirmation_required');
      const current = await resources(accountToken);
      if (current.principalId !== principalId) fail('provider_access_denied');
      const server = current.servers.find((s) => s.clientIdentifier === choice.providerServerId);
      if (!server || !resourceToken(server.accessToken)
          || !Array.isArray(server.connections) || !server.connections.some((connection) => {
            try { return plexServerOrigin(connection.uri).origin === choice.serverUrl; } catch { return false; }
          })) fail('provider_access_denied');
      const identity = await json(choice.serverUrl + '/identity'); // Verify origin before sending its resource token.
      if (!hasPlexIdentity(identity, choice.providerServerId)) fail('provider_access_denied');
      return listLibraries(choice.serverUrl, server.accessToken);
    },
    async verifySources(accountToken, sources, { allowLanHttp, controller, expectedPrincipalId }) {
      const { principalId, servers } = await resources(accountToken);
      if (expectedPrincipalId !== undefined && principalId !== expectedPrincipalId) fail('provider_access_denied');
      const byId = new Map(servers.map(server => [server.clientIdentifier, server]));
      const selected = sources.map(source => {
        const server = byId.get(source.providerServerId);
        if (!server) fail('provider_access_denied');
        if (!resourceToken(server.accessToken) || !Array.isArray(server.connections)) fail('provider_unavailable', 'source_shape');
        return server;
      });
      const verified = [];
      let next = 0, failure;
      async function worker() {
        try {
          while (next < sources.length) {
            controller.signal.throwIfAborted();
            const index = next++;
            const source = sources[index], server = selected[index];
            const advertised = server.connections.slice(0, 64).flatMap(connection => {
              const target = registeredOrigin(connection);
              if (!target || (target.protocol === 'http:' && !privateHttp(target))) return [];
              return [{ uri: target.origin, local: connection.local === true, relay: connection.relay === true }];
            });
            const https = advertised.filter(connection => connection.uri.startsWith('https:'));
            const httpApproved = allowLanHttp === true || allowLanHttp?.has?.(source.providerServerId);
            if (!https.length && advertised.length && !httpApproved) fail('lan_http_confirmation_required');
            const seen = new Set(), candidates = [];
            for (const { conn } of resolver.candidates(https.length ? https : advertised)) {
              if (seen.has(conn.uri)) continue;
              seen.add(conn.uri); candidates.push(conn);
              if (candidates.length === 8) break;
            }
            const probeErrors = [];
            const found = await resolver.resolve(candidates, async (connection, signal) => {
              try {
                const identity = await json(connection.uri + '/identity', undefined, { signal });
                return hasPlexIdentity(identity, source.providerServerId);
              } catch (error) {
                if (!signal?.aborted && error instanceof PlexAccessError) probeErrors.push(error.code);
                return false;
              }
            }, { now: () => performance.now(), deadlineMs: 5000 });
            controller.signal.throwIfAborted();
            if (!found) {
              const code = probeErrors[0];
              if (['provider_dns_unavailable', 'provider_tls_hostname_mismatch'].includes(code) &&
                  probeErrors.length === candidates.length && probeErrors.every(error => error === code)) fail(code);
              fail(expectedPrincipalId === undefined ? 'provider_access_denied' : 'provider_unavailable');
            }
            const serverUrl = found.conn.uri;
            const libraries = await listLibraries(serverUrl, server.accessToken);
            if (!source.libraryIds.every(id => libraries.has(id))) fail('provider_access_denied');
            verified[index] = { serverUrl, allowLanHttp: serverUrl.startsWith('http:'),
              grant: validateAccessGrant({ providerKind: 'plex', principalId, ...source }) };
          }
        } catch (error) {
          failure ??= error;
          controller.abort();
        }
      }
      await Promise.all([worker(), worker()]);
      if (failure) throw failure;
      return verified;
    },
  };
}
