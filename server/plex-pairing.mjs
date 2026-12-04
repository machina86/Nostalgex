// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
// Trusted assembly only. Does not install routes or establish indexer identity.
import { createPairingService } from './pairing-service.mjs';
import { createPlexAccessVerifier, PlexAccessError } from './plex-access.mjs';
import { createPlexSignIn } from './plex-signin.mjs';
import { createAdministratorAuthorizer } from './admin-authorization.mjs';

export function createPlexPairingAdapters({ credentials, plex, canonical, administratorAuthorization = createAdministratorAuthorizer({ credentials }), fetch = globalThis.fetch,
  now = () => Math.floor(Date.now() / 1000), monotonicNow = () => performance.now() / 1000 }) {
  if (canonical) {
    const scopeAuthority = {
      capture({ providerServerId } = {}) {
        const verified = canonical.getVerifiedLineup();
        if (!verified?.consent.sources.some(({ grant }) => grant.providerServerId === providerServerId)) return null;
        return Object.freeze({ configRevision: verified.configRevision, scopeEpoch: verified.scopeEpoch, providerServerId });
      },
      isCurrent: scope => canonical.isVerifiedLineup(scope),
    };
    const pairing = createPairingService({ credentials, administratorAuthorization, now, monotonicNow, scopeAuthority,
      async verifyDeviceAccess({ requestId, scope }, { accountToken }, isCurrent) {
        const source = canonical.getVerifiedLineup()?.consent.sources.find(({ grant }) => grant.providerServerId === scope.providerServerId);
        if (!source || !isCurrent()) throw new PlexAccessError('provider_proof_required');
        const { grant, serverUrl, allowLanHttp } = source;
        const proof = { requestId, accountToken, expiresAt: now() + 300 };
        const verify = createPlexAccessVerifier({ serverUrl, allowLanHttp, providerServerId: grant.providerServerId,
          indexerPrincipalId: grant.principalId, libraryIds: grant.libraryIds, clientId: plex.clientId, now,
          getProof: () => isCurrent() ? proof : null,
          fetch: (...args) => {
            if (!isCurrent()) throw new PlexAccessError('provider_proof_required');
            return fetch(...args);
          } });
        return verify({ requestId });
      },
    });
    return { pairing, close: pairing.close };
  }

  let signIn;
  const verify = createPlexAccessVerifier({ ...plex, fetch, now, getProof: id => signIn.getProof(id) });
  const pairing = createPairingService({ credentials, administratorAuthorization, now, monotonicNow,
    async resolveAccessProof(context, actor) {
      const proof = () => signIn.getProof(context.requestId, actor.binding);
      if (!proof()) throw new PlexAccessError('provider_proof_required');
      const result = await verify(context);
      if (!proof()) throw new PlexAccessError('provider_proof_required');
      return result;
    },
  });
  signIn = createPlexSignIn({ credentials, administratorAuthorization, clientId: plex.clientId, fetch, now, monotonicNow,
    requestContext: (id) => pairing.requestContext(id) });
  return { pairing, signIn, async close() {
    const results = await Promise.allSettled([pairing.close(), signIn.close()]);
    const failure = results.find((result) => result.status === 'rejected');
    if (failure) throw failure.reason;
  } };
}
