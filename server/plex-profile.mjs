// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
// Headless adapter: recheck existing consent, never select a new account/scope.
import { randomUUID } from 'node:crypto';
import { createPlexAccessVerifier, PlexAccessError } from './plex-access.mjs';

export function createPlexProfileRevalidator({ credentials, vault, fetch = globalThis.fetch,
  now = () => Math.floor(Date.now() / 1000), monotonicNow = () => performance.now() / 1000 }) {
  let closed = false, operation;
  const fail = (code) => { throw new PlexAccessError(code); };
  return {
    revalidate() {
      if (closed || !credentials.isAvailable() || !vault.isAvailable()) return Promise.reject(new PlexAccessError('indexer_setup_unavailable'));
      if (operation) return Promise.reject(new PlexAccessError('indexer_setup_in_progress'));
      const previous = vault.readForRevalidation();
      if (!previous) return Promise.reject(new PlexAccessError('indexer_not_configured'));
      vault.invalidateVerification(previous.generation);
      const deadline = now() + 300, deadlineMono = monotonicNow() + 300;
      const authorize = () => !closed && credentials.isAvailable() && vault.isGeneration(previous.generation)
        && deadline > now() && deadlineMono > monotonicNow();
      operation = (async () => {
        const proof = { requestId: randomUUID(), accountToken: previous.accountToken, expiresAt: deadline };
        const verify = createPlexAccessVerifier({ serverUrl: previous.serverUrl, providerServerId: previous.grant.providerServerId,
          indexerPrincipalId: previous.grant.principalId, libraryIds: previous.grant.libraryIds, allowLanHttp: previous.allowLanHttp,
          clientId: previous.clientId, fetch: (...args) => {
            // Shutdown/generation changes must stop the next metadata request,
            // rather than waiting through the whole sequential verification.
            if (!authorize()) fail('indexer_setup_invalidated');
            return fetch(...args);
          }, now, getProof: () => authorize() ? proof : null });
        const result = await verify({ requestId: proof.requestId });
        if (!authorize()) fail('indexer_setup_invalidated');
        const { generation: oldGeneration, ...profile } = previous;
        const saved = await vault.saveVerifiedProfile({ ...profile, grant: result.grant, verifiedAt: now(),
          verifiedUntil: Math.min(result.verifiedUntil, now() + Math.floor(deadlineMono - monotonicNow())) }, { authorize });
        return { state: 'configured', generation: saved.generation, verifiedUntil: result.verifiedUntil };
      })();
      const pending = operation;
      pending.then(() => { operation = undefined; }, () => { operation = undefined; });
      return pending;
    },
    async close() { closed = true; await Promise.allSettled(operation ? [operation] : []); },
  };
}
