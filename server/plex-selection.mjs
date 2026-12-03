// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
// Authenticated metadata choices only. Never scan items or accept a client URL.
import { randomUUID } from 'node:crypto';
import { plexServerOrigin, PlexAccessError } from './plex-access.mjs';
import { plexPrincipalId } from './plex-client.mjs';
import { transportAllowed } from './access-policy.mjs';

const fail = (code, reason) => {
  if (reason) console.warn(`Plex selection failed: reason=${reason}`); // Fixed reasons only, no provider metadata.
  throw new PlexAccessError(code);
};
const validId = (value) => typeof value === 'string' && value.length > 0 && value.length <= 128 && value.trim() === value && !/[\x00-\x1f\x7f]/.test(value);
const label = (value, fallback) => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 128) || fallback : fallback;

export function createPlexSelectionReader({ json }) {
  async function resources(accountToken) {
    const principalId = plexPrincipalId(await json('https://plex.tv/api/v2/user', accountToken));
    if (!principalId) fail('provider_access_denied');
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
  return {
    async choices(accountToken) {
      const { principalId, servers } = await resources(accountToken), choices = new Map();
      for (const server of servers) {
        if (!Array.isArray(server.connections)) fail('provider_unavailable', 'connections_shape');
        const origins = new Set();
        // Plex can advertise many Docker/VPN/IPv6 interfaces. Bound inspection
        // and advertised choices independently instead of rejecting the server.
        for (const connection of server.connections.slice(0, 64)) {
          let target;
          try {
            if (typeof connection?.uri !== 'string' || connection.uri.length > 256) continue;
            target = plexServerOrigin(connection.uri);
          } catch { continue; }
          const allowLanHttp = target.protocol === 'http:';
          if (allowLanHttp && !transportAllowed({ allowLanHttp: true, remoteAddress: target.hostname.replace(/^\[|\]$/g, '') })) continue;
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
      if (!server || typeof server.accessToken !== 'string' || !/^[^\x00-\x20\x7f]{1,8192}$/.test(server.accessToken)
          || !Array.isArray(server.connections) || !server.connections.some((connection) => {
            try { return plexServerOrigin(connection.uri).origin === choice.serverUrl; } catch { return false; }
          })) fail('provider_access_denied');
      const identity = await json(choice.serverUrl + '/identity'); // Verify origin before sending its resource token.
      if (identity?.MediaContainer?.machineIdentifier !== choice.providerServerId) fail('provider_access_denied');
      const sections = await json(choice.serverUrl + '/library/sections', server.accessToken);
      const rows = sections?.MediaContainer?.Directory;
      if (!Array.isArray(rows)) fail('provider_unavailable', 'libraries_shape');
      const visible = rows.filter((r) => r && ['movie', 'show'].includes(r.type));
      if (visible.length > 128) fail('provider_unavailable', 'libraries_limit');
      const libraries = new Map();
      for (const row of visible) {
        if (typeof row.key !== 'string' && !(Number.isSafeInteger(row.key) && row.key >= 0)) fail('provider_unavailable', 'library_id');
        const id = String(row.key);
        if (!validId(id) || row.key === undefined || row.key === null || libraries.has(id)) fail('provider_unavailable', 'library_id');
        libraries.set(id, Object.freeze({ id, name: label(row.title, 'Video library'), type: row.type }));
      }
      return libraries;
    },
  };
}
