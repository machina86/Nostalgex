// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
import { createHash, randomBytes } from 'node:crypto';
import { IngressError } from './ingress.mjs';
import { createPlexJsonClient, plexPrincipalId } from './plex-client.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const loopback = address => address === '::1' || /^127\./.test(address);
const loopbackOrigin = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/;
const fail = (status, code) => { throw new IngressError(status, code); };

export function createBrowserGuideSessions({ canonical, clientId, fetch, localOrigin, now = () => Math.floor(Date.now() / 1000) }) {
  const plex = createPlexJsonClient({ clientId, fetch });
  const sessions = new Map();
  let verifying = 0;
  function requireTransport(context) {
    // LAN permission comes from ingress and is checked for each viewer request.
    if (!context.encrypted && !context.lanBrowserAllowed && !(loopbackOrigin.test(context.origin) &&
        (loopback(context.remoteAddress) || context.origin === localOrigin))) fail(403, 'browser_guide_requires_secure_origin');
  }
  function prune() {
    const at = now();
    for (const [id, session] of sessions) if (session.expiresAt <= at) sessions.delete(id);
  }
  return {
    requireTransport,
    async start(context, accountToken) {
      requireTransport(context);
      const status = canonical.status();
      if (status.state !== 'published') return { view: { state: status.state } };
      const verified = canonical.getVerifiedLineup();
      if (!verified) fail(503, 'guide_unavailable');
      prune();
      if (verifying >= 4 || sessions.size / 2 + verifying >= 64) fail(503, 'browser_guide_busy');
      verifying++;
      try {
        let principal;
        try { principal = plexPrincipalId(await plex('https://plex.tv/api/v2/user', accountToken)); }
        catch (error) {
          if (error.code === 'provider_auth_failed') fail(401, 'browser_plex_access_required');
          fail(503, 'guide_unavailable');
        }
        const current = canonical.getVerifiedLineup();
        if (!current || current.scopeEpoch !== verified.scopeEpoch) fail(503, 'guide_unavailable');
        // The independently reverified, published library grants belong to
        // this exact Plex account. Other Plex accounts never inherit them.
        if (!principal || !current.consent.sources.length ||
            current.consent.sources.some(({ grant }) => grant.principalId !== principal)) fail(403, 'browser_plex_access_required');
        const token = 'nx_viewer_' + randomBytes(32).toString('base64url');
        const editorToken = 'nx_editor_' + randomBytes(32).toString('base64url');
        const expiresAt = now() + 300;
        const shared = { expiresAt, origin: context.origin, scopeEpoch: current.scopeEpoch, principal };
        sessions.set(hash(token), { ...shared, role: 'viewer' });
        sessions.set(hash(editorToken), { ...shared, role: 'editor' });
        const providerServerIds = current.consent.sources.map(({ grant }) => grant.providerServerId);
        return { token, editorToken, expiresAt, view: { state: 'published', configRevision: current.configRevision,
          scopeEpoch: current.scopeEpoch, providerServerIds } };
      } finally { verifying--; }
    },
    lookup(context, token, role = 'viewer') {
      requireTransport(context);
      prune();
      const id = hash(token), session = sessions.get(id);
      if (!session || session.role !== role || session.origin !== context.origin) fail(401, 'browser_guide_session_required');
      return { ...session, id, isCurrent: () => sessions.get(id) === session && session.expiresAt > now() };
    },
  };
}
