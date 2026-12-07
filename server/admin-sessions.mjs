// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
// Provider-independent, process-local sessions. No bootstrap secret is retained.
import { randomBytes, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { performance } from 'node:perf_hooks';

export class AdminSessionError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}
const fail = (status, code) => { throw new AdminSessionError(status, code); };
const digest = (value) => createHash('sha256').update(value).digest('hex');
const validToken = (value) => typeof value === 'string' && /^nx_session_[A-Za-z0-9_-]{43}$/.test(value);
const ABSOLUTE_MS = 15 * 60_000, IDLE_MS = 5 * 60_000;

function validContext(context) {
  try {
    const url = new URL(context.origin);
    return typeof context.encrypted === 'boolean' && ['http:', 'https:'].includes(url.protocol)
      && url.origin === context.origin && (url.protocol === 'https:') === context.encrypted;
  } catch { return false; }
}

export function createAdminSessions({ credentials, now = Date.now, monotonicNow = () => performance.now() } = {}) {
  if (!credentials || !['authenticate', 'isAdministratorId', 'isAvailable'].every((key) => typeof credentials[key] === 'function')) {
    throw new Error('Invalid session credential adapter');
  }
  const records = new Map(), authorizations = new WeakMap(), csrfKey = randomBytes(32);
  let closed = false, failed = false, lastUtc = -1, lastMono = -1;
  function ready() {
    if (closed || failed || !credentials.isAvailable()) {
      records.clear(); fail(503, 'admin_sessions_unavailable');
    }
    const utc = now(), mono = monotonicNow();
    if (!Number.isSafeInteger(utc) || utc < 0 || !Number.isFinite(mono) || mono < 0 || utc < lastUtc || mono < lastMono) {
      failed = true; records.clear(); fail(503, 'admin_sessions_unavailable');
    }
    lastUtc = utc; lastMono = mono;
    for (const [key, record] of records) {
      if (utc >= record.expiresUtc || mono >= record.expiresMono || utc >= record.idleUtc || mono >= record.idleMono
          || !credentials.isAdministratorId(record.administratorId)) records.delete(key);
    }
    return { utc, mono };
  }
  const csrf = (key) => 'nx_csrf_' + createHmac('sha256', csrfKey).update(key).digest('base64url');
  const view = (key, record) => Object.freeze({ role: 'admin', administratorId: record.administratorId,
    expiresAt: Math.floor(record.expiresUtc / 1000), csrfToken: csrf(key) });
  function lookup(input) {
    const time = ready();
    if (!validContext(input) || !validToken(input.sessionToken)) fail(401, 'admin_authentication_required');
    const key = digest(input.sessionToken), record = records.get(key);
    if (!record || record.origin !== input.origin || record.encrypted !== input.encrypted) fail(401, 'admin_authentication_required');
    return { time, key, record };
  }
  function verifyCsrf(key, supplied) {
    const expected = csrf(key);
    if (typeof supplied !== 'string' || !/^nx_csrf_[A-Za-z0-9_-]{43}$/.test(supplied)
        || !timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))) fail(403, 'csrf_required');
  }
  function startForAdministrator({ administratorId, origin, encrypted }, time = ready()) {
    if (!validContext({ origin, encrypted })) fail(403, 'admin_context_required');
    if (!credentials.isAdministratorId(administratorId)) fail(401, 'admin_authentication_required');
    if (records.size >= 32) fail(503, 'admin_session_capacity');
    const sessionToken = 'nx_session_' + randomBytes(32).toString('base64url'), key = digest(sessionToken);
    const record = { administratorId, origin, encrypted,
      authorization: Object.freeze({}),
      expiresUtc: time.utc + ABSOLUTE_MS, expiresMono: time.mono + ABSOLUTE_MS,
      idleUtc: time.utc + IDLE_MS, idleMono: time.mono + IDLE_MS };
    records.set(key, record);
    authorizations.set(record.authorization, { key, record });
    return Object.freeze({ sessionToken, ...view(key, record) });
  }
  return Object.freeze({
    startForAdministrator,
    start({ administratorSecret, origin, encrypted } = {}) {
      const time = ready();
      const actor = credentials.authenticate(administratorSecret);
      return startForAdministrator({ administratorId: actor?.role === 'admin' ? actor.id : undefined, origin, encrypted }, time);
    },
    authorize(input = {}, { mutation = false } = {}) {
      const { time, key, record } = lookup(input);
      if (mutation) verifyCsrf(key, input.csrfToken);
      // Failed CSRF requests cannot keep a stolen cookie/session alive.
      record.idleUtc = Math.min(record.expiresUtc, time.utc + IDLE_MS);
      record.idleMono = Math.min(record.expiresMono, time.mono + IDLE_MS);
      return view(key, record);
    },
    // Internal route bridge only, after validated ingress. The empty handle is
    // deliberately not a DTO; JSON copies and asserted administrator IDs fail.
    createAuthorization(input = {}) {
      const { time, key, record } = lookup(input);
      verifyCsrf(key, input.csrfToken);
      record.idleUtc = Math.min(record.expiresUtc, time.utc + IDLE_MS);
      record.idleMono = Math.min(record.expiresMono, time.mono + IDLE_MS);
      return record.authorization;
    },
    resolveAuthorization(capability) {
      try {
        ready();
        const found = authorizations.get(capability);
        if (!found || records.get(found.key) !== found.record) return null;
        // Background provider checks cannot renew browser idle time.
        return Object.freeze({ role: 'admin', id: found.record.administratorId });
      } catch { return null; }
    },
    logout(input = {}) {
      const { key } = lookup(input);
      verifyCsrf(key, input.csrfToken);
      records.delete(key);
    },
    close() { closed = true; records.clear(); csrfKey.fill(0); },
  });
}
