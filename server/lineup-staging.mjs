// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
import { randomUUID } from 'node:crypto';
import { AdminSessionError } from './admin-sessions.mjs';
import { LineupDraftError } from './lineup-draft.mjs';

const LIFETIME_MS = 5 * 60_000;
const CAPACITY = 32;
const invalidated = () => new LineupDraftError('lineup_draft_invalidated', 410);

export function createLineupStaging({ administratorAuthorization, validate, now = Date.now,
  monotonicNow = () => performance.now(), readBase = () => ({ configRevision: null, scopeEpoch: null }) }) {
  const records = new Map();
  // The newest upload replaces the previous ticket without replacing its staged draft.
  const uploads = new WeakMap();
  let closed = false, lastUtc = -1, lastMono = -1;

  function currentTime() {
    const utc = now(), mono = monotonicNow();
    if (closed || !Number.isSafeInteger(utc) || !Number.isFinite(mono) || utc < 0 || mono < 0 ||
        utc < lastUtc || mono < lastMono) {
      closed = true;
      records.clear();
      throw new LineupDraftError('lineup_staging_unavailable', 503);
    }
    lastUtc = utc; lastMono = mono;
    for (const [binding, { owner, snapshot }] of records) {
      if (utc >= snapshot.expiresUtc || mono >= snapshot.expiresMono || !owner.isCurrent()) records.delete(binding);
    }
    return { utc, mono };
  }

  function authenticate(authorization) {
    const owner = administratorAuthorization.authenticate(authorization);
    if (!owner) throw new AdminSessionError(401, 'admin_authentication_required');
    return owner;
  }

  function lookup(authorization, draftId) {
    currentTime();
    const { binding } = authenticate(authorization);
    const record = records.get(binding);
    if (!record || record.snapshot.draftId !== draftId) throw invalidated();
    return record;
  }

  return Object.freeze({
    begin(authorization) {
      const { utc, mono } = currentTime();
      const owner = authenticate(authorization);
      const base = readBase();
      const ticket = {};
      uploads.set(owner.binding, ticket);
      const expiresUtc = utc + LIFETIME_MS, expiresMono = mono + LIFETIME_MS;
      return function stage(body) {
        const time = currentTime();
        if (!owner.isCurrent()) throw new AdminSessionError(401, 'admin_authentication_required');
        if (uploads.get(owner.binding) !== ticket || time.utc >= expiresUtc || time.mono >= expiresMono) throw invalidated();
        uploads.delete(owner.binding);
        if (Object.keys(body).length !== 2 || !Object.hasOwn(body, 'expectedRevision') || !Object.hasOwn(body, 'draft') ||
            (body.expectedRevision !== null && typeof body.expectedRevision !== 'string')) throw new LineupDraftError();
        const current = readBase();
        if (body.expectedRevision !== base.configRevision || base.configRevision !== current.configRevision || base.scopeEpoch !== current.scopeEpoch) {
          throw new LineupDraftError('lineup_revision_conflict', 409);
        }
        const draft = validate(body.draft);
        if (!records.has(owner.binding) && records.size >= CAPACITY) throw new LineupDraftError('lineup_draft_capacity', 429);
        const snapshot = { draftId: randomUUID(), expectedRevision: body.expectedRevision, expectedScopeEpoch: base.scopeEpoch,
          expiresUtc, expiresMono, draft };
        records.set(owner.binding, { owner, snapshot });
        return structuredClone(snapshot);
      };
    },
    get(authorization, draftId) {
      return structuredClone(lookup(authorization, draftId).snapshot);
    },
    isCurrent(authorization, draftId) {
      try { return !!lookup(authorization, draftId); } catch { return false; }
    },
    cancel(authorization, draftId) {
      const { owner } = lookup(authorization, draftId);
      records.delete(owner.binding);
      uploads.delete(owner.binding);
    },
    close() { closed = true; records.clear(); },
  });
}
