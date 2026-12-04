// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
// Headless adapter: recheck existing consent, never select a new account/scope.
import { randomUUID } from 'node:crypto';
import { createPlexAccessVerifier, PlexAccessError } from './plex-access.mjs';
import { createPlexJsonClient } from './plex-client.mjs';
import { createPlexSelectionReader } from './plex-selection.mjs';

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

export function createPlexCanonicalRevalidator({ credentials, canonical, clientId, fetch = globalThis.fetch, onVerified = () => {} }) {
  const json = createPlexJsonClient({ clientId, fetch });
  const vault = canonical.verificationStorage;
  let closed = false, operation, controller;
  const fail = code => { throw new PlexAccessError(code); };
  return {
    revalidate() {
      if (closed || !credentials.isAvailable() || !vault.isAvailable()) return Promise.reject(new PlexAccessError('provider_unavailable'));
      if (operation) return operation;
      const previous = vault.readForRevalidation();
      if (!previous) return Promise.reject(new PlexAccessError('provider_not_configured'));
      vault.invalidateVerification(previous.generation);
      const base = { configRevision: previous.configRevision, scopeEpoch: previous.scopeEpoch };
      const current = () => {
        if (closed || !credentials.isAvailable() || !vault.isGeneration(previous.generation)) fail('provider_generation_changed');
      };
      controller = new AbortController();
      const budget = AbortSignal.timeout(25000);
      const deadline = AbortSignal.any([controller.signal, budget]);
      const reader = createPlexSelectionReader({ json(url, token, { signal } = {}) {
        current();
        deadline.throwIfAborted();
        return json(url, token, { signal: signal ? AbortSignal.any([signal, deadline]) : deadline });
      } });
      const allowLanHttp = new Set(previous.consent.sources.filter(source => source.allowLanHttp).map(source => source.grant.providerServerId));
      operation = (async () => {
        try {
          const sources = await reader.verifySources(previous.consent.accountToken, previous.sources, { allowLanHttp, controller,
            expectedPrincipalId: previous.consent.sources[0].grant.principalId });
          current();
          if (deadline.aborted) fail('provider_unavailable');
          const confirmation = canonical.confirmVerification({ base, generation: previous.generation }, sources);
          onVerified();
          return confirmation;
        } catch (error) {
          current();
          if (budget.aborted) fail('provider_unavailable');
          if (['provider_auth_failed', 'provider_access_denied'].includes(error.code)) await canonical.revoke(base, current);
          throw error;
        }
      })();
      const pending = operation;
      const done = () => { operation = undefined; controller = undefined; };
      pending.then(done, done);
      return pending;
    },
    async close() { closed = true; controller?.abort(); await Promise.allSettled(operation ? [operation] : []); },
  };
}
