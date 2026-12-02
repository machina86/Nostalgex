// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
// Trusted assembly only. Does not install routes or establish indexer identity.
import { createPairingService } from './pairing-service.mjs';
import { createPlexAccessVerifier, PlexAccessError } from './plex-access.mjs';
import { createPlexSignIn } from './plex-signin.mjs';

export function createPlexPairingAdapters({ credentials, plex, fetch = globalThis.fetch,
  now = () => Math.floor(Date.now() / 1000), monotonicNow = () => performance.now() / 1000 }) {
  let signIn;
  const verify = createPlexAccessVerifier({ ...plex, fetch, now, getProof: (id) => signIn.getProof(id) });
  const pairing = createPairingService({ credentials, now, monotonicNow, resolveAccessProof: async (context) => {
    const result = await verify(context);
    // A PIN cancelled during metadata verification must not authorize pairing.
    if (!signIn.getProof(context.requestId)) throw new PlexAccessError('provider_proof_required');
    return result;
  } });
  signIn = createPlexSignIn({ credentials, clientId: plex.clientId, fetch, now, monotonicNow,
    requestContext: (id) => pairing.requestContext(id) });
  return { pairing, signIn, async close() {
    const results = await Promise.allSettled([pairing.close(), signIn.close()]);
    const failure = results.find((result) => result.status === 'rejected');
    if (failure) throw failure.reason;
  } };
}
