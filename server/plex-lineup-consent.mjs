// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
import { randomUUID } from 'node:crypto';
import { createPlexJsonClient, PlexAccessError } from './plex-client.mjs';
import { createPlexSelectionReader } from './plex-selection.mjs';
import { createPlexSignIn } from './plex-signin.mjs';

const fail = code => { throw new PlexAccessError(code); };

export function createPlexLineupConsent({ credentials, administratorAuthorization, staging, clientId, fetch,
  now = () => Math.floor(Date.now() / 1000), monotonicNow = () => performance.now() / 1000 }) {
  const json = createPlexJsonClient({ clientId, fetch });
  let active, verification, closed = false;

  function admin(authorization) {
    const owner = administratorAuthorization.authenticate(authorization);
    if (!owner) fail('admin_required');
    return owner;
  }
  function live(record) {
    return !closed && record && record === active && record.expiresAt > now() && record.expiresMono > monotonicNow() &&
      staging.isCurrent(record.authorization, record.draftId);
  }
  const signIn = createPlexSignIn({ credentials, administratorAuthorization, clientId, fetch, now, monotonicNow,
    requestContext(id) {
      if (!live(active) || active.requestId !== id) return null;
      return { requestId: id, expiresAt: active.expiresAt, expiresMono: active.expiresMono, state: 'pending' };
    } });

  function owned(requestId, authorization) {
    const { binding } = admin(authorization);
    if (!live(active) || active.authorization !== binding || active.requestId !== requestId) fail('lineup_consent_invalidated');
    return active;
  }

  function proofFor(record) {
    if (!live(record)) fail('lineup_consent_invalidated');
    const proof = signIn.getProof(record.requestId, record.authorization);
    if (!proof) fail('provider_proof_required');
    return proof;
  }

  return {
    async start(draftId, authorization, allowLanHttp) {
      const owner = admin(authorization);
      const snapshot = staging.get(authorization, draftId);
      if (closed) fail('lineup_consent_invalidated');
      if (verification) fail('lineup_consent_in_progress');
      if (live(active)) {
        try { signIn.status(active.requestId, active.authorization); }
        catch (error) { if (error.code !== 'signin_invalidated') throw error; active = undefined; }
        if (active) fail('lineup_consent_in_progress');
      }
      const record = { requestId: randomUUID(), draftId, authorization: owner.binding, allowLanHttp: allowLanHttp === true,
        expiresAt: Math.floor(snapshot.expiresUtc / 1000), expiresMono: snapshot.expiresMono / 1000 };
      active = record;
      try {
        const started = await signIn.start(record.requestId, authorization);
        if (!live(record)) fail('lineup_consent_invalidated');
        return started;
      }
      catch (error) { if (active === record) active = undefined; throw error; }
    },
    resume(authorization) {
      const { binding } = admin(authorization);
      if (!live(active) || active.authorization !== binding || active.published) return { state: 'idle' };
      try {
        const status = signIn.status(active.requestId, authorization);
        return { ...status, state: active.verified ? 'verified' : status.state, requestId: active.requestId, draftId: active.draftId };
      } catch (error) {
        if (error.code !== 'signin_invalidated') throw error;
        return { state: 'idle' };
      }
    },
    markPublished(requestId, authorization) {
      if (active?.requestId === requestId && active.authorization === authorization) active.published = true;
    },
    async poll(requestId, authorization) {
      owned(requestId, authorization);
      const status = await signIn.poll(requestId, authorization);
      owned(requestId, authorization);
      return status;
    },
    async verify(requestId, authorization) {
      const record = owned(requestId, authorization);
      if (verification) fail('lineup_consent_in_progress');
      const proof = proofFor(record);
      const { draft } = staging.get(authorization, record.draftId);
      record.verified = undefined;
      const controller = new AbortController();
      record.controller = controller;
      const deadline = AbortSignal.any([controller.signal, AbortSignal.timeout(25000)]);
      const reader = createPlexSelectionReader({ json(url, token, { signal } = {}) {
        proofFor(record);
        if (deadline.aborted) fail('provider_unavailable');
        return json(url, token, { signal: signal ? AbortSignal.any([signal, deadline]) : deadline });
      } });
      verification = (async () => {
        try {
          const sources = await reader.verifySources(proof.accountToken, draft.sources, { allowLanHttp: record.allowLanHttp, controller });
          proofFor(record);
          if (deadline.aborted) fail('provider_unavailable');
          const { expiresIn } = signIn.status(requestId, authorization);
          record.verified = { verificationId: randomUUID(), sources };
          return { state: 'verified', sources: sources.length, expiresIn };
        } catch (error) {
          proofFor(record);
          if (error.name === 'TimeoutError') fail('provider_unavailable');
          throw error;
        }
      })();
      try { return await verification; }
      finally { verification = undefined; record.controller = undefined; }
    },
    // Trusted publication code must call this again after asynchronous work.
    getVerified(requestId, authorization) {
      const record = owned(requestId, authorization);
      const proof = proofFor(record);
      if (!record.verified) fail('provider_proof_required');
      return { ...staging.get(authorization, record.draftId), proof, ...structuredClone(record.verified) };
    },
    cancel(requestId, authorization) {
      const record = owned(requestId, authorization);
      signIn.cancel(requestId, authorization);
      active = undefined;
      record.controller?.abort();
      return { state: 'cancelled' };
    },
    async close() {
      closed = true;
      active?.controller?.abort();
      active = undefined;
      await Promise.allSettled([signIn.close(), verification]);
    },
  };
}
