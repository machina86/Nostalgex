// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
// Independent indexer sign-in. Internal adapter, not an HTTP/admin-session layer.
import { randomUUID } from 'node:crypto';
import { createPlexSignIn } from './plex-signin.mjs';
import { createPlexAccessVerifier, PlexAccessError } from './plex-access.mjs';
import { createPlexJsonClient, plexPrincipalId } from './plex-client.mjs';
import { createAdministratorAuthorizer } from './admin-authorization.mjs';
import { createPlexProfileRevalidator } from './plex-profile.mjs';
import { createPlexSelectionReader } from './plex-selection.mjs';

const fail = (code) => { throw new PlexAccessError(code); };
export function createPlexIndexerSetup({ credentials, vault, clientId, selection, administratorAuthorization = createAdministratorAuthorizer({ credentials }),
  fetch = globalThis.fetch, now = () => Math.floor(Date.now() / 1000), monotonicNow = () => performance.now() / 1000 }) {
  // Existing trusted callers may preselect; interactive setup selects only from
  // authenticated choices after independent PIN consent, never caller URLs.
  const selected = selection && Object.freeze({ serverUrl: selection.serverUrl, providerServerId: selection.providerServerId,
    libraryIds: Object.freeze([...selection.libraryIds]), allowLanHttp: selection.allowLanHttp === true });
  if (selected) createPlexAccessVerifier({ ...selected, indexerPrincipalId: 'configuration-check', clientId, fetch, now });
  const json = createPlexJsonClient({ clientId, fetch }), operations = new Set();
  const revalidator = createPlexProfileRevalidator({ credentials, vault, fetch, now, monotonicNow });
  let row, closed = false;
  function admin(secret) {
    if (closed || !vault.isAvailable() || !credentials.isAvailable()) fail('indexer_setup_unavailable');
    const actor = administratorAuthorization.authenticate(secret);
    if (actor?.role !== 'admin') fail('admin_required');
    return actor;
  }
  function live(record) {
    return !closed && record && row === record && !record.cancelled && record.expiresAt > now()
      && record.expiresMono > monotonicNow() && credentials.isAdministratorId(record.administratorId)
      && record.authorization.isCurrent() && vault.isAvailable();
  }
  const signIn = createPlexSignIn({ credentials, administratorAuthorization, clientId, fetch, now, monotonicNow, requestContext: (id) =>
    live(row) && row.requestId === id ? { requestId: id, expiresAt: row.expiresAt, expiresMono: row.expiresMono, state: row.state } : null });
  function request(id, secret) {
    const actor = admin(secret);
    if (!live(row) || row.requestId !== id || row.administratorId !== actor.id || row.authorization.binding !== actor.binding) fail('indexer_setup_invalidated');
    return row;
  }
  function track(operation) {
    operations.add(operation); operation.then(() => operations.delete(operation), () => operations.delete(operation)); return operation;
  }
  async function inspect(id, secret, inspectProof) {
    const record = request(id, secret);
    if (operations.size || record.busy) fail('indexer_setup_in_progress');
    record.busy = true; record.state = 'approving';
    return track((async () => {
      try {
        const proof = signIn.getProof(id);
        if (!proof) fail('provider_proof_required');
        const jsonForRequest = (...args) => {
          if (!live(record) || !signIn.getProof(id)) fail('indexer_setup_invalidated');
          return json(...args);
        };
        const result = await inspectProof(record, proof, createPlexSelectionReader({ json: jsonForRequest }));
        if (!live(record) || !signIn.getProof(id)) fail('indexer_setup_invalidated');
        return result;
      } finally { record.busy = false; if (!record.cancelled) record.state = 'pending'; signIn.getProof(id); }
    })());
  }
  return {
    async start(secret) {
      const actor = admin(secret);
      if (operations.size || (row && (row.busy || live(row)))) fail('indexer_setup_in_progress');
      const record = { requestId: randomUUID(), administratorId: actor.id, authorization: actor, expiresAt: now() + 300,
        expiresMono: monotonicNow() + 300, state: 'pending', busy: true };
      row = record;
      return track((async () => {
        try { return await signIn.start(record.requestId, secret); }
        catch (error) { record.cancelled = true; throw error; }
        finally { record.busy = false; }
      })());
    },
    resume(secret) {
      const actor = admin(secret);
      if (!live(row) || row.administratorId !== actor.id || row.authorization.binding !== actor.binding) return { state: 'idle' };
      if (row.busy) fail('indexer_setup_in_progress');
      return { state: 'pending', requestId: row.requestId, expiresIn: Math.max(0, Math.floor(Math.min(row.expiresAt - now(), row.expiresMono - monotonicNow()))), interval: 5 };
    },
    poll(id, secret) { request(id, secret); return signIn.poll(id, secret); },
    resources(id, secret) {
      return inspect(id, secret, async (record, proof, reader) => {
        record.choices = undefined; record.selection = undefined; record.principalId = undefined;
        const result = await reader.choices(proof.accountToken);
        record.choices = result.choices; record.principalId = result.principalId; record.selection = undefined;
        return { connections: [...record.choices].map(([id, choice]) => ({ id, name: choice.name, origin: choice.serverUrl, requiresLanHttp: choice.requiresLanHttp })) };
      });
    },
    libraries(id, connectionId, allowLanHttp, secret) {
      return inspect(id, secret, async (record, proof, reader) => {
        const choice = record.choices?.get(connectionId);
        // Replacing a selection must not leave an earlier choice usable on error.
        record.selection = undefined;
        if (!choice || typeof allowLanHttp !== 'boolean') fail('invalid_provider_selection');
        const libraries = await reader.libraries(proof.accountToken, choice, record.principalId, allowLanHttp);
        record.selection = Object.freeze({ serverUrl: choice.serverUrl, providerServerId: choice.providerServerId,
          libraryIds: Object.freeze([...libraries.keys()]), allowLanHttp: choice.requiresLanHttp && allowLanHttp });
        return { libraries: [...libraries.values()] };
      });
    },
    async complete(id, secret, libraryIds) {
      const record = request(id, secret);
      if (operations.size || record.busy) fail('indexer_setup_in_progress');
      let chosen = selected || record.selection;
      if (!chosen) fail('provider_selection_required');
      if (!selected || libraryIds !== undefined) {
        if (!Array.isArray(libraryIds) || !libraryIds.length || libraryIds.length > 128
            || libraryIds.some((key) => !chosen.libraryIds.includes(key)) || new Set(libraryIds).size !== libraryIds.length) fail('invalid_provider_selection');
        chosen = Object.freeze({ ...chosen, libraryIds: Object.freeze([...libraryIds]) });
      }
      record.busy = true; record.state = 'approving';
      return track((async () => {
        try {
          const proof = signIn.getProof(id);
          if (!proof) fail('provider_proof_required');
          // Establish the indexer identity from Plex, never a copied ID claim.
          const principalId = plexPrincipalId(await json('https://plex.tv/api/v2/user', proof.accountToken));
          if (!principalId || (record.principalId && principalId !== record.principalId)) fail('provider_access_denied');
          if (!live(record) || !signIn.getProof(id)) fail('indexer_setup_invalidated');
          const verify = createPlexAccessVerifier({ ...chosen, indexerPrincipalId: principalId, clientId, fetch: (...args) => {
            if (!live(record) || !signIn.getProof(id)) fail('indexer_setup_invalidated');
            return fetch(...args);
          }, now,
            getProof: (requestId) => signIn.getProof(requestId) });
          const result = await verify({ requestId: id });
          const authorize = (phase) => {
            const valid = !!live(record) && !!signIn.getProof(id);
            // The post-write check and publication share one synchronous turn.
            // A later cancel must report completion, not false cancellation.
            if (valid && phase === 'after') record.state = 'committed';
            return valid;
          };
          if (!authorize()) fail('indexer_setup_invalidated');
          const saved = await vault.saveVerifiedProfile({ grant: result.grant, accountToken: proof.accountToken, clientId,
            serverUrl: chosen.serverUrl, allowLanHttp: chosen.allowLanHttp, verifiedAt: now(), verifiedUntil: result.verifiedUntil }, { authorize });
          // Persistence rechecks authorize after the write; no further await here.
          record.cancelled = true; record.state = 'complete';
          return { state: 'configured', generation: saved.generation, verifiedUntil: result.verifiedUntil };
        } finally { record.busy = false; if (!record.cancelled) record.state = 'pending'; signIn.getProof(id); }
      })());
    },
    // Trusted restart/refresh worker only. Revalidates the existing identity and
    // scope; cannot install a different account, target or expanded library set.
    async revalidate() {
      if (closed || !credentials.isAvailable() || !vault.isAvailable()) fail('indexer_setup_unavailable');
      if (operations.size || live(row)) fail('indexer_setup_in_progress');
      return track(revalidator.revalidate());
    },
    cancel(id, secret) {
      const record = request(id, secret);
      if (record.state === 'committed') fail('indexer_setup_already_completed');
      signIn.cancel(id, secret); record.cancelled = true;
      return { state: 'cancelled' };
    },
    async close() {
      closed = true; if (row) row.cancelled = true;
      const results = await Promise.allSettled([signIn.close(), revalidator.close(), ...operations]); row = undefined;
      // In-flight operation failures remain with their callers. Vault failure
      // stays observable; never silently report an uncertain persistence as OK.
      if (results.some((result) => result.status === 'rejected') && !vault.isAvailable()) fail('indexer_cleanup_required');
    },
  };
}
