// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
// Trusted assembly only. Does not install routes or establish indexer identity.
import { createPairingService } from './pairing-service.mjs';
import { createPlexAccessVerifier, PlexAccessError } from './plex-access.mjs';
import { createPlexSignIn } from './plex-signin.mjs';
import { createAdministratorAuthorizer } from './admin-authorization.mjs';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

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
    async function verifyDeviceAccess({ requestId, scope }, { accountToken }, isCurrent) {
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
    }
    const pairing = createPairingService({ credentials, administratorAuthorization, now, monotonicNow, scopeAuthority, verifyDeviceAccess });
    const renewals = new Map();
    let closed = false;
    let closing;
    return { pairing,
      async renew(secret, accountToken) {
        const expected = credentials.getScopedDevice(secret, { forRenewal: true });
        if (!expected) throw new PlexAccessError('device_authentication_required');
        const scope = scopeAuthority.capture(expected.grant);
        const unavailable = () => new PlexAccessError(canonical.base().scopeEpoch === expected.scopeEpoch &&
          credentials.getScopedDevice(secret, { forRenewal: true }) ? 'device_renewal_unavailable' : 'device_scope_changed');
        if (closed || !scope || scope.scopeEpoch !== expected.scopeEpoch) throw unavailable();
        if (renewals.has(expected.id) || renewals.size >= 8) throw new PlexAccessError('device_renewal_busy');
        const current = () => {
          const device = credentials.getScopedDevice(secret, { forRenewal: true });
          return !closed && scopeAuthority.isCurrent(scope) && device?.id === expected.id &&
            device.scopeEpoch === expected.scopeEpoch && isDeepStrictEqual(device.grant, expected.grant);
        };
        const operation = (async () => {
          const verified = await verifyDeviceAccess({ requestId: randomUUID(), scope }, { accountToken }, current).catch(error => {
            if (!current()) throw unavailable();
            throw error;
          });
          if (!current()) throw unavailable();
          const result = await credentials.renewScopedGrant(secret, expected, verified.grant, verified.verifiedUntil, current).catch(error => {
            if (!current()) throw unavailable();
            throw error;
          });
          if (!current()) throw unavailable();
          if (result.validUntil <= now()) throw new PlexAccessError('device_authentication_required');
          return result;
        })();
        renewals.set(expected.id, operation);
        try { return await operation; }
        finally { renewals.delete(expected.id); }
      },
      close() {
        closed = true;
        closing ??= Promise.all([pairing.close(), Promise.allSettled(renewals.values())]).then(() => undefined);
        return closing;
      },
    };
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
