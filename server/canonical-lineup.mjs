// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { transportAllowed, validateAccessGrant } from './access-policy.mjs';
import { LineupDraftError } from './lineup-draft.mjs';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const unavailable = () => new LineupDraftError('canonical_lineup_unavailable', 503);
const invalid = () => new LineupDraftError('invalid_lineup_consent', 409);

function consentSnapshot(draft, input) {
  if (!input || typeof input.accountToken !== 'string' || !/^[^\x00-\x20\x7f]{1,8192}$/.test(input.accountToken) ||
      !Array.isArray(draft.sources) || !Array.isArray(input.sources) || !input.sources.length ||
      input.sources.length > 32 || input.sources.length !== draft.sources.length) throw invalid();
  const byId = new Map();
  let principalId;
  for (const source of input.sources) {
    let grant, target;
    try { grant = validateAccessGrant(source.grant); target = new URL(source.serverUrl); }
    catch { throw invalid(); }
    principalId ??= grant.principalId;
    if (grant.providerKind !== draft.providerKind || grant.principalId !== principalId || byId.has(grant.providerServerId) ||
        source.serverUrl !== target.origin || typeof source.allowLanHttp !== 'boolean' ||
        !['https:', 'http:'].includes(target.protocol) || target.protocol === 'http:' &&
        !transportAllowed({ allowLanHttp: source.allowLanHttp, remoteAddress: target.hostname.replace(/^\[|\]$/g, '') })) throw invalid();
    byId.set(grant.providerServerId, { grant, serverUrl: target.origin, allowLanHttp: source.allowLanHttp });
  }
  const sources = draft.sources.map(({ providerServerId, libraryIds }) => {
    const source = byId.get(providerServerId);
    if (!source || !Array.isArray(libraryIds) || libraryIds.length !== source.grant.libraryIds.length ||
        new Set(libraryIds).size !== libraryIds.length || libraryIds.some(id => !source.grant.libraryIds.includes(id))) throw invalid();
    byId.delete(providerServerId);
    return { ...source, grant: { ...source.grant, libraryIds: [...libraryIds] } };
  });
  return { accountToken: input.accountToken, sources };
}

export async function openCanonicalLineup({ storage, validate, catalog, now = () => Math.floor(Date.now() / 1000),
  monotonicNow = () => performance.now() / 1000 }) {
  let state, catalogMismatch = false;
  try {
    state = await storage.read();
    if (state !== null) {
      if (state.schemaVersion !== 1 || !uuid.test(state.configRevision) ||
          (state.indexRevision !== undefined && !uuid.test(state.indexRevision)) || !uuid.test(state.scopeEpoch) ||
          !uuid.test(state.consentId) || !state.draft || !Array.isArray(state.omittedPackagedStockIds) ||
          !state.omittedPackagedStockIds.every(id => Number.isSafeInteger(id) && id > 0)) throw unavailable();
      // v52 keeps the v50 base catalog and adds an opt-in bundle. Revalidate saved
      // lineups in memory, preserving the published revision and rollback on disk.
      const policy = state.draft.lineup;
      const upgrade = policy?.catalogVersion === 50 && catalog.version === 52;
      try {
        state.draft = validate(upgrade ? { ...state.draft, lineup: { ...policy, catalogVersion: 52 } } : state.draft);
      } catch (error) {
        if (error.code !== 'lineup_catalog_mismatch' && !(upgrade && error instanceof LineupDraftError)) throw error;
        catalogMismatch = true;
      }
      if (state.consent === null) {
        if (!['disabled', 'authorization_required'].includes(state.retirement)) throw unavailable();
      } else {
        if (state.retirement !== undefined) throw unavailable();
        state.consent = consentSnapshot(state.draft, state.consent);
      }
    }
  } catch { throw unavailable(); }
  let failed = false, closing = false, writing = false, replacing = false, confirmed, tail = Promise.resolve();
  const isAvailable = () => !failed && !closing;
  const available = () => { if (failed || closing) throw unavailable(); };
  const isGeneration = generation => isAvailable() && !replacing && !!state?.consent && !catalogMismatch && state.scopeEpoch === generation;
  function currentVerification(duringWrite = false) {
    return (!writing || duringWrite) && confirmed && isGeneration(confirmed.generation) && now() >= confirmed.verifiedAt &&
      now() < confirmed.verifiedUntil && monotonicNow() >= confirmed.verifiedMono && monotonicNow() < confirmed.expiresMono;
  }
  function base() {
    available();
    return { configRevision: state?.configRevision ?? null, scopeEpoch: state?.scopeEpoch ?? null };
  }
  function indexBase() {
    return { ...base(), configRevision: state?.indexRevision ?? state?.configRevision ?? null };
  }
  function status() {
    return { state: state === null ? 'not_configured' : state.retirement ?? (catalogMismatch ? 'catalog_mismatch' : 'published'),
      ...base(), verificationRequired: !currentVerification() };
  }

  function enqueue(mutate) {
    const operation = tail.then(mutate);
    tail = operation.catch(() => {});
    return operation;
  }
  function omittedStockIds(draft) {
    const submitted = new Set(draft.lineup.channels.filter(channel => channel.stock).map(channel => channel.id));
    const enabled = new Set(draft.lineup.enabledBundleIds);
    return [...new Set(catalog.bundles.filter(bundle => enabled.has(bundle.id))
      .flatMap(bundle => bundle.channelIDs))].filter(id => !submitted.has(id)).sort((a, b) => a - b);
  }
  async function commit(next, authorize) {
    let renamed = false;
    writing = true;
    try {
      await storage.write(next, () => { available(); authorize(); }, () => { renamed = replacing = true; confirmed = undefined; });
      state = next;
    } catch (error) {
      if (renamed) { failed = true; throw unavailable(); }
      if (error instanceof LineupDraftError || ['lineup_consent_invalidated', 'admin_required', 'provider_proof_required'].includes(error?.code)) throw error;
      throw unavailable();
    } finally { writing = replacing = false; }
  }
  function publish(readVerified) {
    return enqueue(async () => {
      const current = base();
      const verified = readVerified();
      if (verified.expectedRevision !== current.configRevision || verified.expectedScopeEpoch !== current.scopeEpoch) {
        throw new LineupDraftError('lineup_revision_conflict', 409);
      }
      if (!uuid.test(verified.verificationId) || !Number.isSafeInteger(verified.proof?.expiresAt) || verified.proof.expiresAt <= now()) throw invalid();
      if (state?.consentId === verified.verificationId) throw new LineupDraftError('lineup_consent_already_published', 409);
      const draft = validate(verified.draft);
      const consent = consentSnapshot(draft, { accountToken: verified.proof.accountToken, sources: verified.sources });
      const next = { schemaVersion: 1, configRevision: isDeepStrictEqual(state?.draft, draft) ? current.configRevision : randomUUID(),
        scopeEpoch: randomUUID(), consentId: verified.verificationId, draft, omittedPackagedStockIds: omittedStockIds(draft), consent };
      await commit(next, () => {
        const fresh = readVerified();
        if (fresh.verificationId !== verified.verificationId || fresh.proof.expiresAt <= now()) {
          throw new LineupDraftError('lineup_consent_invalidated', 410);
        }
      });
      catalogMismatch = false;
      // Shutdown may already be draining accepted publications. Return the commit result.
      return { state: 'published', configRevision: next.configRevision, scopeEpoch: next.scopeEpoch, verificationRequired: true };
    });
  }

  function updateLineup(expected, input, authorize) {
    return enqueue(async () => {
      const check = () => {
        authorize();
        if (!isDeepStrictEqual(base(), expected)) throw new LineupDraftError('lineup_revision_conflict', 409);
      };
      check();
      if (!state?.consent || catalogMismatch) throw new LineupDraftError('lineup_not_configured', 409);
      const draft = validate(input);
      const sameLibraries = state.draft.sources.length === draft.sources.length && state.draft.sources.every(source => {
        const updated = draft.sources.find(row => row.providerServerId === source.providerServerId);
        return updated && updated.libraryIds.length === source.libraryIds.length &&
          source.libraryIds.every(id => updated.libraryIds.includes(id));
      });
      if (!sameLibraries || draft.providerKind !== state.draft.providerKind) {
        throw new LineupDraftError('lineup_scope_requires_consent', 409);
      }
      draft.sources = state.draft.sources;
      if (isDeepStrictEqual(state.draft, draft)) return status();
      const configRevision = randomUUID();
      const sameCollections = isDeepStrictEqual(state.draft.lineup.collections, draft.lineup.collections);
      const indexRevision = sameCollections ? indexBase().configRevision : configRevision;
      const next = { ...state, draft, omittedPackagedStockIds: omittedStockIds(draft), configRevision, indexRevision };
      await commit(next, check);
      return { state: 'published', configRevision: next.configRevision, scopeEpoch: next.scopeEpoch, verificationRequired: true };
    });
  }

  function retire(expected, reason, authorize) {
    return enqueue(async () => {
      const check = () => {
        if (!isDeepStrictEqual(base(), expected)) throw new LineupDraftError('lineup_revision_conflict', 409);
        authorize();
      };
      check();
      if (!state) throw new LineupDraftError('lineup_not_configured', 409);
      if (state.retirement === reason) return status();
      if (reason === 'authorization_required' && !state.consent) return status();
      const next = { ...state, consent: null, retirement: reason, scopeEpoch: randomUUID() };
      try { await commit(next, check); }
      catch (error) {
        // An observed revocation cannot be undone by a successful timer retry.
        if (reason === 'authorization_required' && error.code === 'canonical_lineup_unavailable') failed = true;
        throw error;
      }
      return { state: reason, configRevision: next.configRevision, scopeEpoch: next.scopeEpoch, verificationRequired: true };
    });
  }
  const verificationStorage = {
    isAvailable, isGeneration,
    status: () => ({ available: isAvailable(), configured: !!state?.consent && !catalogMismatch, verificationRequired: !currentVerification() }),
    readForRevalidation() {
      if (!state?.consent || writing || !isGeneration(state.scopeEpoch)) return null;
      return structuredClone({ ...base(), generation: state.scopeEpoch, consent: state.consent, sources: state.draft.sources });
    },
    invalidateVerification(generation) { if (confirmed?.generation === generation) confirmed = undefined; },
  };
  return { base, indexBase, status, publish, updateLineup, verificationStorage,
    isVerifiedPublisher(scopeEpoch, principal) {
      // The write's final authorization check runs immediately before the
      // rename. Ordinary readers still wait for the committed generation.
      return !!currentVerification(true) && state.scopeEpoch === scopeEpoch &&
        confirmed.consent.sources.every(({ grant }) => grant.principalId === principal);
    },
    editor() {
      available();
      if (!state?.consent || catalogMismatch) throw new LineupDraftError('lineup_not_configured', 409);
      return structuredClone({ ...base(), draft: state.draft });
    },
    confirmVerification(previous, sources) {
      if (writing || !isGeneration(previous.generation) || !isDeepStrictEqual(base(), previous.base)) {
        throw new LineupDraftError('lineup_revision_conflict', 409);
      }
      const consent = consentSnapshot(state.draft, { accountToken: state.consent.accountToken, sources });
      if (consent.sources[0].grant.principalId !== state.consent.sources[0].grant.principalId) throw invalid();
      const verifiedAt = now(), verifiedMono = monotonicNow();
      confirmed = { generation: previous.generation, verifiedAt, verifiedMono, verifiedUntil: verifiedAt + 300,
        expiresMono: verifiedMono + 300, consent };
      return { generation: confirmed.generation, verifiedUntil: confirmed.verifiedUntil };
    },
    // Trusted indexer access only. The validated routes and credentials stay on the backend.
    getVerifiedLineup() { return currentVerification() ? structuredClone({ ...base(), draft: state.draft, ...confirmed }) : null; },
    isVerifiedLineup(expected, sources) {
      return !!currentVerification() && state.configRevision === expected.configRevision && state.scopeEpoch === expected.scopeEpoch &&
        (sources === undefined || confirmed.consent.sources.every((source, index) => source.serverUrl === sources[index]?.serverUrl));
    },
    revoke(expected, authorize) { return retire(expected, 'authorization_required', authorize); },
    disable(expected, authorize) { return retire(expected, 'disabled', authorize); },
    close() { closing = true; confirmed = undefined; return tail; },
  };
}
